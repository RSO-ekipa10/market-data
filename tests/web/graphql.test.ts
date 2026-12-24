import { errors } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GLOBEX, RAIN, SNOW, marketOpened, marketResolved, minute, tradeExecuted } from "../support/fakes.js";
import { GRAPHQL, codes, graphql } from "../support/graphql.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { memberOf } from "../support/tokens.js";

const MARKET_FIELDS = `marketId question status closeTime openedAt closedAt resolvedAt outcome startingPriceYesMicro
  lastPriceYesMicro currentPriceYesMicro volumeMicro tradeCount lastTradeSequence lastTradeAt version`;
const BUCKET_FIELDS = "start openYesMicro highYesMicro lowYesMicro closeYesMicro volumeMicro trades";

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  await h.core.receiveAll([marketOpened(), tradeExecuted(1, 512_345), tradeExecuted(2, 600_000), marketOpened({ marketId: SNOW, question: "Snow?" })]);
});
afterEach(() => h.close());

const rest = async (path: string) => (await call(h, "GET", `/v1/market-data${path}`)).body!;

describe("the queries", () => {
  it("answer a market as REST does, with the status in the schema's spelling", async () => {
    await h.core.receive(marketResolved());
    const { status, data, errors } = await graphql(h, `{ market(id: "${RAIN}") { ${MARKET_FIELDS} } }`);
    expect({ status, errors }).toEqual({ status: 200, errors: [] });
    const market = await rest(`/markets/${RAIN}`);
    expect(data!["market"]).toEqual({ ...market, status: "RESOLVED" });
  });

  it("page the markets with the cursors of REST", async () => {
    const page = `query($after: String) { markets(first: 1, after: $after) { items { marketId } pageInfo { hasNextPage endCursor } } }`;
    const first = (await graphql(h, page)).data!["markets"];
    expect(first.pageInfo).toEqual({ hasNextPage: true, endCursor: (await rest("/markets?limit=1"))["nextCursor"] });
    const second = (await graphql(h, page, { after: first.pageInfo.endCursor })).data!["markets"];
    expect([...first.items, ...second.items]).toEqual([{ marketId: SNOW }, { marketId: RAIN }]);
    expect(second.pageInfo).toEqual({ hasNextPage: false, endCursor: null });
  });

  it("take a status and ids", async () => {
    await h.core.receive(marketResolved());
    const answer = await graphql(
      h,
      `{ open: markets(status: OPEN) { items { marketId } } named: markets(ids: ["${RAIN.toUpperCase()}", "${SNOW}"]) { items { status } } }`,
    );
    expect(answer.data).toEqual({ open: { items: [{ marketId: SNOW }] }, named: { items: [{ status: "RESOLVED" }, { status: "OPEN" }] } });
  });

  it("answer the history as REST does", async () => {
    const query = `query($from: DateTime, $to: DateTime) { history(marketId: "${RAIN}", interval: ONE_MINUTE, from: $from, to: $to, first: 2) {
      marketId interval from to previousCloseYesMicro buckets { ${BUCKET_FIELDS} } pageInfo { hasNextPage endCursor } } }`;
    const range = { from: minute(1).toISOString(), to: minute(60).toISOString() };
    const { data } = await graphql(h, query, range);
    const expected = await rest(`/markets/${RAIN}/history?interval=1m&from=${range.from}&to=${range.to}&limit=2`);
    const { nextCursor, ...history } = expected;
    expect(data!["history"]).toEqual({ ...history, interval: "ONE_MINUTE", pageInfo: { hasNextPage: nextCursor !== null, endCursor: nextCursor } });
    expect(data!["history"].buckets).toHaveLength(2);
  });

  it("answer the other fields when one fails", async () => {
    const answer = await graphql(h, `{ there: market(id: "${RAIN}") { version } gone: market(id: "${GLOBEX}") { version } }`);
    expect(answer.status).toBe(200);
    expect(answer.data).toEqual({ there: { version: 1 }, gone: null });
    expect(answer.errors).toMatchObject([{ path: ["gone"], extensions: { code: "not_found", status: 404 } }]);
  });
});

describe("the errors", () => {
  it.each([
    ["market", `{ market(id: "${RAIN}", afterSequence: 9) { version } }`, { code: "updating", status: 409, lastTradeSequence: 2 }],
    ["an id", `{ market(id: "7") { version } }`, { code: "validation_failed", status: 400, fields: [{ field: "id" }] }],
    ["a page size", `{ markets(first: 101) { items { version } } }`, { code: "validation_failed", fields: [{ field: "first" }] }],
    ["a cursor", `{ markets(after: "x") { items { version } } }`, { code: "validation_failed", fields: [{ field: "after" }] }],
    ["ids with a page", `{ markets(ids: ["${RAIN}"], first: 1) { items { version } } }`, { fields: [{ field: "ids" }] }],
    ["a sequence", `{ market(id: "${RAIN}", afterSequence: 0) { version } }`, { fields: [{ field: "afterSequence" }] }],
    ["a market id", `{ history(marketId: "7") { marketId } }`, { fields: [{ field: "marketId" }] }],
    ["a leap second", `{ history(marketId: "${RAIN}", to: "2026-12-31T23:59:60Z") { marketId } }`, { fields: [{ field: "to" }] }],
    ["a range", `{ history(marketId: "${RAIN}", interval: ONE_MINUTE, from: "2000-01-01T00:00:00Z") { marketId } }`, { code: "validation_failed", maxPoints: 1000 }],
  ])("carry the code of REST: %s", async (_name, query, extensions) => {
    const { status, errors: found } = await graphql(h, query);
    expect(status).toBe(200);
    expect(found).toHaveLength(1);
    expect(found[0]!.extensions).toMatchObject(extensions);
  });

  it("name the argument in the message too", async () => {
    const { errors: found } = await graphql(h, "{ markets(first: 0) { items { version } } }");
    expect(found[0]!.message).toBe("first must be an integer from 1 to 100");
  });

  it("say when the history is paused, and when to try again", async () => {
    h.rules.enabled = false;
    const answer = await graphql(h, `{ history(marketId: "${RAIN}") { marketId } }`);
    expect(answer.errors[0]!.extensions).toEqual({ code: "history_paused", status: 503, retryAfterSeconds: 30 });
  });

  it("say when the tenant is not set up yet", async () => {
    const token = await h.identity.sign({ organization: memberOf(GLOBEX, "/trader") });
    const answer = await graphql(h, "{ markets { items { version } } }", undefined, { token });
    expect(codes(answer)).toEqual(["tenant_not_ready"]);
  });

  it("never show what went wrong inside", async () => {
    h.core.store.findTenant = () => Promise.reject(new Error("password authentication failed for market_data"));
    const answer = await graphql(h, "{ markets { items { version } } }");
    expect(answer.errors).toEqual([
      { message: "The service failed to handle the request", path: ["markets"], locations: [{ line: 1, column: 3 }], extensions: { code: "internal_error", status: 500 } },
    ]);
    expect(h.logLines.join("")).toContain("password authentication failed");
  });

  it.each([
    ["not GraphQL", "{ markets", "graphql_syntax_error"],
    ["an unknown field", "{ markets { items { price } } }", "graphql_validation_failed"],
    ["a mutation", "mutation { markets { items { version } } }", "graphql_validation_failed"],
    ["a wrong literal", `{ markets(first: "ten") { items { version } } }`, "graphql_validation_failed"],
    ["a text that is no date-time", `{ history(marketId: "${RAIN}", from: "today") { marketId } }`, "validation_failed"],
    ["a Long that is a fraction", `{ market(id: "${RAIN}", afterSequence: 1.5) { version } }`, "validation_failed"],
  ])("refuse %s with 400 and no data", async (_name, query, code) => {
    const answer = await graphql(h, query);
    expect(answer).toMatchObject({ status: 400, data: undefined });
    expect(codes(answer)).toEqual([code]);
  });

  it("refuse a variable of the wrong type and an unknown operation", async () => {
    const answer = await graphql(h, "query($first: Int) { markets(first: $first) { items { version } } }", { first: "ten" });
    expect([answer.status, ...codes(answer)]).toEqual([400, "graphql_validation_failed"]);
    const named = await call(h, "POST", GRAPHQL, { body: { query: "query A { markets { items { version } } }", operationName: "B" } });
    expect(named.status).toBe(400);
    expect(named.body!["errors"]).toMatchObject([{ extensions: { code: "graphql_validation_failed" } }]);
  });

  it("do not suggest names while introspection is off", async () => {
    expect((await graphql(h, "{ market_ { version } }")).errors[0]!.message).not.toContain("Did you mean");
  });
});

describe("the endpoint", () => {
  const query = "{ markets { items { version } } }";

  it("asks for a token and a tenant role before it reads the body", async () => {
    const none = await call(h, "POST", GRAPHQL, { token: null, body: {} });
    expect([none.status, none.headers["www-authenticate"]]).toEqual([401, "Bearer"]);
    expect(none.body).toEqual({ errors: [{ message: expect.any(String), extensions: { code: "unauthorized", status: 401 } }] });
    const platform = await h.identity.sign({ organization: null, realmRoles: ["platform-admin"] });
    const refused = await call(h, "POST", GRAPHQL, { token: platform, body: {} });
    expect([refused.status, refused.body!["errors"][0].extensions.code]).toEqual([403, "forbidden"]);
  });

  it("says that the keys cannot be fetched", async () => {
    const down = await createHarness({ getKey: () => Promise.reject(new errors.JWKSTimeout()) });
    const answer = await call(down, "POST", GRAPHQL, { body: { query } });
    expect([answer.status, answer.headers["retry-after"], answer.body!["errors"][0].extensions.code]).toEqual([503, "5", "identity_provider_unavailable"]);
    await down.close();
  });

  it("is not cached", async () => {
    const answer = await call(h, "POST", GRAPHQL, { body: { query } });
    expect(answer.headers["cache-control"]).toBe("private, no-store");
  });

  it.each([
    ["a batch of queries", [{ query }, { query }], 400, "validation_failed"],
    ["no query", {}, 400, "validation_failed"],
    ["a query that is too long", { query: `{ ${" ".repeat(10_000)}}` }, 400, "validation_failed"],
    ["a body that is too large", { query, variables: { filler: "x".repeat(20_000) } }, 413, "bad_request"],
  ])("refuses %s", async (_name, body, status, code) => {
    const answer = await call(h, "POST", GRAPHQL, { body });
    expect([answer.status, answer.body!["errors"][0].extensions.code]).toEqual([status, code]);
  });

  it("answers POST only, so no link runs a query", async () => {
    const answer = await call(h, "GET", `${GRAPHQL}?query=${encodeURIComponent(query)}`);
    expect([answer.status, answer.headers["allow"], answer.body!["errors"][0].extensions.code]).toEqual([405, "POST", "method_not_allowed"]);
    expect((await call(h, "GET", `${GRAPHQL}/playground`)).body).toMatchObject({ code: "not_found", status: 404 });
  });
});

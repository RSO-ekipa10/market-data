import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RAIN, marketOpened } from "../support/fakes.js";
import { codes, graphql } from "../support/graphql.js";
import { createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

const MARKET_FIELDS = `marketId question status closeTime openedAt closedAt resolvedAt outcome startingPriceYesMicro
  lastPriceYesMicro currentPriceYesMicro volumeMicro tradeCount lastTradeSequence lastTradeAt version`;

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
  await h.core.receive(marketOpened());
});
afterEach(() => h.close());

/** Runs a query under limits of its own. */
async function under(limits: { maxDepth?: number; maxComplexity?: number }, query: string, variables?: object) {
  const limited = await createHarness({ graphql: limits });
  await limited.core.receive(marketOpened());
  const answer = await graphql(limited, query, variables);
  await limited.close();
  return answer;
}

describe("the depth limit", () => {
  const query = "{ markets { items { version } } }";

  it("counts levels of fields, through fragments too", async () => {
    const spread = "{ markets { ... on MarketPage { ...Items } } } fragment Items on MarketPage { items { version } }";
    for (const document of [query, spread]) {
      expect(codes(await under({ maxDepth: 3 }, document))).toEqual([]);
      const refused = await under({ maxDepth: 2 }, document);
      expect([refused.status, ...codes(refused)]).toEqual([400, "depth_limit_exceeded"]);
    }
  });

  it("leaves a fragment cycle to graphql's own rule", async () => {
    const answer = await graphql(h, "{ markets { ...A } } fragment A on MarketPage { ...B } fragment B on MarketPage { ...A }");
    expect(codes(answer)).toEqual(["graphql_validation_failed"]);
  });
});

describe("the cost limit", () => {
  // markets (21), and for each row: items and its field.
  const page = (first: string) => `{ markets${first} { items { version } } }`;

  it("counts what is under a list once for every row asked for", async () => {
    expect(codes(await under({ maxComplexity: 41 }, page("(first: 10)")))).toEqual([]);
    expect(codes(await under({ maxComplexity: 40 }, page("(first: 10)")))).toEqual(["complexity_limit_exceeded"]);
    // Without `first`, the default page of 20; with ids, their number.
    expect(codes(await under({ maxComplexity: 60 }, page("")))).toEqual(["complexity_limit_exceeded"]);
    expect(codes(await under({ maxComplexity: 23 }, page(`(ids: ["${RAIN}"])`)))).toEqual([]);
  });

  it("reads the page size from a variable, or from its default", async () => {
    const query = "query($n: Int = 50) { markets(first: $n) { items { version } } }";
    expect(codes(await under({ maxComplexity: 60 }, query))).toEqual(["complexity_limit_exceeded"]);
    expect(codes(await under({ maxComplexity: 60 }, query, { n: 2 }))).toEqual([]);
    expect(codes(await under({ maxComplexity: 60 }, query, { n: 30 }))).toEqual(["complexity_limit_exceeded"]);
  });

  it("is not misled by a variable with the name of an object's own method", async () => {
    const query = "query($toString: [ID!]) { markets(ids: $toString, first: 100) { items { version } } }";
    expect(codes(await under({ maxComplexity: 220 }, query))).toEqual(["complexity_limit_exceeded"]);
    expect(codes(await under({ maxComplexity: 221 }, query))).toEqual([]);
  });

  it("charges the rows of a page that selects none of them", async () => {
    const query = `{ history(marketId: "${RAIN}", first: 500) { marketId } }`;
    expect(codes(await under({ maxComplexity: 520 }, query))).toEqual(["complexity_limit_exceeded"]);
    expect(codes(await under({ maxComplexity: 521 }, query))).toEqual([]);
    const wide = "{ markets(first: 100) { items { a: history(first: 500) { marketId } b: history(first: 499) { marketId } } } }";
    expect(codes(await graphql(h, wide))).toEqual(["complexity_limit_exceeded"]);
  });

  it("limits the reads of one query", async () => {
    const reads = (count: number) => `{ ${Array.from({ length: count }, (_, i) => `a${i}: market(id: "${RAIN}") { version }`).join(" ")} }`;
    expect(codes(await graphql(h, reads(20)))).toEqual([]);
    expect(codes(await graphql(h, reads(21)))).toEqual(["complexity_limit_exceeded"]);
  });

  it("charges every alias", async () => {
    const three = `{ a: market(id: "${RAIN}") { version } b: market(id: "${RAIN}") { version } c: market(id: "${RAIN}") { version } }`;
    expect(codes(await under({ maxComplexity: 66 }, three))).toEqual([]);
    expect(codes(await under({ maxComplexity: 65 }, three))).toEqual(["complexity_limit_exceeded"]);
  });

  it("lets a full page of markets and a full page of buckets through", async () => {
    const buckets = `{ history(marketId: "${RAIN}", first: 500) { buckets { start openYesMicro highYesMicro lowYesMicro closeYesMicro volumeMicro trades } } }`;
    expect(codes(await graphql(h, `{ markets(first: 100) { items { ${MARKET_FIELDS} } } }`))).toEqual([]);
    expect(codes(await graphql(h, buckets))).toEqual([]);
  });
});

describe("the history of each market", () => {
  const page = (markets: number, buckets: number) =>
    `{ markets(first: ${markets}) { items { history(first: ${buckets}) { buckets { closeYesMicro } } } } }`;

  it("costs a read and its buckets for every market", async () => {
    // markets (21); for each of 2 markets: items (1), history (21) and, for each of 3 buckets, buckets and its field.
    expect(codes(await under({ maxComplexity: 77 }, page(2, 3)))).toEqual([]);
    expect(codes(await under({ maxComplexity: 76 }, page(2, 3)))).toEqual(["complexity_limit_exceeded"]);
  });

  it("is refused for many markets with long histories", async () => {
    const refused = await graphql(h, page(100, 500));
    expect([refused.status, ...codes(refused)]).toEqual([400, "complexity_limit_exceeded"]);
    expect(codes(await graphql(h, page(20, 100)))).toEqual([]);
  });
});

describe("the selection limit", () => {
  it("refuses a document that repeats a field over and over", async () => {
    const answer = await graphql(h, `{ markets { items { ${"version ".repeat(199)} } } }`);
    expect([answer.status, ...codes(answer)]).toEqual([400, "complexity_limit_exceeded"]);
    expect(codes(await graphql(h, `{ markets { items { ${"version ".repeat(198)} } } }`))).not.toContain("graphql_syntax_error");
  });

  it("stops reading a document of too many tokens", async () => {
    expect(codes(await graphql(h, `{ ${"a ".repeat(2000)}}`))).toEqual(["graphql_syntax_error"]);
  });
});

describe("introspection", () => {
  const query = "{ __schema { queryType { name } } }";

  it("is refused where it is off, while __typename is not", async () => {
    const refused = await graphql(h, query);
    expect([refused.status, ...codes(refused)]).toEqual([400, "introspection_disabled"]);
    expect((await graphql(h, `{ __type(name: "Market") { name } }`)).status).toBe(400);
    expect((await graphql(h, "{ __typename }")).data).toEqual({ __typename: "Query" });
  });

  it("answers where it is on", async () => {
    const open = await createHarness({ graphql: { introspection: true } });
    expect((await graphql(open, query)).data).toEqual({ __schema: { queryType: { name: "Query" } } });
    await open.close();
  });
});

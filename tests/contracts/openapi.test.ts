import { STATUS_CODES } from "node:http";
import { errors } from "jose";
import { describe, expect, it } from "vitest";
import { INTERVALS } from "../../src/domain/history.js";
import { MARKET_STATUSES } from "../../src/domain/projection.js";
import { MAX_PRICE_MICRO, MIN_PRICE_MICRO, OUTCOMES } from "../../src/domain/units.js";
import { answerErrors, describedBodies, openapi, resolve } from "../support/contracts.js";
import type { Doc } from "../support/contracts.js";
import { GLOBEX, RAIN, marketOpened, tradeExecuted } from "../support/fakes.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { memberOf } from "../support/tokens.js";

const operations = Object.entries(openapi["paths"] as Record<string, Doc>).flatMap(([path, item]) =>
  Object.entries(item as Record<string, Doc>).map(([method, operation]) => ({ route: `${method.toUpperCase()} ${path}`, operation })),
);
const bodies = describedBodies();
const schema = (name: string): Doc => openapi["components"].schemas[name] as Doc;

/** Sends a request and holds the answer against what the contract says of that route and status. */
async function expectAnswer(h: Harness, route: string, url: string, status: number, token?: string | null): Promise<void> {
  const answer = await call(h, "GET", url, token === undefined ? {} : { token });
  expect(answer.status, `${url} ${JSON.stringify(answer.body)}`).toBe(status);
  const { operationId } = operations.find((operation) => operation.route === route)!.operation;
  const described = bodies.find((body) => body.where === `${String(operationId)} ${status}`);
  expect(described, `${route} ${status}`).toBeDefined();
  expect(answerErrors(described!.schema, answer.body), url).toEqual([]);
  for (const header of described!.headers) expect(answer.headers[header], `${route} ${status} ${header}`).toBeTruthy();
}

describe("contracts/openapi.yaml", () => {
  it("describes exactly the routes the service registers, but for the GraphQL endpoint", async () => {
    const h = await createHarness();
    const registered = h.app.registeredRoutes.map(({ method, url }) => `${method} ${url.replace(/:(\w+)/g, "{$1}")}`);
    await h.close();
    // Its contract is contracts/graphql/schema.graphql (graphql.test.ts).
    const described = [...operations.map(({ route }) => route), "POST /v1/market-data/graphql"];
    expect(registered.sort()).toEqual(described.sort());
  });

  it("asks for a token everywhere but on the health probes", () => {
    const open = operations.filter(({ operation }) => operation["security"]?.length === 0).map(({ route }) => route);
    expect(open).toEqual(["GET /health/startup", "GET /health/ready", "GET /health/live"]);
  });

  it("shows an example of every body", () => {
    expect(bodies.length).toBeGreaterThan(operations.length);
    for (const { where, examples } of bodies) expect(examples, where).not.toHaveLength(0);
  });

  it("has only examples that match their schema", () => {
    for (const { where, schema: described, examples } of bodies) {
      for (const example of examples) expect(answerErrors(described, example), where).toEqual([]);
    }
  });

  it("shows problems with the type and title that follow from code and status", () => {
    for (const { where, status, examples } of bodies.filter((body) => body.status >= 400)) {
      for (const example of examples as { code: string }[]) {
        expect(example, where).toMatchObject({
          type: `urn:chance:problem:${example.code.replaceAll("_", "-")}`,
          title: STATUS_CODES[status],
          status,
        });
      }
    }
  });

  it("names the statuses, outcomes, intervals and prices of the domain", () => {
    expect(schema("MarketStatus")["enum"]).toEqual([...MARKET_STATUSES]);
    expect(schema("Market")["properties"].outcome.enum).toEqual([...OUTCOMES, null]);
    expect(schema("History")["properties"].interval.enum).toEqual(INTERVALS);
    expect(resolve(openapi, { $ref: "#/components/schemas/PriceMicro" })).toMatchObject({ minimum: MIN_PRICE_MICRO, maximum: MAX_PRICE_MICRO });
  });
});

describe("the answers of the service", () => {
  it("match the contract, with data and without", async () => {
    const h = await createHarness();
    await h.core.receiveAll([marketOpened(), tradeExecuted(1, 512_345)]);
    const list = "/v1/market-data/markets";
    const one = `${list}/${RAIN}`;
    const nobody = `${list}/018f3c1e-7a00-7000-8000-000000000999`;
    const LIST = "GET /v1/market-data/markets";
    const ONE = "GET /v1/market-data/markets/{marketId}";
    const HISTORY = "GET /v1/market-data/markets/{marketId}/history";

    await expectAnswer(h, LIST, list, 200);
    await expectAnswer(h, LIST, `${list}?limit=0`, 400);
    await expectAnswer(h, ONE, one, 200);
    await expectAnswer(h, ONE, nobody, 404);
    await expectAnswer(h, ONE, `${one}?afterSequence=9`, 409);
    await expectAnswer(h, HISTORY, `${one}/history`, 200);
    await expectAnswer(h, HISTORY, `${one}/history?interval=1m&from=2000-01-01T00:00:00Z`, 400);
    h.rules.enabled = false;
    await expectAnswer(h, HISTORY, `${one}/history`, 503);
    await expectAnswer(h, "GET /health/ready", "/health/ready", 200);
    h.setDraining(true);
    await expectAnswer(h, "GET /health/ready", "/health/ready", 503);
    await h.close();
  });

  it.each([
    ["GET /v1/market-data/markets", "/v1/market-data/markets"],
    ["GET /v1/market-data/markets/{marketId}", `/v1/market-data/markets/${RAIN}`],
    ["GET /v1/market-data/markets/{marketId}/history", `/v1/market-data/markets/${RAIN}/history`],
  ])("match the contract when %s is refused", async (route, url) => {
    const h = await createHarness();
    await expectAnswer(h, route, url, 401, null);
    await expectAnswer(h, route, url, 403, await h.identity.sign({ organization: null }));
    await expectAnswer(h, route, url, 503, await h.identity.sign({ organization: memberOf(GLOBEX, "/trader") }));
    await h.close();

    const withoutKeys = await createHarness({ getKey: () => Promise.reject(new errors.JWKSTimeout()) });
    await expectAnswer(withoutKeys, route, url, 503);
    await withoutKeys.close();
  });
});

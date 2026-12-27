import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startTracing } from "../../src/adapters/tracing/tracing.js";
import type { Tracing } from "../../src/adapters/tracing/tracing.js";
import { tenantOfRequest } from "../../src/web/auth.js";
import { refusedWhilePaused } from "../../src/web/problems.js";
import { RecordingLogger } from "../support/core.js";
import { ACME, RAIN, marketOpened, tradeExecuted } from "../support/fakes.js";
import { GRAPHQL } from "../support/graphql.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { startTraceStore } from "../support/traces.js";

// The traces of the whole application, wired the way src/main.ts wires them.

const TRACE = "0af7651916cd43dd8448eb211c80319c";
const CALLER = "b7ad6b7169203331";
const TRACEPARENT = `00-${TRACE}-${CALLER}-01`;

let store: Awaited<ReturnType<typeof startTraceStore>>;
let tracing: Tracing;
let h: Harness;
beforeEach(async () => {
  store = await startTraceStore();
  tracing = await startTracing({
    service: "market-data",
    version: "test",
    endpoint: store.url,
    tenantOf: tenantOfRequest,
    refusedOnPurpose: refusedWhilePaused,
    logger: new RecordingLogger(),
  });
  h = await createHarness({ tracing });
  await h.core.receiveAll([marketOpened(), tradeExecuted(1, 450_000)]);
});
afterEach(async () => {
  await h.close();
  await tracing.stop();
  await store.close();
});

/** Name, status, tenant and whether it failed, of every span so far. */
const requests = () => store.spans().map(({ name, attributes, failed }) => [name, attributes["http.response.status_code"], attributes["tenant.id"], failed]);

const MARKET = `/v1/market-data/markets/${RAIN}`;

describe("the traces of the API", () => {
  it("name the route and the tenant of the checked token, and hold nothing that the caller wrote", async () => {
    await call(h, "GET", "/v1/market-data/markets?cursor=private-cursor", { headers: { "x-correlation-id": "private-correlation" } });
    await call(h, "GET", MARKET, { headers: { traceparent: TRACEPARENT } });
    await call(h, "GET", `${MARKET}/history?interval=private-interval`);
    await call(h, "GET", MARKET, { token: "private-token" });
    await call(h, "GET", "/private-path?q=private-query");
    await call(h, "GET", "/health/live");
    await tracing.stop();

    expect(requests()).toEqual([
      ["GET /v1/market-data/markets", 400, ACME, false],
      ["GET /v1/market-data/markets/:marketId", 200, ACME, false],
      ["GET /v1/market-data/markets/:marketId/history", 400, ACME, false],
      ["GET /v1/market-data/markets/:marketId", 401, undefined, false],
      ["GET", 404, undefined, false],
    ]);
    expect(store.spans()[1]).toMatchObject({ kind: "server", traceId: TRACE, parentSpanId: CALLER });
    for (const secret of ["private", RAIN, "Bearer", h.traderToken]) expect(store.raw()).not.toContain(secret);
  });

  it("name a GraphQL request after its endpoint, with nothing of the query, its variables or its operation name", async () => {
    const query = "query privateOperation($privateId: ID!) { privateAlias: market(id: $privateId) { question } }";
    const good = await call(h, "POST", GRAPHQL, { body: { query, operationName: "privateOperation", variables: { privateId: RAIN } }, headers: { traceparent: TRACEPARENT } });
    const bad = await call(h, "POST", GRAPHQL, { body: { query: "{ privateField }" } });
    await tracing.stop();

    expect(good.body).toEqual({ data: { privateAlias: { question: "Will it rain at the picnic?" } } });
    expect(bad.status).toBe(400);
    expect(store.spans()).toEqual([
      expect.objectContaining({
        name: `POST ${GRAPHQL}`,
        kind: "server",
        traceId: TRACE,
        parentSpanId: CALLER,
        attributes: { "http.request.method": "POST", "http.route": GRAPHQL, "http.response.status_code": 200, "tenant.id": ACME },
      }),
      expect.objectContaining({ name: `POST ${GRAPHQL}`, failed: false }),
    ]);
    for (const secret of ["private", RAIN, "picnic"]) expect(store.raw()).not.toContain(secret);
  });

  it("show a paused history with its 503, but not as a failure of the service, as a database that is away is", async () => {
    h.rules.enabled = false;
    expect((await call(h, "GET", `${MARKET}/history`)).body).toMatchObject({ code: "history_paused" });
    h.rules.enabled = true;
    h.core.store.findTenant = () => Promise.reject(Object.assign(new Error("private-address refused"), { code: "ECONNREFUSED" }));
    expect((await call(h, "GET", `${MARKET}/history`)).body).toMatchObject({ code: "database_unavailable" });
    await tracing.stop();

    expect(requests()).toEqual([
      ["GET /v1/market-data/markets/:marketId/history", 503, ACME, false],
      ["GET /v1/market-data/markets/:marketId/history", 503, ACME, true],
    ]);
    expect(store.raw()).not.toContain("private");
  });

  it("start anew when a request names its trace twice", async () => {
    await h.app.listen({ host: "127.0.0.1", port: 0 });
    const { port } = h.app.server.address() as AddressInfo;
    const status = await new Promise((resolve, reject) => {
      const headers = { authorization: `Bearer ${h.traderToken}`, traceparent: [TRACEPARENT, `00-${"1".repeat(32)}-${CALLER}-01`] };
      httpRequest({ host: "127.0.0.1", port, path: MARKET, headers }, (response) => resolve(response.resume().statusCode)).on("error", reject).end();
    });
    await tracing.stop();

    expect(status).toBe(200);
    const [span] = store.spans();
    expect(span?.parentSpanId).toBeNull();
    expect([TRACE, "1".repeat(32)]).not.toContain(span?.traceId);
  });

  it("are named once in every log line of their request, the first and the last one included", async () => {
    const from = h.logLines.length;
    await call(h, "GET", MARKET);
    await tracing.stop();

    const lines = h.logLines.slice(from);
    expect(lines.map((line) => (JSON.parse(line) as { msg: string }).msg)).toEqual(["incoming request", "request completed"]);
    const [span] = store.spans();
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ trace_id: span?.traceId, span_id: span?.spanId });
      expect(line.match(/"trace_id"/g)).toHaveLength(1);
    }
  });
});

describe("the tracing in src/main.ts", () => {
  // It listens on ports and ends the process, so no test runs it; its text is checked instead.
  const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

  it("goes to the configured address, is attached to the application, the consumers and the database pool, and stops last", () => {
    expect(main).toContain("endpoint: config.tracesEndpoint, tenantOf: tenantOfRequest, refusedOnPurpose: refusedWhilePaused,");
    expect(main).toMatch(/buildApp\(\{ logger, metrics, tracing,/);
    expect(main).toContain("(data, handling) => handleTenantMessage(data, { consumer: TENANTS_CONSUMER.name, tenants, logger, handling })");
    expect(main).toContain("(data, handling) => handleMarketMessage(data, { consumer: spec.name, events, logger, handling })");
    // Before anything asks the pool for a connection.
    expect(main).toMatch(/createPool\(config\.databaseUrl, config\.databasePoolMax, logger\); if \(pool !== null\) traceDatabase\(pool\);/);
    expect(main).toMatch(/stopTracing: \(\) => tracing\.stop\(\), \}, \{ logger,/);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { createMetrics, startMetricsServer } from "../../src/adapters/metrics/metrics.js";
import type { MetricsServer } from "../../src/adapters/metrics/metrics.js";
import { samplesOf } from "../support/metrics.js";

let server: MetricsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function listen(registry = createMetrics({ tenantOf: () => null, version: "test" }).registry): Promise<string> {
  server = await startMetricsServer(registry, { port: 0, host: "127.0.0.1" });
  return `http://127.0.0.1:${server.port}`;
}

describe("the metrics listener", () => {
  it("serves the registry at GET /metrics", async () => {
    const base = await listen();

    const answer = await fetch(`${base}/metrics`);

    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("# TYPE http_requests_total counter");
  });

  it("answers no other path and no other method", async () => {
    const base = await listen();

    expect((await fetch(`${base}/v1/market-data/markets`)).status).toBe(404);
    expect((await fetch(`${base}/metrics`, { method: "POST" })).status).toBe(405);
  });
});

describe("the version", () => {
  it("is in the registry before the first request", async () => {
    const { registry } = createMetrics({ tenantOf: () => null, version: "c0ffee" });
    expect(await samplesOf(registry, "service_info")).toEqual([{ labels: { version: "c0ffee" }, value: 1 }]);
  });
});

describe("the database pool gauges", () => {
  it("are read from the pool at each scrape", async () => {
    const pool = { totalCount: 1, idleCount: 1, waitingCount: 0 };
    const { registry } = createMetrics({ tenantOf: () => null, version: "test", pool });
    Object.assign(pool, { totalCount: 5, idleCount: 0, waitingCount: 2 });

    expect((await samplesOf(registry, "db_pool_connections")).map(({ value }) => value)).toEqual([5, 0]);
    expect(await samplesOf(registry, "db_pool_waiting_clients")).toEqual([{ labels: {}, value: 2 }]);
  });
});

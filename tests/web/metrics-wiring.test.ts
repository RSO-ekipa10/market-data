import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// src/main.ts listens on ports and ends the process, so no test runs it; its text is checked instead.
const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

describe("the metrics in src/main.ts", () => {
  it("know the verified tenant, the running version and the database pool, and reach the application", () => {
    expect(main).toContain("createMetrics({ tenantOf: tenantOfRequest, version: config.version, pool: pool ?? undefined })");
    expect(main).toMatch(/buildApp\(\{ logger, metrics,/);
  });

  it("count the events of the consumers and of a local run, and the GraphQL errors", () => {
    expect(main).toContain("createMarketDataMetrics(metrics.registry, ERROR_CODES)");
    expect(main).toContain("buildConsumers(config.natsUrl, store, marketData.projection, logger)");
    expect(main).toContain("new RecordEvent({ ...deps, meter })");
    expect(main).toContain("new RecordEvent({ ...deps, meter: marketData.projection })");
    expect(main).toContain("onGraphqlError: marketData.graphqlError,");
  });

  it("are served on their own port and closed after the API", () => {
    expect(main).toContain("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(main).toContain("await app.close(); await metricsServer.close();");
  });
});

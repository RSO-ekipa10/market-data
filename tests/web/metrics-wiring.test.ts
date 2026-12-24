import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// src/main.ts listens on ports and ends the process, so no test runs it; its text is checked instead.
const main = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8").replace(/\s+/g, " ");

describe("the metrics in src/main.ts", () => {
  it("know the verified tenant and the database pool, and reach the application", () => {
    expect(main).toContain("createMetrics({ tenantOf: tenantOfRequest, pool: pool ?? undefined })");
    expect(main).toMatch(/buildApp\(\{ logger, metrics,/);
  });

  it("are served on their own port and closed after the API", () => {
    expect(main).toContain("startMetricsServer(metrics.registry, { port: config.metricsPort })");
    expect(main).toContain("await app.close(); await metricsServer.close();");
  });
});

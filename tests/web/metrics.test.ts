import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";
import { ACME } from "../support/fakes.js";

const MARKETS = "/v1/market-data/markets";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(() => h.close());

const counted = async () => (await samplesOf(h.registry, "http_requests_total")).map(({ labels }) => labels);

describe("the request metrics", () => {
  it("name the route by its template and the tenant of the verified token", async () => {
    await call(h, "GET", `${MARKETS}/018f3c1e-7a00-7000-8000-000000000999`);

    expect(await counted()).toEqual([{ method: "GET", route: `${MARKETS}/:marketId`, status_code: "404", tenant: ACME }]);
  });

  it("take no tenant from a request whose token was not accepted", async () => {
    await call(h, "GET", MARKETS, { token: "not-a-token", headers: { "x-tenant-id": ACME } });

    expect(await counted()).toEqual([{ method: "GET", route: MARKETS, status_code: "401", tenant: "none" }]);
  });

  it("do not make a label of a path that no route serves", async () => {
    await call(h, "GET", "/v1/market-data/nothing-here");

    expect(await counted()).toEqual([{ method: "GET", route: "unmatched", status_code: "404", tenant: "none" }]);
  });

  it.each([
    [400, `${MARKETS}/%zz`],
    [414, `${MARKETS}/${"a".repeat(513)}`],
  ])("count the %i that Fastify answers before any route", async (status, url) => {
    expect((await call(h, "GET", url)).status).toBe(status);

    expect(await counted()).toEqual([{ method: "GET", route: "unmatched", status_code: String(status), tenant: "none" }]);
  });

  it("leave the metrics off the API port", async () => {
    expect((await call(h, "GET", "/metrics")).status).toBe(404);
  });
});

import { once } from "node:events";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSED_REQUEST } from "../../src/adapters/metrics/metrics.js";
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

  it("count a request whose client hung up once, as 499, under the tenant of its token", async () => {
    const answers: (() => void)[] = [];
    const findTenant = h.core.store.findTenant.bind(h.core.store);
    h.core.store.findTenant = async (id) => {
      await new Promise<void>((resolve) => answers.push(resolve));
      return findTenant(id);
    };
    await h.app.listen({ host: "127.0.0.1", port: 0 });
    const socket = connect((h.app.server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(`GET ${MARKETS} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${h.traderToken}\r\n\r\n`);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    expect(await counted()).toEqual([]);

    socket.destroy();
    const lost = { method: "GET", route: MARKETS, status_code: String(CLIENT_CLOSED_REQUEST), tenant: ACME };
    await vi.waitFor(async () => expect(await counted()).toEqual([lost]));
    answers[0]!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await samplesOf(h.registry, "http_requests_total")).toEqual([{ labels: lost, value: 1 }]);
  });

  it("leave the metrics off the API port", async () => {
    expect((await call(h, "GET", "/metrics")).status).toBe(404);
  });
});

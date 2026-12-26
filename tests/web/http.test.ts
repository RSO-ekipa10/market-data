import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import { createBaseApp } from "../../src/web/context.js";
import { registerHealthRoutes } from "../../src/web/routes/health.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.setDraining(false);
  h.failPing(null);
});

const API = "/v1/market-data/nothing";
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("correlation (X-Correlation-Id)", () => {
  it("makes an id when the caller sends none", async () => {
    const first = await call(h, "GET", "/health/live");
    const second = await call(h, "GET", "/health/live");
    expect(first.headers["x-correlation-id"]).toMatch(UUID_TEXT);
    expect(second.headers["x-correlation-id"]).not.toBe(first.headers["x-correlation-id"]);
  });

  it("returns the caller's id when it is made of letters, digits and . _ : -, and logs it, but replaces anything else", async () => {
    // The probes log only problems, so this goes to a path that does not exist.
    const kept = await call(h, "GET", API, { headers: { "x-correlation-id": "web-7f3a:order.12_x" } });
    expect(kept.headers["x-correlation-id"]).toBe("web-7f3a:order.12_x");
    expect(h.logLines.join("")).toContain('"correlationId":"web-7f3a:order.12_x"');

    for (const odd of ["has space", "semi;colon", "x".repeat(129), "line<script>"]) {
      const replaced = await call(h, "GET", "/health/live", { headers: { "x-correlation-id": odd } });
      expect(replaced.headers["x-correlation-id"], odd).toMatch(UUID_TEXT);
    }
  });
});

describe("Cache-Control", () => {
  it("is private, no-store on every /v1/ answer, the 404 of an unknown path included", async () => {
    const unknown = await call(h, "GET", API);
    expect(unknown.status).toBe(404);
    expect(unknown.headers["cache-control"]).toBe("private, no-store");
  });

  it("is not set on the health probes", async () => {
    for (const path of ["/health/startup", "/health/ready", "/health/live"]) {
      expect((await call(h, "GET", path)).headers["cache-control"], path).toBeUndefined();
    }
  });
});

describe("problem details (RFC 9457)", () => {
  it("answers an unknown path and an unsupported method as problem+json", async () => {
    const unknown = await call(h, "GET", "/v1/market-data/nothing");
    expect(unknown.status).toBe(404);
    expect(unknown.headers["content-type"]).toContain("application/problem+json");
    expect(unknown.body).toMatchObject({ status: 404, code: "not_found", title: "Not Found", type: "urn:chance:problem:not-found", instance: "/v1/market-data/nothing" });

    const method = await call(h, "POST", "/health/live", { body: {} });
    expect(method.status).toBe(404);
    expect(method.headers["content-type"]).toContain("application/problem+json");
  });

  it("names the path without the query in `instance`", async () => {
    const answer = await call(h, "GET", `${API}?token=secret`);
    expect(answer.body?.["instance"]).toBe(API);
    expect(JSON.stringify(answer.body)).not.toContain("secret");
  });

  it("answers a malformed URL as a 400 problem that does not repeat the URL", async () => {
    const answer = await call(h, "GET", `${API}/%E0%A4%A`);
    expect(answer.status).toBe(400);
    expect(answer.headers["content-type"]).toContain("application/problem+json");
    expect(answer.body).toMatchObject({ code: "bad_request", detail: "The request URL is invalid" });
  });

  it("accepts a request that carries Content-Type: application/json with an empty body", async () => {
    const answer = await call(h, "GET", "/health/live", { headers: { "content-type": "application/json" } });
    expect(answer.status).toBe(200);
  });
});

describe("a path parameter that is too long", () => {
  // The route table decides: only a route with a parameter can see one, and the health probes have none.
  it("is a 414 problem with a fixed text and the no-store header", async () => {
    const app = createBaseApp({ logger: createLogger("silent"), bodyLimit: 1024 });
    app.get("/v1/items/:id", () => ({}));
    const long = await app.inject({ method: "GET", url: `/v1/items/${"a".repeat(600)}` });
    expect(long.statusCode).toBe(414);
    expect(JSON.parse(long.body)).toMatchObject({ code: "uri_too_long", type: "urn:chance:problem:uri-too-long", detail: "A path parameter is too long" });
    expect(long.headers["cache-control"]).toBe("private, no-store");
    await app.close();
  });
});

describe("health probes", () => {
  it("answer 200 without a token", async () => {
    for (const path of ["/health/startup", "/health/ready", "/health/live"]) {
      const answer = await call(h, "GET", path);
      expect(answer.status, path).toBe(200);
      expect(answer.body).toEqual({ status: "up" });
    }
  });

  it("say not ready (503) while the process is shutting down, and when the ping fails; liveness stays up", async () => {
    h.setDraining(true);
    const draining = await call(h, "GET", "/health/ready");
    expect(draining.status).toBe(503);
    expect(draining.headers["content-type"]).toContain("application/problem+json");
    expect(draining.body).toMatchObject({ code: "shutting_down" });
    expect((await call(h, "GET", "/health/live")).status).toBe(200);
    h.setDraining(false);

    h.failPing(new Error("connection refused"));
    const down = await call(h, "GET", "/health/ready");
    expect(down.status).toBe(503);
    expect(down.body).toMatchObject({ code: "not_ready" });
    expect(JSON.stringify(down.body)).not.toContain("connection refused");
    expect((await call(h, "GET", "/health/live")).status).toBe(200);
    expect((await call(h, "GET", "/health/startup")).status).toBe(200);
  });

  it("say not ready (503) while the broker refuses a consumer, by its name; liveness stays, a restart would not help", async () => {
    h.refuseConsumers(["markets"]);
    const answer = await call(h, "GET", "/health/ready");
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "not_ready", detail: "The broker refuses the consumers markets" });
    expect((await call(h, "GET", "/health/live")).status).toBe(200);
  });

  it("say not ready (503) until the first attempt of every consumer has ended", async () => {
    h.refuseConsumers([]);
    h.holdConsumers(["trading"]);
    const answer = await call(h, "GET", "/health/ready");
    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ code: "not_ready", detail: "The consumers trading have not been tried yet" });
    h.holdConsumers([]);
    expect((await call(h, "GET", "/health/ready")).status).toBe(200);
  });

  it("say not ready (503) when the ping throws instead of rejecting", async () => {
    const app = createBaseApp({ logger: createLogger("silent"), bodyLimit: 1024 });
    registerHealthRoutes(app, {
      ping: () => {
        throw new Error("pool is closed");
      },
      isDraining: () => false,
      untriedConsumers: () => [],
      refusedConsumers: () => [],
    });
    const answer = await app.inject({ method: "GET", url: "/health/ready" });
    await app.close();
    expect(answer.statusCode).toBe(503);
    expect(answer.json()).toMatchObject({ code: "not_ready" });
  });

  it("write problem members in the order type, title, status, detail, instance, code", async () => {
    h.setDraining(true);
    const answer = await call(h, "GET", "/health/ready");
    expect(Object.keys(answer.body ?? {})).toEqual(["type", "title", "status", "detail", "instance", "code"]);
  });
});

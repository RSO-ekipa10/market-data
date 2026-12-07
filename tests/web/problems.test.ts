import type { FastifyError } from "fastify";
import { describe, expect, it } from "vitest";
import { HttpError, describeError, extensionMembers, frameworkErrorHandler } from "../../src/web/problems.js";
import { createLogger } from "../../src/logger.js";
import { createBaseApp } from "../../src/web/context.js";

// statusCode is typed as a number, but a library or plugin may set any value at run time.
const frameworkError = (statusCode: unknown, message: string): FastifyError =>
  Object.assign(new Error(message), { code: "FST_ERR_TEST", name: "FastifyError", statusCode }) as FastifyError;

describe("describeError", () => {
  it("passes the status, code, message and headers of an HttpError through", () => {
    const error = new HttpError(409, "conflict", "Already there", { "retry-after": "3" });
    expect(describeError(error)).toEqual({
      unexpected: false,
      status: 409,
      code: "conflict",
      detail: "Already there",
      headers: { "retry-after": "3" },
      details: {},
    });
  });

  it("keeps the message of a framework error with a 4xx status as a bad_request", () => {
    expect(describeError(frameworkError(415, "Unsupported Media Type"))).toMatchObject({
      unexpected: false,
      status: 415,
      code: "bad_request",
      detail: "Unsupported Media Type",
    });
  });

  it.each([[500], [503], [undefined], ["404"], [null]])("hides the message of an error with status %s and marks it unexpected", (statusCode) => {
    expect(describeError(frameworkError(statusCode, "secret internals"))).toMatchObject({
      unexpected: true,
      status: 500,
      code: "internal_error",
      detail: "The service failed to handle the request",
    });
  });
});

describe("extensionMembers", () => {
  it("drops members that would overwrite the fixed ones", () => {
    const details = { type: "x", title: "x", status: 1, detail: "x", instance: "x", code: "x", errors: [], balance: 5 };
    expect(extensionMembers(details)).toEqual({ balance: 5 });
  });

  it("writes dates as ISO 8601 text, at any depth", () => {
    const moment = new Date("2026-03-01T10:00:00.000Z");
    expect(extensionMembers({ since: moment, window: { from: moment, list: [moment, 7, null] } })).toEqual({
      since: "2026-03-01T10:00:00.000Z",
      window: { from: "2026-03-01T10:00:00.000Z", list: ["2026-03-01T10:00:00.000Z", 7, null] },
    });
  });
});

describe("error handler of the application", () => {
  it("answers an unexpected error with a fixed 500 problem and the HttpError headers of a handled one", async () => {
    const app = createBaseApp({ logger: createLogger("silent"), bodyLimit: 1024 });
    app.get("/v1/boom", () => {
      throw new Error("db password is hunter2");
    });
    app.get("/v1/limited", () => {
      throw new HttpError(429, "slow_down", "Too many requests", { "retry-after": "7" });
    });

    const boom = await app.inject({ method: "GET", url: "/v1/boom" });
    expect(boom.statusCode).toBe(500);
    expect(JSON.parse(boom.body)).toMatchObject({ code: "internal_error", detail: "The service failed to handle the request" });
    expect(boom.body).not.toContain("hunter2");

    const limited = await app.inject({ method: "GET", url: "/v1/limited" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("7");
    expect(limited.headers["cache-control"]).toBe("private, no-store");
    expect(JSON.parse(limited.body)).toMatchObject({ code: "slow_down", type: "urn:chance:problem:slow-down" });
    await app.close();
  });
});

describe("frameworkErrorHandler", () => {
  it.each([[undefined], ["414"], ["400"]])("answers an error with status %s as a 500 internal_error", async (statusCode) => {
    const app = createBaseApp({ logger: createLogger("silent"), bodyLimit: 1024 });
    app.get("/v1/early", (request, reply) => {
      frameworkErrorHandler(frameworkError(statusCode, "/v1/early?token=abc"), request, reply);
    });

    const answer = await app.inject({ method: "GET", url: "/v1/early" });
    await app.close();

    expect(answer.statusCode).toBe(500);
    expect(JSON.parse(answer.body)).toMatchObject({ status: 500, code: "internal_error" });
    expect(answer.headers["cache-control"]).toBe("private, no-store");
  });
});

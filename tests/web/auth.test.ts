import { errors } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { ACME, GLOBEX } from "../support/fakes.js";
import { memberOf } from "../support/tokens.js";
import type { TokenOptions } from "../support/tokens.js";

const LIST = "/v1/market-data/markets";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.close();
});

const ask = async (options: TokenOptions) => call(h, "GET", LIST, { token: await h.identity.sign(options) });

describe("who may read", () => {
  it.each([
    ["a trader", { organization: memberOf(ACME, "/trader") }],
    ["a tenant admin", { organization: memberOf(ACME, "/tenant-admin", "/something-else") }],
    ["an alias in capitals", { organization: memberOf(ACME.toUpperCase(), "/trader") }],
  ])("lets %s of the tenant read", async (_, options) => {
    expect((await ask(options)).status).toBe(200);
  });

  it.each<[string, TokenOptions]>([
    ["a platform admin, also one with a tenant role", { realmRoles: ["platform-admin"] }],
    ["a token without an organization", { organization: null }],
    ["an alias that is not a UUID", { organization: memberOf("acme", "/trader") }],
    ["a token without a tenant role", { organization: memberOf(ACME), realmRoles: ["trader", "tenant-admin"] }],
    ["a token with both tenant roles", { organization: memberOf(ACME, "/trader", "/tenant-admin") }],
    ["a list of aliases, which holds no groups", { organization: [ACME] }],
    ["an alias as text", { organization: ACME }],
  ])("answers 403 to %s", async (_, options) => {
    const answer = await ask(options);
    expect(answer.status).toBe(403);
    expect(answer.body).toMatchObject({ code: "forbidden" });
  });

  it("answers 401 to a token of two organizations", async () => {
    const answer = await ask({ organization: { ...memberOf(ACME, "/trader"), ...memberOf(GLOBEX, "/trader") } });
    expect(answer.status).toBe(401);
  });

  it("answers 403, not 400, when a caller without rights also sends a bad query", async () => {
    const answer = await call(h, "GET", `${LIST}?limit=0`, { token: await h.identity.sign({ organization: null }) });
    expect(answer.status).toBe(403);
  });
});

describe("tokens", () => {
  it.each([undefined, "Basic abc", "Bearer", "Bearer a b"])("asks for a bearer token when the header is %s", async (authorization) => {
    const answer = await call(h, "GET", LIST, { token: null, ...(authorization && { headers: { authorization } }) });
    expect(answer.status).toBe(401);
    expect(answer.headers["www-authenticate"]).toBe("Bearer");
  });

  it.each<[string, TokenOptions]>([
    ["of another issuer", { issuer: "https://elsewhere.test" }],
    ["for another audience", { audience: "other" }],
    ["that has expired", { expiresIn: -60 }],
    ["that never expires", { expiresIn: null }],
    ["without a subject", { subject: null }],
  ])("refuses a token %s", async (_, options) => {
    const answer = await ask(options);
    expect(answer.status).toBe(401);
    expect(answer.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
  });

  it("refuses a token signed with another key", async () => {
    const answer = await call(h, "GET", LIST, { token: await h.identity.signAsStranger() });
    expect(answer.status).toBe(401);
  });

  it("does not ask the health probes for a token", async () => {
    expect((await call(h, "GET", "/health/ready", { token: null })).status).toBe(200);
  });
});

describe("the signing keys", () => {
  it.each([
    ["the request for them times out", new errors.JWKSTimeout(), 503],
    ["the connection fails", new TypeError("fetch failed"), 503],
    ["the provider answers with an error", new errors.JOSEError("Expected 200 OK"), 503],
    ["none of them matches the token", new errors.JWKSNoMatchingKey(), 401],
  ])("answers when %s", async (_, failure, status) => {
    const failing = await createHarness({ getKey: () => Promise.reject(failure) });
    const answer = await call(failing, "GET", LIST);
    await failing.close();

    expect(answer.status).toBe(status);
    expect(answer.headers["retry-after"]).toBe(status === 503 ? "5" : undefined);
  });
});

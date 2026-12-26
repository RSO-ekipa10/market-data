import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACME, GLOBEX, RAIN, marketOpened } from "../support/fakes.js";
import { codes, graphql } from "../support/graphql.js";
import { call, createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { memberOf } from "../support/tokens.js";

const refused = (): Error => Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" });

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await h.core.receiveAll([marketOpened()]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h.close();
});

const list = "/v1/market-data/markets";

describe("while the database is away", () => {
  it.each([list, `${list}/${RAIN}`, `${list}/${RAIN}/history`])("GET %s answers 503 with Retry-After", async (url) => {
    vi.spyOn(h.core.store, "findTenant").mockRejectedValue(refused());
    const answer = await call(h, "GET", url);

    expect([answer.status, answer.headers["retry-after"]]).toEqual([503, "5"]);
    expect(answer.body).toMatchObject({ code: "database_unavailable", type: "urn:chance:problem:database-unavailable" });
    expect(JSON.stringify(answer.body)).not.toContain("10.0.0.1");
    expect(h.logLines.join("")).toContain("The database is unavailable");
  });

  it("answers a GraphQL query with the same code, not as a fault of the service", async () => {
    vi.spyOn(h.core.store, "findTenant").mockRejectedValue(refused());
    const answer = await graphql(h, "{ markets { items { marketId } } }");

    expect(codes(answer)).toEqual(["database_unavailable"]);
    expect(answer.errors[0]?.extensions).toMatchObject({ status: 503, retryAfterSeconds: 5 });
    expect(JSON.stringify(answer.errors)).not.toContain("10.0.0.1");
  });

  it("does the same for the history asked inside a list", async () => {
    const tenant = await h.core.store.findTenant(ACME);
    vi.spyOn(tenant!.direct.queries, "priceSlices").mockRejectedValue(refused());
    vi.spyOn(h.core.store, "findTenant").mockResolvedValue(tenant);
    const answer = await graphql(h, "{ markets { items { history { marketId } } } }");

    expect(codes(answer)).toEqual(["database_unavailable"]);
  });

  it("lets no status of a thrown error through a GraphQL field", async () => {
    vi.spyOn(h.core.store, "findTenant").mockRejectedValue(Object.assign(new Error("secret text"), { statusCode: 404 }));
    const answer = await graphql(h, "{ markets { items { marketId } } }");

    expect(codes(answer)).toEqual(["internal_error"]);
    expect(JSON.stringify(answer.errors)).not.toContain("secret text");
  });

  it("still calls any other failure a fault of the service", async () => {
    vi.spyOn(h.core.store, "findTenant").mockRejectedValue(Object.assign(new Error("syntax error"), { code: "42601" }));
    const answer = await call(h, "GET", list, { token: await h.identity.sign({ organization: memberOf(GLOBEX, "/trader") }) });
    expect(answer.body).toMatchObject({ status: 500, code: "internal_error" });
    expect(codes(await graphql(h, "{ markets { items { marketId } } }"))).toEqual(["internal_error"]);
  });
});

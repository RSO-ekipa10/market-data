import { Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMarketDataMetrics } from "../../src/adapters/metrics/market-data-metrics.js";
import { HistoryPaused, NotFound, TenantNotReady, Updating, ValidationFailed } from "../../src/usecases/errors.js";
import { ERROR_CODES } from "../../src/web/graphql/errors.js";
import { graphql } from "../support/graphql.js";
import { createHarness } from "../support/harness.js";
import type { Harness } from "../support/harness.js";
import { samplesOf } from "../support/metrics.js";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});
afterEach(() => h.close());

const samples = () => samplesOf(h.registry, "graphql_errors_total");

/** The codes counted since the start, with their counts. */
const counted = async (): Promise<Record<string, number>> =>
  Object.fromEntries((await samples()).filter(({ value }) => value > 0).map(({ labels, value }) => [String(labels["code"]), value]));

describe("graphql_errors_total", () => {
  it("has every code at 0 before anything failed", async () => {
    const start = await samples();

    expect(start).toContainEqual({ labels: { code: "internal_error" }, value: 0 });
    expect(start).toEqual(ERROR_CODES.map((code) => ({ labels: { code }, value: 0 })));
  });

  it("knows the code of every error a use case throws", () => {
    const thrown = [new ValidationFailed("id", "no"), new NotFound(), new Updating(1), new TenantNotReady(), new HistoryPaused()];

    for (const { code } of thrown) expect(ERROR_CODES).toContain(code);
  });

  it("counts each entry of an answer with several", async () => {
    await graphql(h, "{ markets { items { price volume } } }");

    expect(await counted()).toEqual({ graphql_validation_failed: 2 });
  });

  it.each([
    ["a token that is refused", "{ markets { items { version } } }", "nonsense", "unauthorized"],
    ["a text that does not parse", "{ markets", undefined, "graphql_syntax_error"],
    ["a query that is too deep", `{ markets { items { history { buckets { start { a { b } } } } } } }`, undefined, "depth_limit_exceeded"],
    ["a field that fails", `{ market(id: "7") { version } }`, undefined, "validation_failed"],
  ])("counts %s once", async (_what, query, token, code) => {
    const answer = await graphql(h, query, undefined, token === undefined ? {} : { token });

    const codes = answer.errors.map((error) => String(error.extensions["code"]));
    expect(codes).toContain(code);
    expect(Object.values(await counted()).reduce((sum, count) => sum + count, 0)).toBe(codes.length);
    expect(await counted()).toHaveProperty(code);
  });

  it("counts an unexpected failure as internal_error", async () => {
    h.core.store.findTenant = () => Promise.reject(new Error("the database is gone"));

    await graphql(h, "{ markets { items { version } } }");

    expect(await counted()).toEqual({ internal_error: 1 });
  });

  it("gives a code outside the list no series of its own", async () => {
    const registry = new Registry();
    const { graphqlError } = createMarketDataMetrics(registry, ["not_found"]);

    graphqlError("made_up");
    graphqlError("another");

    expect(await samplesOf(registry, "graphql_errors_total")).toEqual([
      { labels: { code: "not_found" }, value: 0 },
      { labels: { code: "unknown" }, value: 2 },
    ]);
  });
});

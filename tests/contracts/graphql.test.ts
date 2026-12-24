import { readFileSync } from "node:fs";
import { buildClientSchema, buildSchema, getIntrospectionQuery, introspectionFromSchema, isEnumType, isObjectType, printSchema } from "graphql";
import type { IntrospectionQuery } from "graphql";
import { describe, expect, it } from "vitest";
import { INTERVALS } from "../../src/domain/history.js";
import { MARKET_STATUSES } from "../../src/domain/projection.js";
import { OUTCOMES } from "../../src/domain/units.js";
import { INTERVAL_NAMES } from "../../src/web/graphql/resolvers.js";
import { openapi } from "../support/contracts.js";
import type { Doc } from "../support/contracts.js";
import { graphql } from "../support/graphql.js";
import { createHarness } from "../support/harness.js";

const contract = buildSchema(readFileSync(new URL("../../contracts/graphql/schema.graphql", import.meta.url), "utf8"));

function valuesOf(name: string): string[] {
  const type = contract.getType(name);
  if (!isEnumType(type)) throw new Error(`${name} is no enum`);
  return type.getValues().map((value) => value.name);
}

function fieldsOf(name: string): string[] {
  const type = contract.getType(name);
  if (!isObjectType(type)) throw new Error(`${name} is no type`);
  return Object.keys(type.getFields());
}

const restFields = (name: string): string[] => Object.keys((openapi["components"].schemas[name] as Doc)["properties"] as Doc);

describe("contracts/graphql/schema.graphql", () => {
  it("is the schema the service serves", async () => {
    const h = await createHarness({ graphql: { introspection: true, maxDepth: 20, maxComplexity: 100_000 } });
    const { data } = await graphql(h, getIntrospectionQuery({ specifiedByUrl: true, schemaDescription: true }));
    await h.close();
    const served = printSchema(buildClientSchema(data as unknown as IntrospectionQuery));
    expect(served).toBe(printSchema(buildClientSchema(introspectionFromSchema(contract))));
  });

  it("names the statuses, outcomes and intervals of the domain", () => {
    expect(valuesOf("MarketStatus")).toEqual(MARKET_STATUSES.map((status) => status.toUpperCase()));
    expect(valuesOf("Outcome")).toEqual([...OUTCOMES]);
    expect(valuesOf("HistoryInterval")).toEqual(INTERVALS.map((interval) => INTERVAL_NAMES[interval]));
  });

  it("offers the fields of the REST answers", () => {
    // Over REST a market's history is a request of its own.
    expect(fieldsOf("Market")).toEqual([...restFields("Market"), "history"]);
    expect(fieldsOf("PriceBucket")).toEqual(restFields("Bucket"));
    // The one difference: REST's nextCursor is in pageInfo.
    expect(fieldsOf("PriceHistory")).toEqual(restFields("History").map((field) => (field === "nextCursor" ? "pageInfo" : field)));
  });
});

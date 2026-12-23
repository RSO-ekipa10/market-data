import { describe, expect, it } from "vitest";
import { MARKET_CLOSED_TYPE, MARKET_OPENED_TYPE, MARKET_RESOLVED_TYPE, PROJECTED_TYPES, TRADE_EXECUTED_TYPE, readMarketMessage } from "../../src/domain/consumed.js";
import { TENANT_CREATED_TYPE, readTenantCreated } from "../../src/domain/tenant.js";
import { PUBLISHERS, copyText, readDoc, readText, resolve, sampleOf, schemaErrors, sha256, sourceText } from "../support/contracts.js";
import type { Doc } from "../support/contracts.js";
import { ACME, marketClosed, marketOpened, marketResolved, tenantCreated, tradeExecuted } from "../support/fakes.js";

const consumed = readDoc("asyncapi.yaml");
const copies = PUBLISHERS.map((publisher) => ({ publisher, doc: readDoc(`external/${publisher}-asyncapi.yaml`) }));
const messages = copies.flatMap(({ publisher, doc }) =>
  Object.entries(doc["components"]["messages"] as Record<string, Doc>)
    .map(([name, message]) => {
      const schema = (message["payload"]["$ref"] as string).split("/").at(-1)!;
      const properties = resolve(doc, message["payload"] as Doc)["properties"] as Doc;
      return { publisher, doc, name, schema, type: properties["type"]?.["const"] as string | undefined };
    })
    // A publisher's contract also lists the events it consumes itself; those belong to another contract.
    .filter((message) => message.type?.startsWith(`si.chance.${publisher}.`)),
);

/** The publisher's sample of an event, at both ends of its ranges. */
function samplesOf({ publisher, doc, schema, type }: (typeof messages)[number]): Record<string, unknown>[] {
  const subject = publisher === "tenants" ? "tenant/1" : "market/1";
  return (["first", "last"] as const).map(
    (pick) =>
      sampleOf(doc, { $ref: `#/components/schemas/${schema}` }, pick, {
        type,
        subject,
        tenantid: ACME,
        tenantId: ACME,
      }) as Record<string, unknown>,
  );
}

/** The example bodies the tests use, by the name of the message in contracts/asyncapi.yaml. */
const OWN = {
  TenantCreated: { type: TENANT_CREATED_TYPE, body: tenantCreated() },
  MarketOpened: { type: MARKET_OPENED_TYPE, body: marketOpened() },
  MarketClosed: { type: MARKET_CLOSED_TYPE, body: marketClosed() },
  MarketResolved: { type: MARKET_RESOLVED_TYPE, body: marketResolved() },
  TradeExecuted: { type: TRADE_EXECUTED_TYPE, body: tradeExecuted(1, 500_000) },
};

describe("the copies of the publishers' contracts", () => {
  it.each(PUBLISHERS)("contracts/README.md records the hash of the %s copy", (publisher) => {
    expect(readText("README.md")).toContain(sha256(copyText(publisher)));
  });

  // Needs the publisher's repository beside this one, so a pipeline run shows these as skipped.
  for (const publisher of PUBLISHERS) {
    const source = sourceText(publisher);
    it.skipIf(source === null)(`the ${publisher} copy equals the publisher's file`, () => {
      expect(sha256(copyText(publisher))).toBe(sha256(source!));
    });
  }
});

describe("contracts/asyncapi.yaml", () => {
  it("names exactly the events the readers accept", () => {
    expect(Object.keys(consumed["components"]["messages"])).toEqual(Object.keys(OWN));
    expect(Object.values(OWN).map((event) => event.type).slice(1)).toEqual([...PROJECTED_TYPES]);
  });

  it.each(Object.entries(OWN))("accepts the test example of %s, as the publisher's contract does", (name, { body }) => {
    expect(schemaErrors(consumed, `${name}Event`, body)).toEqual([]);
    const published = messages.find((message) => message.name === name)!;
    expect(schemaErrors(published.doc, published.schema, body)).toEqual([]);
  });

  it.each(Object.entries(OWN))("requires of %s only what its publisher always sends", (name, { type }) => {
    const published = messages.find((message) => message.type === type)!;
    const ours = resolve(consumed, { $ref: `#/components/schemas/${name}Event` });
    const theirs = resolve(published.doc, { $ref: `#/components/schemas/${published.schema}` });
    expect(theirs["required"]).toEqual(expect.arrayContaining(ours["required"] as string[]));
    if (ours["properties"]["data"]["$ref"] === undefined) return;
    const data = resolve(consumed, ours["properties"]["data"] as Doc);
    const theirData = resolve(published.doc, theirs["properties"]["data"] as Doc);
    expect(theirData["required"]).toEqual(expect.arrayContaining(data["required"] as string[]));
  });
});

describe("the readers against the publishers' contracts", () => {
  const projected = messages.filter((message) => PROJECTED_TYPES.includes(message.type!));

  it.each(projected)("project every valid $name, with a field added later", (message) => {
    for (const sample of samplesOf(message)) {
      expect(schemaErrors(message.doc, message.schema, sample)).toEqual([]);
      const later = { ...sample, data: { ...(sample["data"] as object), addedLater: "x" } };
      expect(readMarketMessage(later)).toMatchObject({ disposition: "projected", eventType: message.type, tenantId: ACME });
    }
  });

  it.each(messages.filter((message) => message.publisher !== "tenants" && !projected.includes(message)))("keep $name without projecting it", (message) => {
    for (const sample of samplesOf(message)) expect(readMarketMessage(sample)).toMatchObject({ disposition: "stored", cause: "other_type" });
  });

  it("read TenantCreated and ignore the other events of the tenants stream", () => {
    const tenants = messages.filter((message) => message.publisher === "tenants");
    expect(tenants.length).toBeGreaterThan(1);
    for (const message of tenants) {
      for (const sample of samplesOf(message)) {
        expect(readTenantCreated(sample).kind).toBe(message.type === TENANT_CREATED_TYPE ? "tenant_created" : "ignored");
      }
    }
  });
});

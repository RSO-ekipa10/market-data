import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// The contract files of this repository: what market-data reads, and the copies of the publishers' contracts that the
// tests compare it with, so that a pipeline run needs no other repository.

export type Doc = Record<string, any>;

const CONTRACTS = new URL("../../contracts/", import.meta.url);

export const readText = (file: string): string => readFileSync(new URL(file, CONTRACTS), "utf8");
export const readDoc = (file: string): Doc => parse(readText(file)) as Doc;

export const PUBLISHERS = ["markets", "trading", "tenants"] as const;
export type Publisher = (typeof PUBLISHERS)[number];

// A checkout on Windows may turn the line ends into CRLF; the recorded hash is of the file as committed.
export const sha256 = (text: string): string => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");

export const copyText = (publisher: Publisher): string => readText(`external/${publisher}-asyncapi.yaml`);

/** The publisher's own file when its repository is checked out beside this one, else null. */
export function sourceText(publisher: Publisher): string | null {
  const url = new URL(`../../../${publisher}/contracts/asyncapi.yaml`, import.meta.url);
  return existsSync(url) ? readFileSync(url, "utf8") : null;
}

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats.default(ajv);

/** Errors of a value against `#/components/schemas/<name>`; empty when valid. */
export function schemaErrors(doc: Doc, name: string, value: unknown): string[] {
  const validate = ajv.compile({ components: doc["components"], $ref: `#/components/schemas/${name}` });
  return validate(value) ? [] : (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`.trim());
}

/** A node with its local `$ref` followed and its `allOf` parts merged. */
export function resolve(doc: Doc, node: Doc): Doc {
  if (typeof node["$ref"] === "string") {
    const path = node["$ref"].slice("#/".length).split("/");
    return resolve(doc, path.reduce<any>((at, key) => at[key], doc));
  }
  if (!Array.isArray(node["allOf"])) return node;
  const merged: Doc = { properties: {}, required: [] };
  for (const part of (node["allOf"] as Doc[]).map((one) => resolve(doc, one))) {
    for (const [key, property] of Object.entries((part["properties"] ?? {}) as Doc)) {
      merged["properties"][key] = { ...merged["properties"][key], ...(property as Doc) };
    }
    merged["required"].push(...(part["required"] ?? []));
    merged["type"] ??= part["type"];
  }
  return merged;
}

/**
 * A valid value of a schema with every property filled; `pick` chooses the end of a range or of an enum. A property
 * the generator cannot satisfy (a pattern) is given by name in `given`.
 */
export function sampleOf(doc: Doc, node: Doc, pick: "first" | "last", given: Record<string, unknown>): unknown {
  const schema = resolve(doc, node);
  if ("const" in schema) return schema["const"];
  if (Array.isArray(schema["enum"])) return pick === "first" ? schema["enum"][0] : schema["enum"].at(-1);
  const type = Array.isArray(schema["type"]) ? schema["type"][0] : schema["type"];
  switch (type) {
    case "object":
      return Object.fromEntries(
        Object.entries((schema["properties"] ?? {}) as Doc).map(([key, property]) => [
          key,
          key in given ? given[key] : sampleOf(doc, property as Doc, pick, given),
        ]),
      );
    case "integer":
    case "number":
      return pick === "first" ? (schema["minimum"] ?? 1) : (schema["maximum"] ?? Number.MAX_SAFE_INTEGER);
    case "string":
      if (schema["format"] === "uuid") return "018f3c1e-7a00-7000-8000-000000000001";
      if (schema["format"] === "date-time") return "2026-11-11T10:00:00.000Z";
      return "x".repeat(pick === "first" ? (schema["minLength"] ?? 1) : (schema["maxLength"] ?? 20));
    case "boolean":
      return true;
    default:
      throw new Error(`No sample for ${JSON.stringify(schema)}: give the property in the overrides`);
  }
}

export const openapi = readDoc("openapi.yaml");

/** One JSON body that contracts/openapi.yaml describes; a shared answer counts at every operation that gives it. */
export interface DescribedBody {
  where: string;
  status: number;
  schema: Doc;
  /** In lower case, as they arrive. */
  headers: string[];
  examples: unknown[];
}

export function describedBodies(): DescribedBody[] {
  const operations = Object.values(openapi["paths"] as Record<string, Doc>).flatMap((path) => Object.values(path as Record<string, Doc>));
  return operations.flatMap(({ operationId, responses }) =>
    Object.entries(responses as Record<string, Doc>).flatMap(([status, declared]) =>
      Object.values(resolve(openapi, declared)["content"] as Record<string, Doc>).map(({ schema, example, examples }) => ({
        where: `${String(operationId)} ${status}`,
        status: Number(status),
        schema: schema as Doc,
        headers: Object.keys((resolve(openapi, declared)["headers"] ?? {}) as Doc).map((name) => name.toLowerCase()),
        examples: example === undefined ? Object.values((examples ?? {}) as Record<string, Doc>).map(({ value }) => value) : [example],
      })),
    ),
  );
}

/** Errors of a value against a schema of contracts/openapi.yaml, which may point into its components. */
export function answerErrors(schema: Doc, value: unknown): string[] {
  const validate = ajv.compile({ ...schema, components: openapi["components"] });
  return validate(value) ? [] : (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`.trim());
}

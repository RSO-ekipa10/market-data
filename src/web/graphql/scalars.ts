import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { GraphQLError, Kind } from "graphql";
import type { ValueNode } from "graphql";

// The custom scalars of contracts/graphql/schema.graphql. A value they refuse has the code of a bad REST parameter.

const invalid = (message: string): GraphQLError => new GraphQLError(message, { extensions: { code: "validation_failed", status: 400 } });

// The check of the REST routes, so that both accept the same text.
const ajv = new Ajv();
addFormats.default(ajv);
const isDateTime = ajv.compile<string>({ type: "string", format: "date-time" });

// A leap second passes the format and gives an invalid Date, which the history refuses by its field.
function dateTime(value: unknown): Date {
  if (!isDateTime(value)) throw invalid("A DateTime is an RFC 3339 date-time, such as 2026-11-11T12:00:00Z");
  return new Date(value);
}

function long(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalid("A Long is a whole number within 9007199254740991");
  return value;
}

export const scalars = {
  DateTime: {
    // Answers arrive as the ISO text of the REST bodies.
    serialize: (value: unknown) => value,
    parseValue: dateTime,
    parseLiteral: (node: ValueNode) => dateTime(node.kind === Kind.STRING ? node.value : undefined),
  },
  Long: {
    serialize: long,
    parseValue: long,
    parseLiteral: (node: ValueNode) => long(node.kind === Kind.INT ? Number(node.value) : undefined),
  },
};

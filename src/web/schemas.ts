import { INTERVALS } from "../domain/history.js";
import { MARKET_STATUSES } from "../domain/projection.js";
import { OUTCOMES } from "../domain/units.js";

// JSON schemas of the routes. They validate input and shape output; a response schema doubles as an allow-list, since
// the serializer drops every field it does not name.
//
// No query has a `default`: it would be filled in before the route runs, and `ids` with a defaulted `limit` would look
// like a request that sent both. The use cases apply the defaults.

const text = { type: "string" } as const;
const integer = { type: "integer" } as const;
const uuid = { type: "string", format: "uuid" } as const;
const dateTime = { type: "string", format: "date-time" } as const;
const textOrNull = { type: ["string", "null"] } as const;
const integerOrNull = { type: ["integer", "null"] } as const;

const fieldError = {
  type: "object",
  properties: { field: text, message: text },
} as const;

// Extension members are allowed next to the fixed ones, hence additionalProperties. The serializer writes members in
// this order, the same order problems.ts builds them in.
export const problemSchema = {
  type: "object",
  additionalProperties: true,
  properties: {
    type: text,
    title: text,
    status: integer,
    detail: text,
    instance: text,
    code: text,
    errors: { type: "array", items: fieldError },
  },
} as const;

const problemResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

/** A response object with these members, in this order. */
const object = <P extends object>(properties: P) => ({ type: "object", properties }) as const;

const market = object({
  marketId: text,
  question: text,
  status: text,
  closeTime: text,
  openedAt: text,
  closedAt: textOrNull,
  resolvedAt: textOrNull,
  outcome: { type: ["string", "null"], enum: [...OUTCOMES, null] },
  startingPriceYesMicro: integer,
  lastPriceYesMicro: integerOrNull,
  currentPriceYesMicro: integer,
  volumeMicro: integer,
  tradeCount: integer,
  lastTradeSequence: integer,
  lastTradeAt: textOrNull,
  version: integer,
});

const bucket = object({
  start: text,
  openYesMicro: integer,
  highYesMicro: integer,
  lowYesMicro: integer,
  closeYesMicro: integer,
  volumeMicro: integer,
  trades: integer,
});

const history = object({
  marketId: text,
  interval: text,
  from: text,
  to: text,
  previousCloseYesMicro: integerOrNull,
  buckets: { type: "array", items: bucket },
  nextCursor: textOrNull,
});

const marketPage = object({ items: { type: "array", items: market }, nextCursor: textOrNull });

/** A query takes the named parameters and no others. */
const query = (properties: Record<string, object>) => ({ type: "object", additionalProperties: false, properties }) as const;

const cursor = { type: "string", minLength: 1, maxLength: 200 } as const;
const afterSequence = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER } as const;
const pageLimit = (max: number) => ({ type: "integer", minimum: 1, maximum: max }) as const;
const oneMarket = { type: "object", required: ["marketId"], properties: { marketId: uuid } } as const;

export const schemas = {
  // One CloudEvent: the consumers' readers check it, so the schema only asks for an object.
  localEvent: { body: { type: "object" }, response: { 200: object({ result: text }), ...problemResponses } },
  listMarkets: {
    // 3800 characters are room for the 100 ids one request may name.
    querystring: query({ status: { type: "string", enum: MARKET_STATUSES }, limit: pageLimit(100), cursor, ids: { type: "string", maxLength: 3800 } }),
    response: { 200: marketPage, ...problemResponses },
  },
  getMarket: {
    params: oneMarket,
    querystring: query({ afterSequence }),
    response: { 200: market, ...problemResponses },
  },
  getHistory: {
    params: oneMarket,
    querystring: query({
      interval: { type: "string", enum: INTERVALS },
      from: dateTime,
      to: dateTime,
      limit: pageLimit(500),
      cursor,
      afterSequence,
    }),
    response: { 200: history, ...problemResponses },
  },
  health: {
    response: {
      200: { type: "object", properties: { status: text } },
      ...problemResponses,
    },
  },
} as const;

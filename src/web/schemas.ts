// JSON schemas of the routes: they validate the input and shape the output. A response schema also lists what may
// leave: a field that is not named there is dropped by the serializer.
const integer = { type: "integer" } as const;

const fieldError = {
  type: "object",
  properties: { field: { type: "string" }, message: { type: "string" } },
} as const;

// A problem may carry extension members: any member may be added to the fixed ones.
export const problemSchema = {
  type: "object",
  additionalProperties: true,
  properties: {
    type: { type: "string" },
    title: { type: "string" },
    status: integer,
    detail: { type: "string" },
    instance: { type: "string" },
    code: { type: "string" },
    errors: { type: "array", items: fieldError },
  },
} as const;

const errorResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: { type: "string" } } },
      ...errorResponses,
    },
  },
} as const;

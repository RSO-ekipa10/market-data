// JSON schemas of the routes. They validate input and shape output; a response schema doubles as an allow-list, since
// the serializer drops every field it does not name.

const text = { type: "string" } as const;

const fieldError = {
  type: "object",
  properties: { message: text, field: text },
} as const;

// Extension members are allowed next to the fixed ones, hence additionalProperties.
export const problemSchema = {
  type: "object",
  additionalProperties: true,
  properties: {
    status: { type: "integer" },
    code: text,
    title: text,
    detail: text,
    type: text,
    instance: text,
    errors: { type: "array", items: fieldError },
  },
} as const;

const problemResponses = { "4xx": problemSchema, "5xx": problemSchema } as const;

export const schemas = {
  health: {
    response: {
      200: { type: "object", properties: { status: text } },
      ...problemResponses,
    },
  },
} as const;

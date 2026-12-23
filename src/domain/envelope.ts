// What all consumed CloudEvents have in common. A message comes from outside, so nothing in it is assumed and reading it
// never throws.

const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TYPE_MAX_LENGTH = 200;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface Envelope {
  /** The CloudEvent id, in lower case: a repeated delivery has the same one. */
  eventId: string;
  eventType: string;
  /** From the "tenantid" extension attribute, in lower case. */
  tenantId: string;
  /** From "correlationid"; null when the event has none. */
  correlationId: string | null;
}

export interface OpenedEnvelope {
  envelope: Envelope;
  /** The data object; empty when the message has none. */
  data: Record<string, unknown>;
  hasData: boolean;
  /** data.tenantId is present and names another tenant than the envelope does, so the data cannot be trusted. */
  tenantConflict: boolean;
}

export interface BrokenEnvelope {
  reason: string;
  eventId: string | null;
}

export function openEnvelope(body: unknown): OpenedEnvelope | BrokenEnvelope {
  if (!isRecord(body)) return { reason: "The message is not a JSON object", eventId: null };
  const { id, specversion, type, tenantid, correlationid, data } = body;
  const eventId = isUuid(id) ? id.toLowerCase() : null;
  const broken = (reason: string): BrokenEnvelope => ({ reason, eventId });

  if (specversion !== "1.0") return broken("The message is not a CloudEvent 1.0");
  if (eventId === null) return broken("The event id is missing or not a UUID");
  if (!isUuid(tenantid)) return broken("The tenantid attribute is missing or not a UUID");
  if (typeof type !== "string" || type === "" || type.length > TYPE_MAX_LENGTH) {
    return broken(`The type attribute must be text of 1 to ${TYPE_MAX_LENGTH} characters`);
  }

  const tenantId = tenantid.toLowerCase();
  const fields = isRecord(data) ? data : {};
  const claimed = fields["tenantId"];
  return {
    envelope: { eventId, eventType: type, tenantId, correlationId: typeof correlationid === "string" && correlationid !== "" ? correlationid : null },
    data: fields,
    hasData: isRecord(data),
    tenantConflict: claimed !== undefined && !(typeof claimed === "string" && claimed.toLowerCase() === tenantId),
  };
}

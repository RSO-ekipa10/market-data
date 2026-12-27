import { pino, stdSerializers } from "pino";
import type { DestinationStream, Logger } from "pino";
import { traceMixin } from "./adapters/tracing/log.js";

// Credentials can show up at several depths of a logged request; all of them are masked (ADR-026).
const SECRET_PATHS = ["authorization", "*.authorization", "headers.authorization", "req.headers.authorization", "req.headers.cookie"];

/**
 * For a request it cannot parse, Node hangs the received bytes on the error as `rawPacket`, a token among them, and
 * Fastify logs that error at trace level. Masking by path cannot reach into bytes, so the member is dropped.
 */
function withoutRawPacket(error: unknown): unknown {
  const serialized: unknown = stdSerializers.err(error as Error);
  // What is logged as `err` may be anything, null included.
  if (typeof serialized === "object" && serialized !== null && "rawPacket" in serialized) delete serialized.rawPacket;
  return serialized;
}

/** JSON logger with an ISO timestamp and the service name on every line, and in one written inside a trace trace_id and span_id. */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      timestamp: pino.stdTimeFunctions.isoTime,
      mixin: traceMixin,
      serializers: { err: withoutRawPacket },
      redact: { paths: SECRET_PATHS, censor: "[redacted]" },
      base: { service: "market-data" },
    },
    destination,
  );
}

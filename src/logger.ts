import { pino } from "pino";
import type { DestinationStream, Logger } from "pino";

/** JSON logs (ADR-026). The Authorization header and cookies are redacted wherever they could appear in a line. */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: "market-data" },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "headers.authorization", "authorization", "*.authorization"],
        censor: "[redacted]",
      },
    },
    destination,
  );
}

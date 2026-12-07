import { pino, type DestinationStream, type Logger } from "pino";

// Credentials can show up at several depths of a logged request; all of them are masked (ADR-026).
const SECRET_PATHS = ["authorization", "*.authorization", "headers.authorization", "req.headers.authorization", "req.headers.cookie"];

/** JSON logger with an ISO timestamp and the service name on every line. */
export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: { paths: SECRET_PATHS, censor: "[redacted]" },
      base: { service: "market-data" },
    },
    destination,
  );
}

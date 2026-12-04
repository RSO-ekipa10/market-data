import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";

/** The application with a log sink and health checks a test can switch. */
export async function createHarness() {
  const logLines: string[] = [];
  let draining = false;
  let pingFailure: Error | null = null;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      logLines.push(chunk.toString("utf8"));
      callback();
    },
  });
  const app = buildApp({
    logger: createLogger("info", sink),
    health: {
      ping: () => (pingFailure === null ? Promise.resolve() : Promise.reject(pingFailure)),
      isDraining: () => draining,
    },
  });
  await app.ready();

  /** From now on the ping rejects with this error; null makes it work again. */
  const failPing = (error: Error | null): void => {
    pingFailure = error;
  };
  /** Pretends the process got SIGTERM and is in the drain delay (or is running again). */
  const setDraining = (value: boolean): void => {
    draining = value;
  };
  const close = async (): Promise<void> => {
    await app.close();
  };

  return { app, logLines, failPing, setDraining, close };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export interface CallOptions {
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Answer {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Record<string, any> | null;
}

/** One request through the application, as a client would send it. */
export async function call(h: Harness, method: "GET" | "POST", url: string, options: CallOptions = {}): Promise<Answer> {
  const response = await h.app.inject({
    method,
    url,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.body === undefined ? {} : { payload: options.body as object }),
  });
  return { status: response.statusCode, headers: response.headers, body: response.body ? (JSON.parse(response.body) as Record<string, any>) : null };
}

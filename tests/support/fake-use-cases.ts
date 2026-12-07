import type { OutgoingHttpHeaders } from "node:http";
import { Writable } from "node:stream";
import { createLogger } from "../../src/logger.js";
import { buildApp } from "../../src/web/app.js";

/** The application wired to an in-memory log and to health checks that a test can flip. */
export async function createHarness() {
  const logLines: string[] = [];
  const logSink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString("utf8"));
      done();
    },
  });

  const state: { draining: boolean; pingError: Error | null } = { draining: false, pingError: null };
  const app = buildApp({
    logger: createLogger("info", logSink),
    health: {
      ping: () => (state.pingError ? Promise.reject(state.pingError) : Promise.resolve()),
      isDraining: () => state.draining,
    },
  });
  await app.ready();

  return {
    app,
    logLines,
    /** Makes the ping reject with this error from now on; null repairs it. */
    failPing: (error: Error | null): void => {
      state.pingError = error;
    },
    /** Acts as if SIGTERM arrived and the drain delay is running (false: back to normal). */
    setDraining: (value: boolean): void => {
      state.draining = value;
    },
    close: (): Promise<void> => app.close(),
  };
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

/** Sends one request through the application, the way a client would. */
export async function call(h: Harness, method: "GET" | "POST", url: string, { body, headers }: CallOptions = {}): Promise<Answer> {
  const response = await h.app.inject({
    method,
    url,
    ...(headers && { headers }),
    ...(body !== undefined && { payload: body as object }),
  });
  const text = response.body;
  return {
    status: response.statusCode,
    headers: response.headers,
    body: text ? (JSON.parse(text) as Record<string, any>) : null,
  };
}

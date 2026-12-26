import type pg from "pg";
import { connectionSilent } from "./unavailable.js";

/**
 * Runs `work` on a checked-out connection. While it is out the pool's own error listener does not cover it, and an
 * unhandled "error" event ends the process; here the first one is remembered instead. A connection that failed, whose
 * server went silent, or that `discard` was called for, is destroyed on release, so the pool never hands it out again.
 */
export async function withClient<T>(
  pool: Pick<pg.Pool, "connect">,
  work: (client: pg.PoolClient, discard: (reason: Error) => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const remember = (error: Error): void => {
    broken ??= error;
  };
  client.on("error", remember);
  try {
    return await work(client, remember);
  } catch (error) {
    if (connectionSilent(error)) remember(error);
    throw error;
  } finally {
    // Removed before the release, because the pool listens again from then on.
    client.removeListener("error", remember);
    client.release(broken);
  }
}

/**
 * Runs `work` while the connection holds a session lock, and lets go of it afterwards. A silent server is not asked to:
 * the statement would only wait as long again, and closing the connection drops the lock as well. A connection that
 * cannot let go is handed to `discard`.
 */
export async function whileLocked<T>(work: () => Promise<T>, unlock: () => Promise<unknown>, discard: (reason: Error) => void): Promise<T> {
  let silent = false;
  try {
    return await work();
  } catch (error) {
    silent = connectionSilent(error);
    throw error;
  } finally {
    if (!silent) await unlock().catch(discard);
  }
}

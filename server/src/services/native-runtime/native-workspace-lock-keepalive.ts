import { setTimeout } from "node:timers/promises";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

export async function withWorkspaceLockKeepalive<T>(
  lock: Pick<Db, "execute">,
  idleTimeoutMs: number,
  work: () => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return work();
  const stop = new AbortController();
  const interval = Math.max(1, Math.min(30_000, Math.floor(idleTimeoutMs / 3)));
  const keeper = (async () => {
    while (!stop.signal.aborted) {
      await setTimeout(interval, undefined, { signal: stop.signal, ref: false });
      await lock.execute(sql`select 1`);
    }
  })().catch(() => undefined);
  try {
    return await work();
  } finally {
    stop.abort();
    await keeper;
  }
}

/** Keeps a long-held lock transaction alive under the database's own idle-in-transaction timeout. */
export async function withIdleTransactionKeepalive<T>(lock: Pick<Db, "execute">, work: () => Promise<T>): Promise<T> {
  const [setting] = await lock.execute(
    sql`select setting::bigint as idle_timeout_ms from pg_settings where name = 'idle_in_transaction_session_timeout'`,
  );
  return withWorkspaceLockKeepalive(lock, Number(setting?.idle_timeout_ms), work);
}

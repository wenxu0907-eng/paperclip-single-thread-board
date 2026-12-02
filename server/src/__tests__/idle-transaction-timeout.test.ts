import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, ensurePostgresIdleTransactionTimeout } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { withIdleTransactionKeepalive } from "../services/native-runtime/native-workspace-lock-keepalive.js";

const support = await getEmbeddedPostgresTestSupport();

// COM-555: a leaked transaction held issue locks for hours. The embedded
// database now rolls back idle transactions, and deliberate long lock
// transactions keep themselves alive under the same setting.
(support.supported ? describe : describe.skip)("idle-in-transaction timeout", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-idle-tx-timeout-");
    const databaseName = new URL(tempDb.connectionString).pathname.slice(1);
    await ensurePostgresIdleTransactionTimeout(tempDb.connectionString, databaseName, "1s");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("applies the timeout to new connections", async () => {
    const [row] = await db.execute(sql`select current_setting('idle_in_transaction_session_timeout') as value`);
    expect(row.value).toBe("1s");
  });

  it("rolls back a transaction left idle past the timeout", async () => {
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      await sleep(2_500);
      await tx.execute(sql`select 1`);
    })).rejects.toThrow();
  }, 15_000);

  it("keeps a deliberate lock transaction alive with the keepalive", async () => {
    const result = await db.transaction(async (tx) => withIdleTransactionKeepalive(tx, async () => {
      await sleep(2_500);
      return "held";
    }));
    expect(result).toBe("held");
  }, 15_000);
});

import { boolean, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/** Ordered failover list for opted-in claude_local agents (COM-545). */
export const aiConnectionFailoverMembers = pgTable("ai_connection_failover_members", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
  // claude_local | codex_local | gemini_local (COM-546). Cross-harness members use that CLI's local login.
  harness: text("harness").notNull().default("claude_local"),
  // Both null = the agent's own default setup (e.g. the local Claude Code login).
  // No FKs: connection tables are rebuilt by connection migrations; the service
  // drops members whose connection or grant no longer exists.
  connectionId: uuid("connection_id"),
  grantId: uuid("grant_id"),
  provider: text("provider"),
  method: text("method"),
  bindingMode: text("binding_mode"),
  label: text("label").notNull(),
  model: text("model"),
  enabled: boolean("enabled").notNull().default(true),
  exhaustedUntil: timestamp("exhausted_until", { withTimezone: true }),
  needsAttention: boolean("needs_attention").notNull().default(false),
  lastErrorCode: text("last_error_code"),
  lastError: text("last_error"),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index("ai_connection_failover_members_company_position_idx").on(table.companyId, table.position),
]);

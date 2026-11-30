import { boolean, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { companySecrets } from "./company_secrets.js";

export const companyModelSubscriptions = pgTable(
  "company_model_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    provider: text("provider").notNull(),
    runtime: text("runtime").notNull().default("claude_local"),
    baseUrl: text("base_url"),
    credentialSecretId: uuid("credential_secret_id").references(() => companySecrets.id, { onDelete: "set null" }),
    model: text("model"),
    priority: integer("priority").notNull().default(0),
    enabled: boolean("enabled").notNull().default(true),
    exhaustedUntil: timestamp("exhausted_until", { withTimezone: true }),
    needsAttention: boolean("needs_attention").notNull().default(false),
    lastQuotaError: text("last_quota_error"),
    lastErrorCode: text("last_error_code"),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyPriorityIdx: index("company_model_subscriptions_company_priority_idx").on(
      table.companyId,
      table.priority,
    ),
  }),
);

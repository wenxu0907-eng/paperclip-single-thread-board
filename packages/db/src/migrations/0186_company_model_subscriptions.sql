CREATE TABLE "company_model_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"runtime" text DEFAULT 'claude_local' NOT NULL,
	"base_url" text,
	"credential_secret_id" uuid,
	"model" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"exhausted_until" timestamp with time zone,
	"needs_attention" boolean DEFAULT false NOT NULL,
	"last_quota_error" text,
	"last_error_code" text,
	"last_used_at" timestamp with time zone,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "company_model_subscriptions" ADD CONSTRAINT "company_model_subscriptions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_model_subscriptions" ADD CONSTRAINT "company_model_subscriptions_credential_secret_id_company_secrets_id_fk" FOREIGN KEY ("credential_secret_id") REFERENCES "public"."company_secrets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_model_subscriptions_company_priority_idx" ON "company_model_subscriptions" USING btree ("company_id","priority");--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "subscription_id" uuid;

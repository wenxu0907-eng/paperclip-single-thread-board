CREATE TABLE "ai_connection_failover_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"connection_id" uuid,
	"grant_id" uuid,
	"provider" text,
	"method" text,
	"binding_mode" text,
	"label" text NOT NULL,
	"model" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"exhausted_until" timestamp with time zone,
	"needs_attention" boolean DEFAULT false NOT NULL,
	"last_error_code" text,
	"last_error" text,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_connection_failover_members" ADD CONSTRAINT "ai_connection_failover_members_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_connection_failover_members" ADD CONSTRAINT "ai_connection_failover_members_connection_id_tool_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."tool_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_connection_failover_members" ADD CONSTRAINT "ai_connection_failover_members_grant_id_connection_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."connection_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_connection_failover_members_company_position_idx" ON "ai_connection_failover_members" USING btree ("company_id","position");--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "ai_failover_member_id" uuid;

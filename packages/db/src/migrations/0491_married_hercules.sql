ALTER TABLE "ai_connection_failover_members" ADD COLUMN "harness" text DEFAULT 'claude_local' NOT NULL;--> statement-breakpoint
ALTER TABLE "heartbeat_runs" ADD COLUMN "effective_adapter_type" text;
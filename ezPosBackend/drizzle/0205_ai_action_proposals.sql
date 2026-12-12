CREATE TABLE "ai_action_proposals" (
  "id" uuid PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "actor_user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "payload" jsonb NOT NULL,
  "snapshot" jsonb NOT NULL,
  "digest" varchar(64) NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "confirmed_at" timestamptz
);
--> statement-breakpoint
CREATE INDEX "ai_action_proposals_owner_idx" ON "ai_action_proposals" ("business_id", "actor_user_id", "confirmed_at" DESC);
--> statement-breakpoint
CREATE INDEX "ai_action_proposals_expiry_idx" ON "ai_action_proposals" ("expires_at") WHERE "confirmed_at" IS NULL;

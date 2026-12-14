CREATE TABLE "ai_briefing_preferences" (
  "business_id" integer NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "actor_user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "settings" jsonb NOT NULL,
  "last_checked_on" date,
  PRIMARY KEY ("business_id", "actor_user_id")
);

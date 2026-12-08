ALTER TABLE "notifications"
  ADD COLUMN "recipient_user_id" integer REFERENCES "users" ("id") ON DELETE CASCADE;

ALTER TABLE "steadfast_cod_refund_follow_ups"
  ADD COLUMN "reminder_notification_id" integer REFERENCES "notifications" ("id") ON DELETE SET NULL;

CREATE UNIQUE INDEX "steadfast_cod_follow_up_reminder_uq"
  ON "steadfast_cod_refund_follow_ups" ("reminder_notification_id");

CREATE INDEX "steadfast_cod_follow_up_reminder_due_idx"
  ON "steadfast_cod_refund_follow_ups" ("next_follow_up_date", "line_id")
  WHERE "reminder_notification_id" IS NULL AND "assignee_user_id" IS NOT NULL AND "next_follow_up_date" IS NOT NULL;

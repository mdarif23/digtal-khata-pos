ALTER TABLE "steadfast_cod_refund_follow_ups"
  ADD COLUMN "completed_at" timestamptz,
  ADD CONSTRAINT "steadfast_cod_follow_up_completed_schedule_check"
    CHECK ("completed_at" IS NULL OR ("next_follow_up_date" IS NULL AND "reminder_notification_id" IS NULL));

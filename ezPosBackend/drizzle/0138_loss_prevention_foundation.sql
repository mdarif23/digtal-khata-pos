ALTER TABLE "sale_payments"
  ADD COLUMN "idempotency_key" varchar(120),
  ADD COLUMN "request_hash" varchar(64),
  ADD COLUMN "response_snapshot" jsonb,
  ADD CONSTRAINT "sale_payments_business_request_uq" UNIQUE ("business_id", "idempotency_key"),
  ADD CONSTRAINT "sale_payments_request_complete"
    CHECK (num_nonnulls("idempotency_key", "request_hash", "response_snapshot") IN (0, 3));
--> statement-breakpoint
ALTER TABLE "purchase_payments"
  ADD COLUMN "idempotency_key" varchar(120),
  ADD COLUMN "request_hash" varchar(64),
  ADD COLUMN "response_snapshot" jsonb,
  ADD CONSTRAINT "purchase_payments_business_request_uq" UNIQUE ("business_id", "idempotency_key"),
  ADD CONSTRAINT "purchase_payments_request_complete"
    CHECK (num_nonnulls("idempotency_key", "request_hash", "response_snapshot") IN (0, 3));
--> statement-breakpoint
ALTER TABLE "audit_log"
  ADD COLUMN "actor_membership_id" integer,
  ADD COLUMN "event_source" varchar(20),
  ADD COLUMN "approval_id" integer,
  ADD CONSTRAINT "audit_log_id_business_uq" UNIQUE ("id", "business_id");
--> statement-breakpoint
ALTER TABLE "manager_approvals"
  ADD COLUMN "approver_membership_id" integer,
  ADD COLUMN "location_id" integer,
  ADD COLUMN "issued_request_id" varchar(64),
  ADD COLUMN "consumed_by_user_id" integer REFERENCES "users" ("id") ON DELETE SET NULL,
  ADD COLUMN "consumed_by_membership_id" integer,
  ADD COLUMN "consumed_request_id" varchar(64);
--> statement-breakpoint
CREATE TABLE "loss_prevention_outbox" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id") ON DELETE CASCADE,
  "audit_event_id" integer NOT NULL,
  "status" varchar(12) DEFAULT 'pending' NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamptz DEFAULT now() NOT NULL,
  "lease_token" uuid,
  "lease_until" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "loss_prevention_outbox_event_uq" UNIQUE ("business_id", "audit_event_id"),
  -- Tenant deletion clears audit_log.business_id and removes the tenant's
  -- queue rows in the same transaction. Check the reference after both.
  CONSTRAINT "loss_prevention_outbox_audit_fk" FOREIGN KEY ("audit_event_id", "business_id")
    REFERENCES "audit_log" ("id", "business_id") ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT "loss_prevention_outbox_status_check"
    CHECK ("status" IN ('pending', 'processing', 'completed', 'failed')),
  CONSTRAINT "loss_prevention_outbox_attempt_count_check" CHECK ("attempt_count" >= 0),
  CONSTRAINT "loss_prevention_outbox_lease_check" CHECK (
    ("status" = 'processing' AND num_nonnulls("lease_token", "lease_until") = 2)
    OR ("status" <> 'processing' AND num_nonnulls("lease_token", "lease_until") = 0)
  )
);
--> statement-breakpoint
CREATE INDEX "loss_prevention_outbox_due_idx"
  ON "loss_prevention_outbox" ("business_id", "next_attempt_at", "id") WHERE "status" = 'pending';
--> statement-breakpoint
CREATE INDEX "loss_prevention_outbox_lease_idx"
  ON "loss_prevention_outbox" ("business_id", "lease_until", "id") WHERE "status" = 'processing';

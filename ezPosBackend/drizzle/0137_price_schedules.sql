CREATE TABLE "price_schedules" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses" ("id") ON DELETE CASCADE,
  "location_id" integer,
  "channel" varchar(20),
  "price_list_id" integer,
  "list_revision" integer,
  "generated_list_id" integer,
  "status" varchar(12) NOT NULL DEFAULT 'pending',
  "starts_at" timestamptz NOT NULL,
  "ends_at" timestamptz,
  "timezone" varchar(64) NOT NULL,
  "reason" text NOT NULL,
  "decision_reason" text,
  "result" jsonb,
  "targets" jsonb NOT NULL,
  "requested_by" integer REFERENCES "users" ("id") ON DELETE SET NULL,
  "decided_by" integer REFERENCES "users" ("id") ON DELETE SET NULL,
  "decided_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "price_schedules_location_fk" FOREIGN KEY ("location_id","business_id") REFERENCES "locations" ("id","business_id"),
  CONSTRAINT "price_schedules_source_list_fk" FOREIGN KEY ("price_list_id","business_id") REFERENCES "price_lists" ("id","business_id"),
  CONSTRAINT "price_schedules_generated_list_fk" FOREIGN KEY ("generated_list_id","business_id") REFERENCES "price_lists" ("id","business_id"),
  CONSTRAINT "price_schedules_status_check" CHECK ("status" IN ('pending','approved','active','applied','ended','failed','rejected','cancelled')),
  CONSTRAINT "price_schedules_channel_check" CHECK ("channel" IN ('pos','custom_storefront','woocommerce')),
  CONSTRAINT "price_schedules_dates_check" CHECK ("ends_at" > "starts_at"),
  CONSTRAINT "price_schedules_scoped_end_check" CHECK ("ends_at" IS NOT NULL OR num_nonnulls("location_id","channel","price_list_id") = 0),
  CONSTRAINT "price_schedules_targets_check" CHECK (jsonb_array_length("targets") BETWEEN 1 AND 100)
);
--> statement-breakpoint
CREATE INDEX "price_schedules_business_status_idx" ON "price_schedules" ("business_id","status","starts_at");
--> statement-breakpoint
CREATE INDEX "price_schedules_due_start_idx" ON "price_schedules" ("starts_at") WHERE "status" = 'approved';
--> statement-breakpoint
CREATE INDEX "price_schedules_due_end_idx" ON "price_schedules" ("ends_at") WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX "price_schedules_generated_list_idx" ON "price_schedules" ("generated_list_id") WHERE "generated_list_id" IS NOT NULL;

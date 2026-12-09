CREATE TABLE "steadfast_courier_configs" (
  "business_id" integer PRIMARY KEY REFERENCES "businesses" ("id"),
  "credentials_encrypted" jsonb NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "sale_shipments"
  ADD COLUMN "courier_provider" varchar(24),
  ADD COLUMN "courier_booking_state" varchar(16),
  ADD COLUMN "courier_invoice" varchar(64),
  ADD COLUMN "courier_consignment_id" varchar(40),
  ADD COLUMN "courier_status" varchar(64),
  ADD COLUMN "courier_checked_at" timestamptz,
  ADD COLUMN "courier_booking_at" timestamptz,
  ADD COLUMN "courier_cod_amount" numeric(10, 2),
  ADD CONSTRAINT "sale_shipments_courier_booking_check" CHECK (
    ("courier_provider" IS NULL AND "courier_booking_state" IS NULL AND "courier_invoice" IS NULL)
    OR ("courier_provider" IS NOT NULL AND "courier_provider" = 'steadfast' AND "courier_invoice" IS NOT NULL
      AND "courier_booking_state" IS NOT NULL AND "courier_booking_state" IN ('booking', 'review', 'booked', 'rejected'))
  );
--> statement-breakpoint
CREATE UNIQUE INDEX "sale_shipments_courier_invoice_uq" ON "sale_shipments" ("courier_provider", "courier_invoice")
  WHERE "courier_invoice" IS NOT NULL;

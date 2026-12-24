CREATE TABLE "supplier_quotation_requests" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "title" varchar(120) NOT NULL,
  "notes" text,
  "currency" varchar(3) NOT NULL,
  "items" jsonb NOT NULL,
  "created_by" integer NOT NULL REFERENCES "users" ("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_quotation_requests_scope_uq" UNIQUE ("id", "business_id", "location_id"),
  CONSTRAINT "supplier_quotation_requests_location_fk"
    FOREIGN KEY ("location_id", "business_id") REFERENCES "locations" ("id", "business_id")
);
--> statement-breakpoint
CREATE INDEX "supplier_quotation_requests_location_idx" ON "supplier_quotation_requests" ("business_id", "location_id", "id");
--> statement-breakpoint
CREATE TABLE "supplier_quotations" (
  "id" serial PRIMARY KEY,
  "request_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "supplier_id" integer NOT NULL,
  "supplier_name" varchar(100) NOT NULL,
  "status" varchar(20) NOT NULL DEFAULT 'draft',
  "version" integer NOT NULL DEFAULT 0,
  "draft_prepared_at" timestamptz,
  "purchase_id" integer,
  CONSTRAINT "supplier_quotations_request_supplier_uq" UNIQUE ("request_id", "supplier_id"),
  CONSTRAINT "supplier_quotations_scope_uq" UNIQUE ("id", "business_id", "location_id"),
  CONSTRAINT "supplier_quotations_purchase_uq" UNIQUE ("purchase_id"),
  CONSTRAINT "supplier_quotations_request_fk"
    FOREIGN KEY ("request_id", "business_id", "location_id") REFERENCES "supplier_quotation_requests" ("id", "business_id", "location_id"),
  CONSTRAINT "supplier_quotations_supplier_fk"
    FOREIGN KEY ("supplier_id", "business_id") REFERENCES "suppliers" ("id", "business_id"),
  CONSTRAINT "supplier_quotations_purchase_fk"
    FOREIGN KEY ("purchase_id", "business_id") REFERENCES "purchases" ("id", "business_id"),
  CONSTRAINT "supplier_quotations_status_check" CHECK (
    (("status" IN ('draft','requested') AND "version" = 0) OR
     ("status" IN ('received','under_review','accepted','rejected','converted') AND "version" > 0))
    AND ("status" = 'converted') = ("purchase_id" IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE TABLE "supplier_quotation_revisions" (
  "quotation_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "version" integer NOT NULL,
  "terms" jsonb NOT NULL,
  "created_by" integer NOT NULL REFERENCES "users" ("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_quotation_revisions_pk" PRIMARY KEY ("quotation_id", "version"),
  CONSTRAINT "supplier_quotation_revisions_quote_fk"
    FOREIGN KEY ("quotation_id", "business_id", "location_id") REFERENCES "supplier_quotations" ("id", "business_id", "location_id"),
  CONSTRAINT "supplier_quotation_revisions_version_check" CHECK ("version" > 0)
);
--> statement-breakpoint
CREATE TABLE "supplier_quotation_communications" (
  "id" serial PRIMARY KEY,
  "quotation_id" integer NOT NULL,
  "business_id" integer NOT NULL,
  "location_id" integer NOT NULL,
  "channel" varchar(10) NOT NULL,
  "status" varchar(15) NOT NULL,
  "recipient" text NOT NULL,
  "message" text NOT NULL,
  "provider_message_id" text,
  "created_by" integer NOT NULL REFERENCES "users" ("id"),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "supplier_quotation_communications_quote_fk"
    FOREIGN KEY ("quotation_id", "business_id", "location_id") REFERENCES "supplier_quotations" ("id", "business_id", "location_id"),
  CONSTRAINT "supplier_quotation_communications_status_check" CHECK (
    ("channel" = 'email' AND "status" IN ('sending','sent','failed')) OR
    ("channel" = 'whatsapp' AND "status" IN ('prepared','confirmed'))
  )
);
--> statement-breakpoint
CREATE INDEX "supplier_quotation_communications_quote_idx" ON "supplier_quotation_communications" ("quotation_id", "id");

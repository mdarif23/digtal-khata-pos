CREATE TYPE "inventory_health_action_type" AS ENUM ('clearance', 'reduce_purchasing', 'supplier_return');
--> statement-breakpoint
CREATE TYPE "inventory_health_action_status" AS ENUM ('open', 'under_review', 'in_progress', 'completed', 'dismissed', 'snoozed');
--> statement-breakpoint
CREATE TABLE "inventory_health_actions" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
  "location_id" integer NOT NULL,
  "variant_id" integer NOT NULL,
  "type" "inventory_health_action_type" NOT NULL,
  "source_id" integer DEFAULT 0 NOT NULL,
  "evidence" jsonb NOT NULL,
  "status" "inventory_health_action_status" DEFAULT 'open' NOT NULL,
  "revision" integer DEFAULT 0 NOT NULL,
  "assignee_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "snoozed_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "inventory_health_action_key_uq" UNIQUE ("business_id", "location_id", "variant_id", "type", "source_id"),
  CONSTRAINT "inventory_health_action_id_business_uq" UNIQUE ("id", "business_id"),
  CONSTRAINT "inventory_health_action_location_fk" FOREIGN KEY ("location_id", "business_id") REFERENCES "locations"("id", "business_id"),
  CONSTRAINT "inventory_health_action_variant_fk" FOREIGN KEY ("variant_id", "business_id") REFERENCES "product_variants"("id", "business_id"),
  CONSTRAINT "inventory_health_action_source_check" CHECK (("type" = 'supplier_return' AND "source_id" > 0) OR ("type" <> 'supplier_return' AND "source_id" = 0)),
  CONSTRAINT "inventory_health_action_snooze_check" CHECK (("status" = 'snoozed') = ("snoozed_until" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "inventory_health_action_events" (
  "id" serial PRIMARY KEY,
  "business_id" integer NOT NULL,
  "action_id" integer NOT NULL,
  "actor_user_id" integer REFERENCES "users"("id") ON DELETE SET NULL,
  "from_status" "inventory_health_action_status" NOT NULL,
  "to_status" "inventory_health_action_status" NOT NULL,
  "note" text,
  "from_assignee_name" text,
  "to_assignee_name" text,
  "snoozed_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "inventory_health_action_event_parent_fk" FOREIGN KEY ("action_id", "business_id")
    REFERENCES "inventory_health_actions"("id", "business_id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "inventory_health_action_event_history_idx" ON "inventory_health_action_events" ("action_id", "id");

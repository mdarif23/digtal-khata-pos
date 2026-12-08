-- 0101: Purchase Order Communication — Phase P1 (document foundation).
--
-- Three INDEPENDENT status concepts, deliberately not merged into the
-- purchase lifecycle (owner decision):
--   1. Purchase lifecycle status — purchases.status, UNTOUCHED
--      (ordered | partially_received | received). Sending, downloading or
--      printing a document never mutates it.
--   2. Communication status — purchase_communications.status, one row per
--      communication action, EVIDENCE-BASED only: prepared / opened /
--      sent / failed / confirmed / completed. 'delivered'/'read' are
--      deliberately ABSENT — they may only enter with a provider-verified
--      webhook (future WhatsApp Business integration), never for
--      Click-to-Chat or user claims.
--   3. Supplier response — purchases.supplier_response_status holds the
--      CURRENT response for list filtering; purchase_supplier_responses is
--      the append-only history (accepted | rejected | changes_requested |
--      partially_accepted; 'awaiting_response' is the default absence and
--      never a history row). Supplier acceptance never touches receiving
--      or stock.
--
-- purchase_revision (default 1) is forward-compatibility for the deferred
-- revision-management phase: purchase editing does not exist yet, so every
-- purchase stays at revision 1; communications pin the revision they were
-- made against.
--
-- purchases.expected_delivery_date feeds the PO document and the
-- communication panel (nullable — not every PO carries one).
-- suppliers.whatsapp_number: Click-to-Chat prefers a dedicated WhatsApp
-- number and falls back to phone.
--
-- Cross-domain id columns (supplier_id, created_by_user_id) are plain
-- integers validated in the service (product_demands precedent) so this
-- module's lifecycle never couples to another module's delete semantics.
-- The (purchase_id, business_id) composite FK mirrors purchase_items: a
-- communication row can only point at a purchase inside its own business.
--
-- Rollback:
--   DROP TABLE IF EXISTS "purchase_supplier_responses";
--   DROP TABLE IF EXISTS "purchase_communications";
--   DROP INDEX IF EXISTS "purchases_business_response_status_idx";
--   ALTER TABLE "suppliers" DROP COLUMN IF EXISTS "whatsapp_number";
--   ALTER TABLE "purchases"
--     DROP COLUMN IF EXISTS "supplier_response_at",
--     DROP COLUMN IF EXISTS "supplier_response_status",
--     DROP COLUMN IF EXISTS "purchase_revision",
--     DROP COLUMN IF EXISTS "expected_delivery_date";

ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "expected_delivery_date" date;
--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "purchase_revision" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "supplier_response_status" varchar(30) DEFAULT 'awaiting_response' NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_supplier_response_status_check"
  CHECK ("supplier_response_status" IN ('awaiting_response', 'accepted', 'rejected', 'changes_requested', 'partially_accepted'));
--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN IF NOT EXISTS "supplier_response_at" timestamp;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchases_business_response_status_idx" ON "purchases" ("business_id","supplier_response_status");
--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "whatsapp_number" varchar(20);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchase_communications" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"purchase_id" integer NOT NULL,
	"supplier_id" integer,
	"channel" varchar(20) NOT NULL,
	"status" varchar(20) NOT NULL,
	"recipient" varchar(255),
	"subject" varchar(255),
	"message_snapshot" text,
	"provider_message_id" varchar(255),
	"error_message" text,
	"purchase_revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"sent_at" timestamp,
	CONSTRAINT "purchase_communications_channel_check" CHECK ("channel" IN ('whatsapp', 'email', 'pdf_download', 'print')),
	CONSTRAINT "purchase_communications_status_check" CHECK ("status" IN ('prepared', 'opened', 'sent', 'failed', 'confirmed', 'completed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_communications_purchase_created_idx" ON "purchase_communications" ("purchase_id","created_at");
--> statement-breakpoint
ALTER TABLE "purchase_communications" ADD CONSTRAINT "purchase_communications_purchase_business_fkey" FOREIGN KEY ("purchase_id", "business_id") REFERENCES "purchases"("id","business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "purchase_supplier_responses" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"purchase_id" integer NOT NULL,
	"response_status" varchar(30) NOT NULL,
	"notes" text,
	"responded_at" timestamp,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_supplier_responses_status_check" CHECK ("response_status" IN ('accepted', 'rejected', 'changes_requested', 'partially_accepted'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "purchase_supplier_responses_purchase_created_idx" ON "purchase_supplier_responses" ("purchase_id","created_at");
--> statement-breakpoint
ALTER TABLE "purchase_supplier_responses" ADD CONSTRAINT "purchase_supplier_responses_purchase_business_fkey" FOREIGN KEY ("purchase_id", "business_id") REFERENCES "purchases"("id","business_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- 0099: Product Demand Tracker — Phase 1 (quick demand recording core).
--
-- Customers ask for products the shop does not have; this migration stores
-- those requests and aggregates repeats into ONE canonical demand per
-- business. Aggregation core = UNIQUE (business_id, normalized_key): only
-- exact normalized names auto-group; fuzzy matches stay suggestions that
-- authorized staff merge explicitly. Demand LEVEL is never stored — it is
-- computed from product_demand_settings thresholds at read time (defaults
-- 2/3/5, configurable per business; the CHECK enforces 1 ≤ potential <
-- high < very_high). Workflow status lives on the demand row and every
-- change appends product_demand_status_history (actor, reason, related
-- purchase/product).
--
-- Requests are immutable history: rows are never deleted; merges only
-- repoint demand_id. customer_id is nullable — walk-in/anonymous requesters
-- must not be forced through customer creation (customers require name +
-- phone). client_token is the duplicate-submission guard: replays of the
-- same submission return the original request because NULLs never collide
-- in a unique index.
--
-- Cross-domain id columns (category_id, brand_id, product_id, variant_id,
-- linked_purchase_id, location_id, customer_id) follow the
-- product_warranty_configs precedent: plain integers validated in the
-- service, so demand lifecycle never couples to another module's delete
-- semantics. linked_purchase_id doubles as the duplicate-PO claim guard
-- (set in the SAME transaction as purchase creation).
--
-- Also seeds the 7 `demand.*` permission keys (same dual path as 0064:
-- catalog insert here + rbac/permissions.ts; ensureRbacSeed() covers fresh
-- DBs) and backfills role_permissions by analogy: sales.view holders get
-- view + request-create; purchases.create holders get manage/purchase/
-- notify/settings; reports.financial.view holders get analytics.
--
-- Rollback:
--   DROP TABLE IF EXISTS "product_demand_status_history";
--   DROP TABLE IF EXISTS "product_demand_requests";
--   DROP TABLE IF EXISTS "product_demands";
--   DROP TABLE IF EXISTS "product_demand_settings";
--   DELETE FROM "role_permissions" WHERE "permission_id" IN
--     (SELECT "id" FROM "permissions" WHERE "key" LIKE 'demand.%');
--   DELETE FROM "permissions" WHERE "key" LIKE 'demand.%';

CREATE TABLE IF NOT EXISTS "product_demands" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"name" varchar(100) NOT NULL,
	"normalized_key" varchar(120) NOT NULL,
	"category_id" integer,
	"brand_id" integer,
	"model_spec" varchar(120),
	"status" varchar(30) DEFAULT 'new' NOT NULL,
	"availability_class" varchar(30),
	"product_id" integer,
	"variant_id" integer,
	"linked_purchase_id" integer,
	"request_count" integer DEFAULT 0 NOT NULL,
	"unique_customer_count" integer DEFAULT 0 NOT NULL,
	"anonymous_request_count" integer DEFAULT 0 NOT NULL,
	"total_requested_quantity" integer DEFAULT 0 NOT NULL,
	"confirmed_interest_count" integer DEFAULT 0 NOT NULL,
	"estimated_budget_max" numeric(12, 2),
	"first_requested_at" timestamp(3) with time zone,
	"last_requested_at" timestamp(3) with time zone,
	"merged_into_id" integer,
	"created_by" integer NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_demands_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "businesses"("id"),
	CONSTRAINT "product_demands_business_key_unique" UNIQUE("business_id","normalized_key")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demands_business_status_idx" ON "product_demands" ("business_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demands_business_last_requested_idx" ON "product_demands" ("business_id","last_requested_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demands_product_idx" ON "product_demands" ("product_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demands_linked_purchase_idx" ON "product_demands" ("linked_purchase_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "product_demand_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"demand_id" integer NOT NULL,
	"location_id" integer NOT NULL,
	"customer_id" integer,
	"customer_name" varchar(120),
	"contact_phone" varchar(20),
	"contact_email" varchar(255),
	"quantity" integer DEFAULT 1 NOT NULL,
	"estimated_budget" numeric(12, 2),
	"notes" varchar(300),
	"interest_status" varchar(20) DEFAULT 'none' NOT NULL,
	"notification_sent_at" timestamp(3) with time zone,
	"source" varchar(20) DEFAULT 'pos_quick' NOT NULL,
	"recorded_by" integer NOT NULL,
	"client_token" uuid,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_demand_requests_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "businesses"("id"),
	CONSTRAINT "product_demand_requests_demand_id_product_demands_id_fk" FOREIGN KEY ("demand_id") REFERENCES "product_demands"("id") ON DELETE CASCADE,
	CONSTRAINT "product_demand_requests_business_client_token_unique" UNIQUE("business_id","client_token")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demand_requests_demand_created_idx" ON "product_demand_requests" ("demand_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demand_requests_business_location_idx" ON "product_demand_requests" ("business_id","location_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demand_requests_customer_idx" ON "product_demand_requests" ("customer_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "product_demand_status_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"demand_id" integer NOT NULL,
	"from_status" varchar(30),
	"to_status" varchar(30) NOT NULL,
	"changed_by" integer,
	"reason" varchar(300),
	"related_purchase_id" integer,
	"related_product_id" integer,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_demand_status_history_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "businesses"("id"),
	CONSTRAINT "product_demand_status_history_demand_id_product_demands_id_fk" FOREIGN KEY ("demand_id") REFERENCES "product_demands"("id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_demand_status_history_demand_created_idx" ON "product_demand_status_history" ("demand_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "product_demand_settings" (
	"business_id" integer PRIMARY KEY NOT NULL,
	"potential_threshold" integer DEFAULT 2 NOT NULL,
	"high_threshold" integer DEFAULT 3 NOT NULL,
	"very_high_threshold" integer DEFAULT 5 NOT NULL,
	"owner_notifications_enabled" boolean DEFAULT true NOT NULL,
	"stale_review_days" integer DEFAULT 7 NOT NULL,
	"updated_by" integer,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_demand_settings_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE,
	CONSTRAINT "product_demand_settings_thresholds_check" CHECK ("product_demand_settings"."potential_threshold" >= 1 AND "product_demand_settings"."potential_threshold" < "product_demand_settings"."high_threshold" AND "product_demand_settings"."high_threshold" < "product_demand_settings"."very_high_threshold")
);
--> statement-breakpoint
INSERT INTO
    "permissions" ("key", "module", "description")
VALUES
    ('demand.view', 'demand', 'View the demand tracker: list, dashboard and demand details'),
    ('demand.request.create', 'demand', 'Record a customer product request (POS quick request)'),
    ('demand.manage', 'demand', 'Manage demands: edit, merge duplicates, link products, status transitions (review/approve/reject/dismiss)'),
    ('demand.purchase.manage', 'demand', 'Create purchase orders from approved demands'),
    ('demand.notify.manage', 'demand', 'Notify interested customers when a requested product arrives'),
    ('demand.analytics.view', 'demand', 'View demand analytics incl. demand-to-sales profitability'),
    ('demand.settings.manage', 'demand', 'Configure demand thresholds and notification preferences')
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
-- Read coverage: every role that can view sales can record and see
-- customer product requests (cashiers are the primary audience).
INSERT INTO
    "role_permissions" ("role_id", "permission_id")
SELECT
    rp.role_id,
    p.id
FROM
    "role_permissions" rp
    JOIN "permissions" base ON base.key = 'sales.view'
    JOIN "permissions" p ON p.key IN (
        'demand.view', 'demand.request.create'
    )
WHERE
    rp.permission_id = base.id
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
--> statement-breakpoint
-- Manage coverage: every role that can create purchase orders runs the
-- demand workflow end to end (owner holds the wildcard; managers are the
-- operational audience).
INSERT INTO
    "role_permissions" ("role_id", "permission_id")
SELECT
    rp.role_id,
    p.id
FROM
    "role_permissions" rp
    JOIN "permissions" base ON base.key = 'purchases.create'
    JOIN "permissions" p ON p.key IN (
        'demand.manage', 'demand.purchase.manage',
        'demand.notify.manage', 'demand.settings.manage'
    )
WHERE
    rp.permission_id = base.id
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
--> statement-breakpoint
-- Analytics coverage: profit-exposing demand analytics follows the
-- financial-report audience.
INSERT INTO
    "role_permissions" ("role_id", "permission_id")
SELECT
    rp.role_id,
    p.id
FROM
    "role_permissions" rp
    JOIN "permissions" base ON base.key = 'reports.financial.view'
    JOIN "permissions" p ON p.key = 'demand.analytics.view'
WHERE
    rp.permission_id = base.id
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

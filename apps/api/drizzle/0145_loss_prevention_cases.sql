CREATE TABLE "loss_prevention_case_alerts" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"case_id" integer NOT NULL,
	"rule_id" integer NOT NULL,
	"alert_id" integer NOT NULL,
	"linked_by" integer NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lp_case_alerts_incident_uq" UNIQUE("business_id","alert_id")
);
--> statement-breakpoint
CREATE TABLE "loss_prevention_case_amounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"case_id" integer NOT NULL,
	"kind" varchar(16) NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"effective_date" date NOT NULL,
	"source_link_id" integer,
	"source_type" varchar(25),
	"source_id" integer,
	"journal_entry_id" integer,
	"original_amount_id" integer,
	"idempotency_key" varchar(80) NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"actor_user_id" integer NOT NULL,
	"approval_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lp_case_amounts_scope_uq" UNIQUE("business_id","case_id","id"),
	CONSTRAINT "lp_case_amounts_request_uq" UNIQUE("business_id","case_id","idempotency_key"),
	CONSTRAINT "lp_case_amounts_reversal_uq" UNIQUE("business_id","case_id","original_amount_id"),
	CONSTRAINT "lp_case_amounts_kind_check" CHECK ("loss_prevention_case_amounts"."kind" IN ('confirmed_loss', 'recovery', 'reversal')),
	CONSTRAINT "lp_case_amounts_shape_check" CHECK ("loss_prevention_case_amounts"."amount" > 0 AND ("loss_prevention_case_amounts"."kind" = 'reversal') = ("loss_prevention_case_amounts"."original_amount_id" IS NOT NULL) AND num_nonnulls("loss_prevention_case_amounts"."source_link_id", "loss_prevention_case_amounts"."source_type", "loss_prevention_case_amounts"."source_id") IN (0, 3) AND ("loss_prevention_case_amounts"."kind" = 'reversal' OR "loss_prevention_case_amounts"."source_link_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "loss_prevention_case_evidence" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"case_id" integer NOT NULL,
	"object_key" varchar(300) NOT NULL,
	"file_name" varchar(255) NOT NULL,
	"content_type" varchar(100) NOT NULL,
	"bytes" bigint NOT NULL,
	"object_version" varchar(255),
	"etag" varchar(128),
	"issued_by" integer NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"registered_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_by" integer,
	CONSTRAINT "lp_case_evidence_object_uq" UNIQUE("object_key"),
	CONSTRAINT "lp_case_evidence_lifecycle_check" CHECK ("loss_prevention_case_evidence"."bytes" > 0 AND "loss_prevention_case_evidence"."expires_at" > "loss_prevention_case_evidence"."issued_at" AND ("loss_prevention_case_evidence"."withdrawn_at" IS NULL) = ("loss_prevention_case_evidence"."withdrawn_by" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "loss_prevention_case_records" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"case_id" integer NOT NULL,
	"kind" varchar(28) NOT NULL,
	"previous_id" integer,
	"body" text NOT NULL,
	"actor_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lp_case_records_scope_uq" UNIQUE("business_id","case_id","id"),
	CONSTRAINT "lp_case_records_previous_uq" UNIQUE("business_id","case_id","previous_id"),
	CONSTRAINT "lp_case_records_kind_check" CHECK ("loss_prevention_case_records"."kind" IN ('note', 'corrective_action', 'corrective_action_completed', 'decision'))
);
--> statement-breakpoint
CREATE TABLE "loss_prevention_case_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"case_id" integer NOT NULL,
	"source_type" varchar(25) NOT NULL,
	"source_id" integer NOT NULL,
	"journal_entry_id" integer,
	"linked_by" integer NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lp_case_sources_reference_uq" UNIQUE("business_id","case_id","source_type","source_id"),
	CONSTRAINT "lp_case_sources_scope_uq" UNIQUE("business_id","case_id","id","source_type","source_id"),
	CONSTRAINT "lp_case_sources_type_check" CHECK ("loss_prevention_case_sources"."source_type" IN ('sale', 'sale_payment', 'refund', 'supplier_invoice', 'stock_count', 'register_reconciliation', 'inventory_movement', 'receivable_write_off', 'transaction_audit') AND "loss_prevention_case_sources"."source_id" > 0)
);
--> statement-breakpoint
CREATE TABLE "loss_prevention_cases" (
	"id" serial PRIMARY KEY NOT NULL,
	"business_id" integer NOT NULL,
	"location_id" integer,
	"title" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"incident_date" date NOT NULL,
	"category" varchar(30) NOT NULL,
	"priority" varchar(10) DEFAULT 'normal' NOT NULL,
	"status" varchar(16) DEFAULT 'open' NOT NULL,
	"outcome" varchar(28),
	"reviewer_user_id" integer,
	"potential_exposure" numeric(14, 2),
	"prevented_exposure" numeric(14, 2),
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" integer NOT NULL,
	"decided_by" integer,
	"decided_at" timestamp with time zone,
	"approval_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "lp_cases_scope_uq" UNIQUE("business_id","id"),
	CONSTRAINT "lp_cases_enums_check" CHECK ("loss_prevention_cases"."status" IN ('open', 'under_review', 'escalated', 'closed') AND "loss_prevention_cases"."priority" IN ('low', 'normal', 'high', 'critical') AND "loss_prevention_cases"."category" IN ('cash_shortage', 'inventory_shrinkage', 'damage', 'expiry', 'payment_discrepancy', 'supplier_discrepancy', 'customer_credit_loss', 'unauthorized_discount', 'refund_loss', 'delivery_loss', 'other') AND "loss_prevention_cases"."outcome" IN ('operational_error', 'counting_error', 'accounting_discrepancy', 'authorized_exception', 'policy_violation', 'confirmed_fraud', 'insufficient_evidence', 'false_positive', 'other')),
	CONSTRAINT "lp_cases_amounts_check" CHECK ("loss_prevention_cases"."version" > 0 AND "loss_prevention_cases"."potential_exposure" >= 0 AND "loss_prevention_cases"."prevented_exposure" >= 0),
	CONSTRAINT "lp_cases_decision_check" CHECK (("loss_prevention_cases"."status" = 'closed') = ("loss_prevention_cases"."outcome" IS NOT NULL AND "loss_prevention_cases"."decided_by" IS NOT NULL AND "loss_prevention_cases"."decided_at" IS NOT NULL AND "loss_prevention_cases"."closed_at" IS NOT NULL) AND ("loss_prevention_cases"."outcome" IS DISTINCT FROM 'confirmed_fraud' OR "loss_prevention_cases"."approval_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "loss_prevention_case_alerts" ADD CONSTRAINT "loss_prevention_case_alerts_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_alerts" ADD CONSTRAINT "lp_case_alerts_case_fk" FOREIGN KEY ("business_id","case_id") REFERENCES "public"."loss_prevention_cases"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_alerts" ADD CONSTRAINT "lp_case_alerts_alert_fk" FOREIGN KEY ("business_id","rule_id","alert_id") REFERENCES "public"."loss_prevention_alerts"("business_id","rule_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "loss_prevention_case_amounts_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "loss_prevention_case_amounts_approval_id_manager_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."manager_approvals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "lp_case_amounts_case_fk" FOREIGN KEY ("business_id","case_id") REFERENCES "public"."loss_prevention_cases"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "lp_case_amounts_source_fk" FOREIGN KEY ("business_id","case_id","source_link_id","source_type","source_id") REFERENCES "public"."loss_prevention_case_sources"("business_id","case_id","id","source_type","source_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "lp_case_amounts_original_fk" FOREIGN KEY ("business_id","case_id","original_amount_id") REFERENCES "public"."loss_prevention_case_amounts"("business_id","case_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_amounts" ADD CONSTRAINT "lp_case_amounts_journal_fk" FOREIGN KEY ("business_id","journal_entry_id") REFERENCES "public"."journal_entries"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_evidence" ADD CONSTRAINT "loss_prevention_case_evidence_issued_by_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_evidence" ADD CONSTRAINT "loss_prevention_case_evidence_withdrawn_by_users_id_fk" FOREIGN KEY ("withdrawn_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_evidence" ADD CONSTRAINT "lp_case_evidence_case_fk" FOREIGN KEY ("business_id","case_id") REFERENCES "public"."loss_prevention_cases"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_records" ADD CONSTRAINT "loss_prevention_case_records_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_records" ADD CONSTRAINT "lp_case_records_case_fk" FOREIGN KEY ("business_id","case_id") REFERENCES "public"."loss_prevention_cases"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_records" ADD CONSTRAINT "lp_case_records_previous_fk" FOREIGN KEY ("business_id","case_id","previous_id") REFERENCES "public"."loss_prevention_case_records"("business_id","case_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_sources" ADD CONSTRAINT "loss_prevention_case_sources_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_sources" ADD CONSTRAINT "lp_case_sources_case_fk" FOREIGN KEY ("business_id","case_id") REFERENCES "public"."loss_prevention_cases"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_case_sources" ADD CONSTRAINT "lp_case_sources_journal_fk" FOREIGN KEY ("business_id","journal_entry_id") REFERENCES "public"."journal_entries"("business_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "loss_prevention_cases_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "loss_prevention_cases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "loss_prevention_cases_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "loss_prevention_cases_approval_id_manager_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."manager_approvals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "lp_cases_location_fk" FOREIGN KEY ("location_id","business_id") REFERENCES "public"."locations"("id","business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loss_prevention_cases" ADD CONSTRAINT "lp_cases_reviewer_fk" FOREIGN KEY ("reviewer_user_id","business_id") REFERENCES "public"."business_memberships"("user_id","business_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lp_case_alerts_case_idx" ON "loss_prevention_case_alerts" USING btree ("business_id","case_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "lp_case_amounts_source_uq" ON "loss_prevention_case_amounts" USING btree ("business_id","source_type","source_id") WHERE "loss_prevention_case_amounts"."original_amount_id" IS NULL AND "loss_prevention_case_amounts"."source_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "lp_case_amounts_journal_uq" ON "loss_prevention_case_amounts" USING btree ("business_id","journal_entry_id") WHERE "loss_prevention_case_amounts"."journal_entry_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "lp_case_evidence_case_idx" ON "loss_prevention_case_evidence" USING btree ("business_id","case_id","id");--> statement-breakpoint
CREATE INDEX "lp_case_records_timeline_idx" ON "loss_prevention_case_records" USING btree ("business_id","case_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lp_case_sources_reverse_idx" ON "loss_prevention_case_sources" USING btree ("business_id","source_type","source_id");--> statement-breakpoint
CREATE INDEX "lp_cases_incident_idx" ON "loss_prevention_cases" USING btree ("business_id","incident_date" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lp_cases_location_idx" ON "loss_prevention_cases" USING btree ("business_id","location_id","incident_date" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "lp_cases_category_outcome_idx" ON "loss_prevention_cases" USING btree ("business_id","category","outcome","incident_date");--> statement-breakpoint
CREATE INDEX "lp_cases_reviewer_idx" ON "loss_prevention_cases" USING btree ("business_id","reviewer_user_id","status","updated_at");
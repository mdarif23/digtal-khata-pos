ALTER TABLE business_memberships ADD COLUMN commission_eligible boolean NOT NULL DEFAULT true;
--> statement-breakpoint
ALTER TABLE sales ADD COLUMN commission_attribution jsonb;

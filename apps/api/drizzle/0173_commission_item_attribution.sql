ALTER TABLE business_memberships ADD CONSTRAINT business_memberships_commission_identity_uq UNIQUE (id, business_id, user_id);
--> statement-breakpoint
ALTER TABLE sale_items ADD COLUMN commission_membership_id integer, ADD COLUMN commission_user_id integer,
  ADD CONSTRAINT sale_items_commission_membership_fk
    FOREIGN KEY (commission_membership_id, business_id, commission_user_id) REFERENCES business_memberships(id, business_id, user_id),
  ADD CONSTRAINT sale_items_commission_identity_ck CHECK ((commission_membership_id IS NULL) = (commission_user_id IS NULL));

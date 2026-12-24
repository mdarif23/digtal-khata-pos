ALTER TABLE pricing_promotions ADD COLUMN crm_audience_required boolean NOT NULL DEFAULT false;

ALTER TABLE crm_campaigns ADD COLUMN promotion_id integer;
ALTER TABLE crm_campaigns ADD CONSTRAINT crm_campaigns_promotion_fkey
  FOREIGN KEY (promotion_id, business_id) REFERENCES pricing_promotions (id, business_id) ON DELETE SET NULL (promotion_id);

CREATE TABLE crm_offer_audience (
  business_id integer NOT NULL,
  promotion_id integer NOT NULL,
  customer_id integer NOT NULL,
  PRIMARY KEY (business_id, promotion_id, customer_id),
  FOREIGN KEY (promotion_id, business_id) REFERENCES pricing_promotions (id, business_id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id, business_id) REFERENCES customers (id, business_id)
);

CREATE INDEX crm_campaign_audience_contact_idx
  ON crm_campaign_audience (business_id, customer_id, prepared_at DESC) WHERE prepared_at IS NOT NULL;

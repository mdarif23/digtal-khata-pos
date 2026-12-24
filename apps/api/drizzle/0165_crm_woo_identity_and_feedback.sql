ALTER TABLE sales ADD COLUMN external_customer_id varchar(32);
CREATE TABLE crm_external_customer_links (
  business_id integer NOT NULL,
  integration_id integer NOT NULL,
  external_customer_id varchar(32) NOT NULL,
  customer_id integer NOT NULL,
  evidence varchar(240) NOT NULL,
  PRIMARY KEY (business_id,integration_id,external_customer_id),
  FOREIGN KEY (integration_id,business_id) REFERENCES integrations(id,business_id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id,business_id) REFERENCES customers(id,business_id)
);
CREATE INDEX crm_woo_customer_sale_idx ON sales(business_id,integration_id,external_customer_id)
  WHERE channel='woocommerce' AND external_customer_id IS NOT NULL;

ALTER TABLE crm_acquisitions ADD CONSTRAINT crm_referral_terms_required
  CHECK (source<>'referral' OR (minimum_minor IS NOT NULL AND return_days IS NOT NULL));
ALTER TABLE crm_feedback ADD COLUMN status varchar(16) NOT NULL DEFAULT 'open'
  CHECK (status IN ('open','resolved')), ADD COLUMN resolved_at timestamptz;
ALTER TABLE crm_campaign_audience ADD COLUMN contact_digest varchar(64);
CREATE UNIQUE INDEX crm_campaign_recipient_digest_idx ON crm_campaign_audience(campaign_id,contact_digest)
  WHERE contact_digest IS NOT NULL;

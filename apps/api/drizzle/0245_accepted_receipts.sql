-- Cloud policy evidence is content-addressed. A revision references the policy
-- available to that generation, including when no prices changed in a sweep.
CREATE INDEX stock_effects_sale ON stock_effects(business_id,location_id,sale_uuid) WHERE sale_uuid IS NOT NULL;
CREATE TABLE receipt_policy (
  digest text PRIMARY KEY, rules jsonb NOT NULL
);
CREATE TABLE receipt_revision (
  business_id integer, location_id integer, generation integer, revision bigint,
  digest text NOT NULL REFERENCES receipt_policy(digest),
  PRIMARY KEY (business_id,location_id,generation,revision)
);

-- Immutable at-issue values. Never join live sale balances to reconstruct a
-- historical tender after a collection, refund, void or customer merge.
CREATE TABLE accepted_receipts (
  business_id integer NOT NULL, location_id integer NOT NULL, sale_id integer NOT NULL,
  origin_uuid uuid NOT NULL, business_day date NOT NULL, currency text NOT NULL,
  cashier_id integer, counter_id integer, register_id integer, shift_id integer,
  origin_generation integer, policy_revision bigint,
  provisional text, browser_key text, store_invoice text, cloud_invoice text,
  facts jsonb NOT NULL, digest text NOT NULL,initial_payment_ids integer[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (business_id,sale_id), UNIQUE (business_id,origin_uuid)
);
CREATE INDEX receipt_day ON accepted_receipts(business_id,location_id,business_day,counter_id,shift_id);
CREATE INDEX receipt_browser ON accepted_receipts(business_id,location_id,provisional);
CREATE INDEX receipt_op ON accepted_receipts(business_id,location_id,browser_key);
CREATE INDEX receipt_store ON accepted_receipts(business_id,location_id,store_invoice);
CREATE INDEX receipt_cloud ON accepted_receipts(business_id,location_id,cloud_invoice);
CREATE INDEX receipt_ack_invoice ON sync_outbox(business_id,location_id,(receipt->>'invoiceNumber')) WHERE kind='sale';

-- Cross-reference an actual posted corrective transaction, never rewrite a sale.
CREATE TABLE receipt_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id integer NOT NULL, location_id integer NOT NULL, origin_uuid uuid NOT NULL,
  reviewer_id integer NOT NULL, reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 8 AND 500),
  correction_type text NOT NULL CHECK(correction_type IN ('refund','void','collection','note')),
  correction_id integer, request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(business_id,origin_uuid) REFERENCES accepted_receipts(business_id,origin_uuid),
  UNIQUE(business_id,request_id), UNIQUE(business_id,origin_uuid,correction_type,correction_id),
  CHECK ((correction_type='note')=(correction_id IS NULL))
);
CREATE FUNCTION protect_receipt_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Receipt history is append-only' USING ERRCODE='23514';
END $$;
CREATE TRIGGER receipt_history BEFORE UPDATE OR DELETE ON accepted_receipts
  FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER receipt_review_history BEFORE UPDATE OR DELETE ON receipt_reviews
  FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER receipt_policy_history BEFORE UPDATE OR DELETE ON receipt_policy
  FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER receipt_revision_history BEFORE UPDATE OR DELETE ON receipt_revision
  FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();

CREATE VIEW receipt_status AS
  SELECT r.*,coalesce(r.cloud_invoice,o.receipt->>'invoiceNumber') AS confirmed_invoice,
    CASE WHEN r.cloud_invoice IS NOT NULL THEN 'confirmed'
         WHEN o.state='acknowledged' AND o.receipt->>'entityId'=r.origin_uuid::text
          AND o.receipt->>'factsDigest'=r.digest THEN 'confirmed'
         WHEN o.state IN ('pending','waiting','sending') THEN 'pending'
         ELSE 'disputed' END AS delivery_state
  FROM accepted_receipts r LEFT JOIN sync_outbox o ON r.cloud_invoice IS NULL
    AND o.kind='sale' AND o.business_id=r.business_id AND o.entity_id=r.origin_uuid
    AND o.location_id=r.location_id AND o.local_id=r.sale_id;

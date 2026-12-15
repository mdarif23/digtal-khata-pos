-- Existing grants keep their original terms.
ALTER TABLE cash_authority ADD COLUMN corrections boolean NOT NULL DEFAULT false;
ALTER TABLE cash_outcomes
  DROP CONSTRAINT cash_outcomes_check,
  DROP CONSTRAINT cash_outcomes_reason_check,
  ADD COLUMN payout numeric(12,2) CHECK(payout>0),
  ADD COLUMN detail jsonb,
  ADD COLUMN void_sale integer REFERENCES sales(id),
  ADD COLUMN replacement uuid UNIQUE REFERENCES cash_holds(origin),
  ADD CHECK(reason IN ('damaged','wrong_item','customer_request','released','void_duplicate','void_error')),
  ADD CHECK((reason IN ('void_duplicate','void_error'))=(void_sale IS NOT NULL)),
  ADD CHECK((reason='released' OR void_sale IS NOT NULL)=(refund_id IS NULL)),
  ADD CHECK((detail IS NULL AND replacement IS NULL) OR refund_id IS NOT NULL),
  ADD CHECK(replacement IS NULL OR (replacement<>origin AND detail IS NULL));
ALTER TABLE cash_delivery ADD COLUMN remote_void integer;
CREATE INDEX cash_void_history ON cash_outcomes(void_sale) WHERE void_sale IS NOT NULL;
CREATE INDEX cash_shift_scope ON cash_holds(business_id,location_id,shift_id);
CREATE INDEX cash_pending_effect ON stock_effects(sale_uuid,variant_id) WHERE revision IS NULL;

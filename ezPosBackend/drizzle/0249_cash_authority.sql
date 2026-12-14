-- Each grant is bounded, tied to one operator and assignment and disabled by default.
CREATE TABLE cash_authority (
  id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  generation integer NOT NULL, actor integer NOT NULL, currency text NOT NULL,
  ceiling numeric(12,2) NOT NULL CHECK (ceiling>0 AND ceiling<=50000),
  valid_from timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  CHECK(valid_until>valid_from AND valid_until<=valid_from+interval '8 hours')
);
CREATE INDEX cash_authority_scope ON cash_authority(business_id,location_id,generation,actor,valid_until);
CREATE TRIGGER cash_grant_history BEFORE UPDATE OR DELETE ON cash_authority FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();

-- Created inside the original sale transaction on both servers. Only the
-- originating store can surrender the reservation or commit a cash refund.
CREATE TABLE cash_holds (
  origin uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  sale_id integer NOT NULL, grant_id uuid NOT NULL REFERENCES cash_authority(id),
  shift_id integer NOT NULL, counter_id integer NOT NULL, actor integer NOT NULL,
  amount numeric(12,2) NOT NULL CHECK(amount>0), digest text NOT NULL,
  UNIQUE(business_id,sale_id),
  FOREIGN KEY (business_id,origin) REFERENCES accepted_receipts(business_id,origin_uuid)
);
CREATE INDEX cash_holds_grant ON cash_holds(grant_id);
CREATE TRIGGER cash_hold_history BEFORE UPDATE OR DELETE ON cash_holds FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TABLE cash_outcomes (
  origin uuid PRIMARY KEY REFERENCES cash_holds(origin), event_id uuid UNIQUE NOT NULL,
  reason text NOT NULL CHECK(reason IN ('damaged','wrong_item','customer_request','released')),
  recorded_at timestamptz NOT NULL, refund_id integer UNIQUE REFERENCES sale_refunds(id),
  CHECK((reason='released')=(refund_id IS NULL))
);
CREATE TRIGGER cash_outcome_history BEFORE UPDATE OR DELETE ON cash_outcomes FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TABLE cash_delivery (
  origin uuid PRIMARY KEY REFERENCES cash_outcomes(origin), attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz, remote_refund integer,
  needs_review boolean NOT NULL DEFAULT false
);
CREATE INDEX cash_delivery_due ON cash_delivery(next_attempt) WHERE confirmed_at IS NULL;

-- Fence native cloud corrections as well as competing store requests.
-- An expired grant cannot release cloud authority on its own. Its last offline
-- payout might still be travelling to the cloud.
CREATE FUNCTION guard_cash_hold() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid integer; bid integer;
BEGIN
  IF TG_TABLE_NAME='sales' THEN sid:=OLD.id; bid:=OLD.business_id;
  ELSIF TG_OP='DELETE' THEN sid:=OLD.sale_id; bid:=OLD.business_id;
  ELSE sid:=NEW.sale_id; bid:=NEW.business_id;
  END IF;
  IF EXISTS(SELECT FROM cash_holds h LEFT JOIN cash_outcomes o USING(origin)
    WHERE h.business_id=bid AND h.sale_id=sid AND o.origin IS NULL
      AND h.origin::text IS DISTINCT FROM current_setting('ezpos.cash_origin',true))
    THEN RAISE EXCEPTION 'Store controls this receipt. Reconcile the cash return first.' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER cash_hold_refunds BEFORE INSERT ON sale_refunds FOR EACH ROW EXECUTE FUNCTION guard_cash_hold();
CREATE TRIGGER cash_hold_payments BEFORE INSERT OR UPDATE OR DELETE ON sale_payments FOR EACH ROW EXECUTE FUNCTION guard_cash_hold();
CREATE TRIGGER cash_hold_sale BEFORE UPDATE OF status,final_total,due_amount,customer_id OR DELETE ON sales FOR EACH ROW EXECUTE FUNCTION guard_cash_hold();

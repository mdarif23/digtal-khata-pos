-- Cloud-issued, single-use branch work. Expiry disables acceptance at the
-- branch. A cloud reservation ends only on receipt of a definitive decision.
CREATE TABLE store_work (
  id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  generation integer NOT NULL, actor integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('collection','expense','supplier','purchase','transfer','damage')),
  target integer NOT NULL, terms jsonb NOT NULL, digest text NOT NULL,
  issued_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  CHECK(expires_at>issued_at AND expires_at<=issued_at+interval '8 hours')
);
CREATE INDEX store_work_owner ON store_work(business_id,location_id,generation,actor);
CREATE INDEX store_work_target ON store_work(business_id,kind,target);
CREATE TABLE store_decisions (
  id uuid PRIMARY KEY REFERENCES store_work(id), event uuid NOT NULL UNIQUE,
  action text NOT NULL CHECK(action IN ('completed','released')), recorded_at timestamptz NOT NULL,
  counter_id integer, shift_id integer, posting_id integer, proof text NOT NULL,
  CHECK(action='released' OR (counter_id IS NOT NULL AND shift_id IS NOT NULL))
);
CREATE TABLE store_delivery (
  id uuid PRIMARY KEY REFERENCES store_decisions(id), attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(), needs_review boolean NOT NULL DEFAULT false,
  confirmed_at timestamptz, remote_posting integer
);
CREATE INDEX store_delivery_pending ON store_delivery(next_attempt) WHERE confirmed_at IS NULL;
CREATE TRIGGER work_history BEFORE UPDATE OR DELETE ON store_work FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER work_decision_history BEFORE UPDATE OR DELETE ON store_decisions FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();

-- The row in store_work is locked before reconciling a document. Only the
-- authenticated agent can set this transaction-local value via the API.
CREATE FUNCTION guard_store_document() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source jsonb; document_id integer;
BEGIN
  IF NOT EXISTS(SELECT FROM store_runtime WHERE singleton AND profile='cloud') THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  source:=CASE WHEN TG_OP='INSERT' THEN to_jsonb(NEW) ELSE to_jsonb(OLD) END;
  document_id:=(source->>TG_ARGV[0])::int;
  IF EXISTS(SELECT FROM store_work w LEFT JOIN store_decisions d USING(id)
    WHERE w.business_id=(source->>'business_id')::int AND w.target=document_id
      AND w.kind=ANY(string_to_array(TG_ARGV[1],',')) AND d.id IS NULL
      AND w.id::text IS DISTINCT FROM current_setting('ezpos.work_id',true)) THEN
    RAISE EXCEPTION 'Reserved for store work. Reconcile the branch decision first.' USING ERRCODE='23514';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER store_collection_parent BEFORE UPDATE OF final_total,due_amount,payment_status,status,customer_id,location_id OR DELETE ON sales
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('id','collection');
CREATE TRIGGER store_collection_payment BEFORE INSERT OR UPDATE OR DELETE ON sale_payments
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('sale_id','collection');
CREATE TRIGGER store_collection_return BEFORE INSERT ON sale_refunds
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('sale_id','collection');
CREATE TRIGGER store_purchase_parent BEFORE UPDATE OR DELETE ON purchases
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('id','purchase,supplier');
CREATE TRIGGER store_purchase_line BEFORE INSERT OR UPDATE OR DELETE ON purchase_items
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('purchase_id','purchase,supplier');
CREATE TRIGGER store_purchase_payment BEFORE INSERT OR UPDATE OR DELETE ON purchase_payments
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('purchase_id','purchase,supplier');
CREATE TRIGGER store_expense_parent BEFORE UPDATE OR DELETE ON expenses
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('id','expense');
CREATE TRIGGER store_expense_payment BEFORE INSERT OR UPDATE OR DELETE ON expense_payments
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('expense_id','expense');
CREATE TRIGGER store_transfer_parent BEFORE UPDATE OR DELETE ON stock_transfers
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('id','transfer');
CREATE TRIGGER store_transfer_line BEFORE INSERT OR UPDATE OR DELETE ON stock_transfer_items
  FOR EACH ROW EXECUTE FUNCTION guard_store_document('transfer_id','transfer');

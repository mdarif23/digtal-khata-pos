-- A case is a request for review, never a payment instruction.
CREATE TABLE store_cases (
  id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  generation integer NOT NULL, origin uuid NOT NULL, digest text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('refund','exchange','void','collection')),
  reason text NOT NULL CHECK(reason IN ('wrong_item','damaged','customer_request','payment_check')),
  requester integer NOT NULL, created_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  FOREIGN KEY (business_id,origin) REFERENCES accepted_receipts(business_id,origin_uuid)
);
CREATE INDEX case_branch ON store_cases(business_id,location_id,generation,created_at,id);
CREATE INDEX case_origin ON store_cases(business_id,location_id,origin);
CREATE TABLE case_decisions (
  case_id uuid PRIMARY KEY REFERENCES store_cases(id), actor integer NOT NULL,
  outcome text NOT NULL CHECK(outcome IN ('linked','declined','duplicate')),
  activity uuid UNIQUE, decided_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp()),
  CHECK ((outcome='linked')=(activity IS NOT NULL))
);
CREATE TABLE shift_signoffs (
  close_event uuid PRIMARY KEY REFERENCES shift_history(event_id),
  actor integer NOT NULL, explanation text NOT NULL CHECK(length(explanation)<=250),
  signed_at timestamptz NOT NULL DEFAULT date_trunc('milliseconds',clock_timestamp())
);
CREATE TABLE workday_delivery (
  item uuid PRIMARY KEY, checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER immutable_cases BEFORE UPDATE OR DELETE ON store_cases FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER immutable_decisions BEFORE UPDATE OR DELETE ON case_decisions FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();
CREATE TRIGGER immutable_signoffs BEFORE UPDATE OR DELETE ON shift_signoffs FOR EACH ROW EXECUTE FUNCTION protect_receipt_history();

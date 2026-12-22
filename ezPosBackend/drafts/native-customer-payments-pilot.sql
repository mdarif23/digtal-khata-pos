-- Connected lab only. Run after native-trade-pilot.sql. Retain existing receipts.
BEGIN;
ALTER TABLE native_trade_operations DROP CONSTRAINT IF EXISTS native_trade_operations_action_check;
ALTER TABLE native_trade_operations DROP CONSTRAINT IF EXISTS native_trade_customer_action_check;
ALTER TABLE native_trade_operations ADD CONSTRAINT native_trade_customer_action_check
  CHECK (action IN ('due','card','bangla_qr','return','exchange','void','cancelled','store_credit','loyalty_points'));
COMMIT;

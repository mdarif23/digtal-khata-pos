-- Optional connected lab upgrade after native-customer-payments-pilot.sql.
-- Keep the existing customer-payment gate and all prior operation receipts.
BEGIN;
ALTER TABLE native_trade_operations DROP CONSTRAINT native_trade_customer_action_check;
ALTER TABLE native_trade_operations ADD CONSTRAINT native_trade_customer_action_check
  CHECK (action IN ('due','card','bangla_qr','return','exchange','void','cancelled',
                    'store_credit','loyalty_points','tenders'));
COMMIT;

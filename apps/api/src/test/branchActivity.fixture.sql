-- Only after crossMode.integration.test.ts on its disposable databases.
-- Run with psql -X -v ON_ERROR_STOP=1. All rows roll back.
BEGIN;
DO $$
DECLARE
loc integer;item integer;ref_id integer;exp_id integer;pid integer;trans integer;sale integer; missing text;
BEGIN
IF current_database()<>'ezpos_stage_cloud' THEN RAISE EXCEPTION 'fixture only';END IF;
SELECT sale_id INTO STRICT sale FROM accepted_receipts WHERE origin_generation=3 ORDER BY sale_id DESC LIMIT 1;
INSERT INTO sale_payments(business_id,sale_id,payment_method,amount) VALUES(1,sale,'cash',10) RETURNING id INTO pid;
DELETE FROM sale_payments WHERE id=pid;
INSERT INTO sales(business_id,location_id,exchange_of_sale_id,invoice_number) VALUES(1,1,sale,'QA-TEST-0099');
UPDATE sales SET status='cancelled' WHERE id=sale;
INSERT INTO expenses(title,business_id,location_id,expense_date,amount) VALUES('fixture',1,1,now(),20) RETURNING id INTO exp_id;
INSERT INTO expense_payments(business_id,location_id,expense_id,payment_method,amount) VALUES(1,1,exp_id,'Cash',10) RETURNING id INTO pid;
DELETE FROM expense_payments WHERE id=pid;
UPDATE expenses SET deleted_at=now() WHERE id=exp_id;
INSERT INTO purchase_receiving_records(business_id,purchase_id,purchase_item_id,variant_id,location_id,delivered_quantity,accepted_quantity,unit_cost,received_by_user_id)
 VALUES (1,1,1,1,1,3,3,40,1);
INSERT INTO purchase_returns(purchase_id,business_id,location_id,total_amount) VALUES(1,1,1,40);
INSERT INTO inventory_movements(movement_type,variant_id,quantity,reference_type,business_id,location_id)
 VALUES('adjustment',1,2,'product_opening',1,1);
INSERT INTO locations(name,business_id) VALUES('qa-other',1) RETURNING id INTO loc;
INSERT INTO stock_transfers(to_location_id,transfer_number,business_id,from_location_id) VALUES(loc,'QA-TEST-1',1,1) RETURNING id INTO trans;
INSERT INTO stock_transfer_items(business_id,transfer_id,variant_id,quantity) VALUES(1,trans,1,3) RETURNING id INTO item;
UPDATE stock_transfers SET status='shipped' WHERE id=trans;
INSERT INTO transfer_discrepancies(shipped_qty,difference,recorded_by,business_id,transfer_id,item_id,received_qty)
 VALUES(3,1,1,1,trans,item,2);
SELECT string_agg(expected,',') INTO missing FROM unnest(ARRAY['collection','exchange','void','expense_payment','expense_void','receiving','supplier_return','stock','transfer','discrepancy']) expected
 WHERE NOT EXISTS(SELECT FROM branch_activity WHERE kind=expected AND location_id=1 AND xid=pg_current_xact_id()::text::numeric);
IF missing IS NOT NULL THEN RAISE EXCEPTION 'Missing %',missing; END IF;
END $$;
SELECT kind,count(*),count(*) FILTER(WHERE state='reversed') FROM branch_activity WHERE xid=pg_current_xact_id()::text::numeric GROUP BY kind ORDER BY kind;
ROLLBACK;

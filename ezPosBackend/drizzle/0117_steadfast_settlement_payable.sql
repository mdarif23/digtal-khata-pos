INSERT INTO "chart_of_accounts" ("business_id", "code", "name", "type", "normal_balance", "is_system", "is_cash")
SELECT "id", '2085-SFC', 'Steadfast Settlement Payable', 'liability', 'credit', true, false
FROM "businesses" WHERE "ledger_activated_at" IS NOT NULL
ON CONFLICT ("business_id", "code") DO NOTHING;

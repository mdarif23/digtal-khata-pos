-- The legacy payment_date column has no zone. Receipt and storefront
-- reporting use UTC timestamps, including on a server set to Asia/Dhaka.
-- Do not shift historical values whose original writer is unknown.
ALTER TABLE sale_payments ALTER COLUMN payment_date SET DEFAULT (now() AT TIME ZONE 'UTC');

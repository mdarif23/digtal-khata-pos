-- Guests have an order-level contact address without a CRM customer identity.
ALTER TABLE sales ADD COLUMN shipping_email varchar(255);

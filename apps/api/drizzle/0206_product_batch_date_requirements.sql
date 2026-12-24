ALTER TABLE products
  ADD COLUMN batch_manufacture_date_required boolean NOT NULL DEFAULT false,
  ADD COLUMN batch_expiry_date_required boolean NOT NULL DEFAULT true;

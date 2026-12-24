CREATE TABLE inventory_expiry_policies (
  id serial PRIMARY KEY,
  business_id integer NOT NULL REFERENCES businesses (id),
  category_id integer,
  product_id integer,
  require_expiry boolean,
  min_receive_days integer,
  min_sale_days integer,
  CONSTRAINT inventory_expiry_policy_scope_check CHECK (category_id IS NULL OR product_id IS NULL),
  CONSTRAINT inventory_expiry_policy_receive_check CHECK (min_receive_days BETWEEN 0 AND 3650),
  CONSTRAINT inventory_expiry_policy_sale_check CHECK (min_sale_days BETWEEN 0 AND 3650),
  CONSTRAINT inventory_expiry_policy_category_fk FOREIGN KEY (category_id, business_id)
    REFERENCES categories (id, business_id) ON DELETE CASCADE,
  CONSTRAINT inventory_expiry_policy_product_fk FOREIGN KEY (product_id, business_id)
    REFERENCES products (id, business_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_expiry_policy_default_uq ON inventory_expiry_policies (business_id)
  WHERE category_id IS NULL AND product_id IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_expiry_policy_category_uq ON inventory_expiry_policies (business_id, category_id)
  WHERE category_id IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX inventory_expiry_policy_product_uq ON inventory_expiry_policies (business_id, product_id)
  WHERE product_id IS NOT NULL;

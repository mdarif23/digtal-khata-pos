ALTER TABLE storefronts ADD CONSTRAINT storefronts_business_identity UNIQUE (business_id, id);
ALTER TABLE sales ADD COLUMN origin_storefront_id integer,
  ADD COLUMN storefront_session uuid,
  ADD CONSTRAINT sales_origin_store_fk FOREIGN KEY (business_id, origin_storefront_id)
    REFERENCES storefronts(business_id,id) ON DELETE RESTRICT,
  ADD CONSTRAINT sales_origin_shape CHECK (
    (origin_storefront_id IS NULL AND storefront_session IS NULL) OR
    (origin_storefront_id IS NOT NULL AND channel='custom_storefront'
      AND (pickup_storefront_id IS NULL OR pickup_storefront_id=origin_storefront_id))
  );
ALTER TABLE storefront_analytics_events ADD COLUMN event_id uuid;
CREATE UNIQUE INDEX storefront_event_once ON storefront_analytics_events(storefront_id,event_id);
--> statement-breakpoint
-- Preserve missing and conflicting evidence as unattributed. Never infer from location.
WITH clues AS (
  SELECT id AS sale_id, pickup_storefront_id AS store_id FROM sales WHERE pickup_storefront_id IS NOT NULL
  UNION ALL SELECT sale_id, storefront_id FROM online_order_payments WHERE storefront_id IS NOT NULL
  UNION ALL SELECT s.id, sh.storefront_id FROM sales s JOIN shoppers sh ON sh.id=s.shopper_id
), agreed AS (
  SELECT sale_id, min(store_id) AS store_id FROM clues GROUP BY sale_id
  HAVING count(DISTINCT store_id)=1
)
UPDATE sales s SET origin_storefront_id=a.store_id
FROM agreed a JOIN storefronts f ON f.id=a.store_id
WHERE s.id=a.sale_id AND s.business_id=f.business_id AND s.channel='custom_storefront'
  AND s.origin_storefront_id IS NULL;
--> statement-breakpoint
CREATE INDEX sales_origin_window_idx ON sales(business_id,origin_storefront_id,created_at)
 WHERE channel='custom_storefront';

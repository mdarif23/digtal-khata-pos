ALTER TABLE storefront_product_visibility ADD COLUMN merchandising jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE storefronts ADD COLUMN serial_sales_enabled boolean NOT NULL DEFAULT false, ADD COLUMN design_revision integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE storefront_publish_versions ADD COLUMN pages jsonb;
--> statement-breakpoint
UPDATE storefront_publish_versions v SET pages=coalesce((SELECT jsonb_agg(jsonb_build_object('id',p.id,'slug',p.slug,'title',p.title,'blocks',p.blocks,'seoTitle',p.seo_title,'seoDescription',p.seo_description,'isPublished',p.is_published) ORDER BY p.id) FROM storefront_pages p WHERE p.storefront_id=v.storefront_id),'[]'::jsonb) WHERE EXISTS (SELECT 1 FROM storefronts s WHERE s.published_version_id=v.id);
--> statement-breakpoint
CREATE INDEX storefront_catalog_page_idx ON products(business_id,id);

CREATE TABLE media_assets (
 id uuid primary key, business_id integer not null references businesses(id),
 provider text not null, location text not null, filename text not null,
 mime text not null, original_bytes integer not null, bytes bigint not null check(bytes>=0),
 width integer not null, height integer not null, checksum text not null,
 objects jsonb not null, uploaded_by integer, created_at timestamptz not null default now(),
 state text not null check(state in ('processing','ready','deleting','purging','failed')),
 delete_at timestamptz, unique(id,business_id)
);
CREATE UNIQUE INDEX media_dedup ON media_assets(business_id,checksum) WHERE state in ('processing','ready');
CREATE INDEX media_library ON media_assets(business_id,created_at desc);
ALTER TABLE products ADD COLUMN media_revision integer not null default 0;
ALTER TABLE product_images ADD COLUMN option_id integer, ADD FOREIGN KEY(option_id,business_id) REFERENCES variant_options(id,business_id);
ALTER TABLE product_images ADD COLUMN asset_id uuid, ADD COLUMN alt text not null default '', ADD COLUMN caption text not null default '', ADD COLUMN visible boolean not null default true,
 ADD FOREIGN KEY(asset_id,business_id) REFERENCES media_assets(id,business_id);
CREATE INDEX product_media_usage ON product_images(asset_id);
CREATE INDEX product_media_parent ON product_images(business_id,product_id);
CREATE UNIQUE INDEX product_media_unique ON product_images(product_id,coalesce(option_id,0),asset_id) WHERE asset_id IS NOT NULL;
CREATE UNIQUE INDEX product_media_primary ON product_images(product_id,coalesce(option_id,0)) WHERE is_primary AND asset_id IS NOT NULL;
ALTER TABLE variant_images ADD COLUMN asset_id uuid, ADD COLUMN alt text not null default '', ADD COLUMN caption text not null default '', ADD COLUMN visible boolean not null default true,
 ADD FOREIGN KEY(asset_id,business_id) REFERENCES media_assets(id,business_id);
CREATE INDEX variant_media_usage ON variant_images(asset_id);
CREATE INDEX variant_media_parent ON variant_images(business_id,variant_id);
CREATE UNIQUE INDEX variant_media_unique ON variant_images(variant_id,asset_id) WHERE asset_id IS NOT NULL;
CREATE UNIQUE INDEX variant_media_primary ON variant_images(variant_id) WHERE is_primary AND asset_id IS NOT NULL;
CREATE VIEW media_links AS
 SELECT i.business_id,i.product_id,null::integer variant_id,i.option_id,i.id,i.asset_id,i.image_url,i.alt,i.caption,i.visible,i.sort_order,i.is_primary FROM product_images i
 UNION ALL
 SELECT i.business_id,v.product_id,i.variant_id,null,i.id,i.asset_id,i.image_url,i.alt,i.caption,i.visible,i.sort_order,i.is_primary FROM variant_images i JOIN product_variants v ON v.id=i.variant_id AND v.business_id=i.business_id;

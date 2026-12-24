CREATE TABLE media_upload_sessions(
 token_hash text primary key, business_id integer not null, product_id integer not null,
 actor integer not null, mime text not null, bytes integer not null, asset_id uuid,
 expires_at timestamptz not null default now()+interval '10 minutes',
 foreign key(product_id,business_id) references products(id,business_id) on delete cascade,
 foreign key(asset_id,business_id) references media_assets(id,business_id)
);
CREATE INDEX media_session_expiry ON media_upload_sessions(expires_at);

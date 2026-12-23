-- Optional connected pilot. A pairing belongs to the issuing terminal.
-- Keep bindings even after revocation. Do not drop while displays exist.
BEGIN;
CREATE TABLE IF NOT EXISTS native_display_bindings (
  pairing_id integer PRIMARY KEY REFERENCES cfd_pairings(id) ON DELETE RESTRICT,
  business_id integer NOT NULL REFERENCES businesses(id),
  location_id integer NOT NULL REFERENCES locations(id),
  terminal_id integer NOT NULL REFERENCES pos_terminals(id),
  display_id integer UNIQUE REFERENCES cfd_displays(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS native_display_register ON native_display_bindings(business_id,location_id,terminal_id);
COMMIT;

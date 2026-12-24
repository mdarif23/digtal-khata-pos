-- Expiry stops new offline checkout. Only reconciliation frees outstanding units.
CREATE INDEX offline_outstanding ON offline_allocations(business_id,location_id,variant_id)
  WHERE status='active';
CREATE FUNCTION browser_held_quantity(stock integer) RETURNS double precision
LANGUAGE sql STABLE AS $$
  SELECT coalesce(sum(greatest(0,a.allocated_qty-a.consumed_qty)),0)::float8
  FROM inventory_stock s JOIN offline_allocations a USING(business_id,location_id,variant_id)
  WHERE s.id=stock AND a.status='active'
$$;
-- Inventory and reservations are also changed by imports and adjustment paths.
CREATE FUNCTION protect_store_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE held float8; assigned numeric;
BEGIN
  IF TG_OP='UPDATE' AND NEW.quantity IS NOT DISTINCT FROM OLD.quantity
    AND NEW.reserved_quantity IS NOT DISTINCT FROM OLD.reserved_quantity THEN RETURN NEW; END IF;
  SELECT remaining INTO assigned FROM store_budget WHERE business_id=OLD.business_id
    AND location_id=OLD.location_id AND variant_id=OLD.variant_id;
  held := browser_held_quantity(OLD.id);
  IF TG_OP='DELETE' THEN
    IF held>0 OR assigned>0 THEN RAISE EXCEPTION 'Reconcile offline stock before removal' USING ERRCODE='23514'; END IF;
    RETURN OLD;
  END IF;
  IF (held>0 OR assigned>0) AND coalesce(NEW.quantity,0)+1e-8 <
    held+coalesce(NEW.reserved_quantity,0)+pos_card_held_quantity(OLD.id)+stock_transfer_held_quantity(OLD.id)
    THEN RAISE EXCEPTION 'Stock is assigned to another register' USING ERRCODE='23514'; END IF;
  IF assigned>0 AND EXISTS(SELECT FROM store_runtime WHERE profile='cloud')
    AND coalesce(NEW.reserved_quantity,0)+1e-8<assigned THEN
    RAISE EXCEPTION 'Reconcile store assignment before release' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_store_stock BEFORE UPDATE OR DELETE ON inventory_stock
  FOR EACH ROW EXECUTE FUNCTION protect_store_stock();

-- A row per actual stock effect, even for writers that omit inventory_movements.
-- Revision is assigned after commit by the corresponding location publisher.
CREATE TABLE stock_effects (
  source_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id integer NOT NULL,
  location_id integer NOT NULL, variant_id integer NOT NULL, delta numeric NOT NULL,
  sale_uuid uuid, revision bigint, recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_effects_scope ON stock_effects(business_id,location_id,revision);
CREATE FUNCTION capture_stock_effect() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE change numeric;
BEGIN
  IF current_setting('ezpos.applying_stock',true)='on' THEN RETURN NULL; END IF;
  change := coalesce(NEW.quantity,0)::numeric - coalesce(OLD.quantity,0)::numeric;
  IF change<>0 AND coalesce(NEW.location_id,OLD.location_id) IS NOT NULL THEN
    INSERT INTO stock_effects(business_id,location_id,variant_id,delta,sale_uuid)
      VALUES(coalesce(NEW.business_id,OLD.business_id),coalesce(NEW.location_id,OLD.location_id),
        coalesce(NEW.variant_id,OLD.variant_id),change,nullif(current_setting('ezpos.sale_uuid',true),'')::uuid);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER capture_stock_effect AFTER INSERT OR UPDATE OF quantity OR DELETE ON inventory_stock
  FOR EACH ROW EXECUTE FUNCTION capture_stock_effect();

-- The cloud keeps the acknowledged projection and one immutable, retryable successor.
CREATE TABLE stock_publication (
  business_id integer, location_id integer, generation integer NOT NULL,
  revision bigint NOT NULL DEFAULT 0, acknowledged bigint NOT NULL DEFAULT 0,
  base jsonb NOT NULL DEFAULT '{}', candidate jsonb, manifest jsonb, request_id uuid,
  PRIMARY KEY(business_id,location_id)
);
CREATE TABLE stock_pages (
  business_id integer, location_id integer, revision bigint, page integer,
  contents jsonb NOT NULL, PRIMARY KEY(business_id,location_id,revision,page)
);
CREATE TABLE store_revision (
  business_id integer, location_id integer, generation integer, stream text,
  revision bigint NOT NULL DEFAULT 0, repair boolean NOT NULL DEFAULT false,
  PRIMARY KEY(business_id,location_id,generation,stream)
);
CREATE TABLE stock_stage (
  business_id integer, location_id integer, generation integer, stream text,
  request_id uuid NOT NULL, local_seq bigint NOT NULL, manifest jsonb,
  PRIMARY KEY(business_id,location_id,generation,stream)
);
CREATE TABLE stock_baseline (
  business_id integer, location_id integer, variant_id integer,
  physical numeric NOT NULL, assigned numeric(18,3) NOT NULL,
  PRIMARY KEY(business_id,location_id,variant_id)
);
CREATE TABLE confirmed_effects (
  source_id uuid PRIMARY KEY, business_id integer NOT NULL, location_id integer NOT NULL,
  variant_id integer NOT NULL, sale_uuid uuid, delta numeric NOT NULL, revision bigint NOT NULL
);
CREATE INDEX confirmed_effects_sale ON confirmed_effects(sale_uuid);
CREATE VIEW store_stock_position AS
  SELECT b.*,coalesce(e.pending,0) AS pending,
    greatest(0,least(b.physical,b.assigned)+coalesce(e.pending,0)) AS available_before_holds
  FROM stock_baseline b LEFT JOIN (
    SELECT business_id,location_id,variant_id,sum(delta) pending FROM stock_effects
    WHERE revision IS NULL GROUP BY 1,2,3
  ) e USING(business_id,location_id,variant_id);

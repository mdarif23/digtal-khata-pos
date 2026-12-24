-- Use one routing rule at publication and again on dispatch, including retries.
CREATE FUNCTION webhook_site_stock_allowed(b int, site_id int, loc int, variant int)
RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
 SELECT EXISTS (
   SELECT 1
   FROM integrations i
   JOIN locations l ON l.business_id=i.business_id AND l.id=loc AND l.status='active'
   JOIN product_variants v ON v.business_id=i.business_id AND v.id=variant
   JOIN products pr ON pr.business_id=v.business_id AND pr.id=v.product_id
   LEFT JOIN channel_policies p ON p.integration_id=i.id AND p.business_id=i.business_id
   WHERE i.id=site_id AND i.business_id=b AND i.status='connected'
     AND ((i.location_id=loc AND (p.location_id IS NULL OR p.location_id=loc))
       OR (i.platform='custom_storefront' AND p.location_id=i.location_id
           AND (p.checkout->'branches') @> jsonb_build_array(loc)))
     AND pr.product_type='physical' AND pr.tracking_type IS DISTINCT FROM 'serial'
     AND (p.product_ids IS NULL OR pr.id=ANY(p.product_ids))
     AND NOT EXISTS (SELECT 1 FROM bom_components bc WHERE bc.business_id=b AND bc.parent_variant_id=variant)
 );
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION webhook_publish(b int,topic text,details jsonb, sale int DEFAULT NULL,loc int DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE site int; identity_key text:='evt_'||gen_random_uuid(); stamp timestamptz:=clock_timestamp();
BEGIN
 IF sale IS NOT NULL THEN
  SELECT s.integration_id,s.location_id INTO site,loc FROM sales s WHERE s.id=sale AND s.business_id=b;
  IF NOT FOUND THEN RETURN; END IF;
  details:=details||jsonb_build_object('orderId',sale);
 END IF;
 INSERT INTO webhook_deliveries(business_id,endpoint_id,event,payload,created_at)
 SELECT b,e.id,topic,details||jsonb_build_object('__event',jsonb_build_object('id',identity_key,'site',coalesce(e.integration_id,site),'version',null)),stamp
 FROM webhook_endpoints e
 LEFT JOIN integrations i ON i.id=e.integration_id AND i.business_id=e.business_id AND i.status='connected'
 WHERE e.business_id=b AND e.status='active' AND e.environment='live' AND topic=ANY(e.events)
 AND (e.location_id IS NULL OR e.location_id=loc)
 AND (e.integration_id IS NULL OR i.id=site OR
      (topic='inventory.updated' AND webhook_site_stock_allowed(b,i.id,loc,(details->>'variantId')::int)))
 ORDER BY e.id;
END $$;
--> statement-breakpoint
-- Card and transfer reservations affect sellable stock separately from online holds.
-- Resolve the final online availability after commit using the normal storefront logic.
CREATE FUNCTION webhook_stock_hold_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b int; previous_id int; current_id int; item record;
BEGIN
 b:=CASE WHEN TG_OP='DELETE' THEN OLD.business_id ELSE NEW.business_id END;
 IF TG_TABLE_NAME='pos_card_stock_holds' THEN
   IF TG_OP<>'INSERT' THEN previous_id:=OLD.stock_id; END IF;
   IF TG_OP<>'DELETE' THEN current_id:=NEW.stock_id; END IF;
 ELSE
   IF TG_OP<>'INSERT' AND OLD.quantity_reserved>0 THEN previous_id:=OLD.reserved_stock_id; END IF;
   IF TG_OP<>'DELETE' AND NEW.quantity_reserved>0 THEN current_id:=NEW.reserved_stock_id; END IF;
 END IF;
 IF (previous_id IS NULL AND current_id IS NULL) OR NOT EXISTS (
   SELECT 1 FROM webhook_endpoints WHERE business_id=b AND status='active'
   AND environment='live' AND 'inventory.updated'=ANY(events)
 ) THEN RETURN NULL; END IF;
 FOR item IN SELECT location_id,variant_id FROM inventory_stock
   WHERE business_id=b AND id IN (previous_id,current_id) ORDER BY id
 LOOP
   PERFORM webhook_publish(b,'inventory.updated',jsonb_build_object(
      'variantId',item.variant_id,'locationId',item.location_id),NULL,item.location_id);
 END LOOP;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER webhook_card_hold AFTER INSERT OR DELETE OR UPDATE OF stock_id,quantity,expires_at
 ON pos_card_stock_holds FOR EACH ROW EXECUTE FUNCTION webhook_stock_hold_changed();
--> statement-breakpoint
CREATE TRIGGER webhook_transfer_hold AFTER INSERT OR DELETE OR UPDATE OF reserved_stock_id,quantity_reserved
 ON stock_transfer_items FOR EACH ROW EXECUTE FUNCTION webhook_stock_hold_changed();

CREATE INDEX webhook_subscriber_lookup ON webhook_endpoints(business_id) WHERE status='active';
--> statement-breakpoint
CREATE FUNCTION webhook_publish(b int,topic text,details jsonb, sale int DEFAULT NULL,loc int DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
 LEFT JOIN channel_policies p ON p.integration_id=i.id
 WHERE e.business_id=b AND e.status='active' AND e.environment='live' AND topic=ANY(e.events)
 AND (e.location_id IS NULL OR e.location_id=loc)
 AND (e.integration_id IS NULL OR i.id=site OR
 (topic='inventory.updated' AND i.location_id=loc AND EXISTS (
 SELECT 1 FROM product_variants v JOIN products pr ON pr.id=v.product_id AND pr.business_id=v.business_id
 WHERE v.business_id=b AND v.id=(details->>'variantId')::int AND pr.product_type='physical'
 AND pr.tracking_type IS DISTINCT FROM 'serial' AND (p.product_ids IS NULL OR pr.id=ANY(p.product_ids)))))
 ORDER BY e.id;
END $$;
--> statement-breakpoint
CREATE FUNCTION webhook_changes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b int:=NEW.business_id; obj jsonb; topic text; qty numeric; prior numeric; minimum_qty numeric; sale int;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM webhook_endpoints WHERE business_id=b AND status='active' AND environment='live') THEN RETURN NEW; END IF;
 CASE TG_TABLE_NAME
 WHEN 'inventory_stock' THEN
  qty:=NEW.quantity-NEW.reserved_quantity;
  prior:=coalesce(OLD.quantity-OLD.reserved_quantity,0);
  IF qty IS DISTINCT FROM prior THEN
   obj:=jsonb_build_object('variantId',NEW.variant_id,'locationId',NEW.location_id);
   PERFORM webhook_publish(b,'inventory.updated',obj,NULL,NEW.location_id);
   SELECT alert_quantity INTO minimum_qty FROM product_variants WHERE id=NEW.variant_id AND business_id=b;
   IF prior>0 AND qty<=0 THEN PERFORM webhook_publish(b,'inventory.out_of_stock',obj);
   ELSIF prior<=0 AND qty>0 THEN PERFORM webhook_publish(b,'inventory.restocked',obj);
   ELSIF prior>minimum_qty AND qty<=minimum_qty THEN PERFORM webhook_publish(b,'inventory.low',obj); END IF;
  END IF;
 WHEN 'inventory_reservations' THEN
  IF NEW.status IN ('active','released') AND NEW.status IS DISTINCT FROM OLD.status THEN
   PERFORM webhook_publish(b,CASE WHEN NEW.status='released' THEN 'inventory.released' ELSE 'inventory.reserved' END,
    jsonb_build_object('variantId',NEW.variant_id,'locationId',NEW.location_id),NEW.sale_id,NEW.location_id);
  END IF;
 WHEN 'stock_transfers' THEN
  IF NEW.status='received' AND OLD.status IS DISTINCT FROM NEW.status THEN
   PERFORM webhook_publish(b,'inventory.transferred',jsonb_build_object('transferId',NEW.id,'locationId',NEW.to_location_id));
  END IF;
 WHEN 'products' THEN
  PERFORM webhook_publish(b,CASE WHEN TG_OP='INSERT' THEN 'product.created' WHEN NEW.status<>'active' AND OLD.status='active' THEN 'product.archived' ELSE 'product.updated' END,jsonb_build_object('productId',NEW.id));
 WHEN 'product_variants' THEN
  obj:=jsonb_build_object('productId',NEW.product_id,'variantId',NEW.id);
  IF TG_OP='UPDATE' AND OLD.selling_price IS DISTINCT FROM NEW.selling_price THEN
    PERFORM webhook_publish(b,'product.price.updated',obj||jsonb_build_object('price',NEW.selling_price));
  END IF;
  PERFORM webhook_publish(b,'product.variant.updated',obj);
 WHEN 'customers' THEN
  PERFORM webhook_publish(b,CASE WHEN TG_OP='INSERT' THEN 'customer.created' ELSE 'customer.updated' END,jsonb_build_object('customerId',NEW.id));
 WHEN 'integrations' THEN
  IF NEW.status IN ('connected','disconnected') AND NEW.status IS DISTINCT FROM OLD.status THEN
   PERFORM webhook_publish(b,'integration.'||NEW.status,jsonb_build_object('integrationId',NEW.id));
  END IF;
 WHEN 'integration_sync_jobs' THEN
  IF NEW.status='dead' OR (NEW.status='succeeded' AND NEW.attempts>1) THEN
   PERFORM webhook_publish(b,CASE WHEN NEW.status='dead' THEN 'integration.sync_failed' ELSE 'integration.sync_recovered' END,jsonb_build_object('integrationId',NEW.integration_id,'jobId',NEW.id));
  END IF;
 WHEN 'sales' THEN
  IF NEW.fulfillment_status IS DISTINCT FROM OLD.fulfillment_status THEN
   PERFORM webhook_publish(b,'order.updated',jsonb_build_object('status',NEW.fulfillment_status),NEW.id);
   topic:=CASE NEW.fulfillment_status WHEN 'shipped' THEN 'shipment.dispatched' WHEN 'delivered' THEN 'shipment.delivered' WHEN 'returned' THEN 'shipment.returned' END;
   IF topic IS NOT NULL THEN PERFORM webhook_publish(b,topic,'{}',NEW.id); END IF;
  END IF;
  IF NEW.status='completed' AND OLD.status IS DISTINCT FROM NEW.status THEN PERFORM webhook_publish(b,'order.completed','{}',NEW.id); END IF;
 WHEN 'sale_order_events' THEN
  topic:=CASE NEW.event_type WHEN 'confirmed' THEN 'order.confirmed' WHEN 'website_return_requested' THEN 'return.requested'
   WHEN 'capture_review' THEN 'payment.review_required' WHEN 'delivery_failed' THEN 'shipment.failed'
   WHEN 'package_added' THEN 'fulfillment.created' WHEN 'package_updated' THEN 'fulfillment.updated' WHEN 'package_removed' THEN 'fulfillment.cancelled' END;
  IF topic IS NOT NULL THEN PERFORM webhook_publish(b,topic,'{}',NEW.sale_id); END IF;
 WHEN 'sale_shipments' THEN
  IF TG_OP='INSERT' THEN PERFORM webhook_publish(b,'shipment.created',jsonb_build_object('shipmentId',NEW.id),NEW.sale_id); END IF;
  IF NEW.courier_status='partial_delivered' AND OLD.courier_status IS DISTINCT FROM NEW.courier_status THEN
   PERFORM webhook_publish(b,'order.partially_delivered',jsonb_build_object('shipmentId',NEW.id),NEW.sale_id);
  END IF;
 WHEN 'online_order_payments' THEN
  PERFORM webhook_publish(b,'payment.initiated',jsonb_build_object('amount',NEW.amount),NEW.sale_id);
 WHEN 'sale_payments' THEN
  IF NEW.amount>0 AND NEW.sale_id IS NOT NULL THEN PERFORM webhook_publish(b,'payment.succeeded',jsonb_build_object('paymentId',NEW.id,'amount',NEW.amount),NEW.sale_id); END IF;
 WHEN 'sale_refunds' THEN
  PERFORM webhook_publish(b,'refund.created',jsonb_build_object('refundId',NEW.id,'amount',NEW.refund_total),NEW.sale_id);
 WHEN 'sale_refund_allocations' THEN
  IF NEW.kind='electronic' AND NEW.status IN ('completed','needs_review') AND NEW.status IS DISTINCT FROM OLD.status THEN
   SELECT sale_id INTO sale FROM sale_refunds WHERE id=NEW.refund_id AND business_id=b;
   obj:=jsonb_build_object('refundId',NEW.refund_id,'allocationId',NEW.id,'amount',NEW.amount);
   PERFORM webhook_publish(b,CASE WHEN NEW.status='completed' THEN 'payment.refunded' ELSE 'refund.review_required' END,obj,sale);
   IF NEW.status='completed' AND NOT EXISTS (SELECT 1 FROM sale_refund_allocations WHERE refund_id=NEW.refund_id AND business_id=b AND kind='electronic' AND status<>'completed') THEN
    PERFORM webhook_publish(b,'refund.completed',jsonb_build_object('refundId',NEW.refund_id),sale);
   END IF;
  END IF;
 WHEN 'channel_exchange_requests' THEN
  topic:=CASE NEW.status WHEN 'requested' THEN 'exchange.requested' WHEN 'exchanged' THEN 'exchange.completed' WHEN 'declined' THEN 'exchange.rejected' END;
  IF topic IS NOT NULL AND NEW.status IS DISTINCT FROM OLD.status THEN PERFORM webhook_publish(b,topic,jsonb_build_object('exchangeId',NEW.id),NEW.sale_id); END IF;
 END CASE;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF quantity,reserved_quantity ON inventory_stock FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF status ON inventory_reservations FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER UPDATE OF status ON stock_transfers FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF name,description,status,category_id,brand_id ON products FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF sku,status,selling_price ON product_variants FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF name,email,phone,address ON customers FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF status ON integrations FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER UPDATE OF status ON integration_sync_jobs FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER UPDATE OF status,fulfillment_status ON sales FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT ON sale_order_events FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF courier_status ON sale_shipments FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT ON online_order_payments FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT ON sale_payments FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT ON sale_refunds FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER UPDATE OF status ON sale_refund_allocations FOR EACH ROW EXECUTE FUNCTION webhook_changes();
CREATE TRIGGER webhook_changed AFTER INSERT OR UPDATE OF status ON channel_exchange_requests FOR EACH ROW EXECUTE FUNCTION webhook_changes();

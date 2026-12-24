ALTER TABLE storefront_delivery_zones ADD COLUMN branch_id integer REFERENCES locations(id),
 ADD COLUMN remote_fee numeric(10,2) NOT NULL DEFAULT 0 CHECK(remote_fee>=0);
--> statement-breakpoint
CREATE TABLE storefront_notices (
 id serial PRIMARY KEY, business_id int NOT NULL, sale_id int NOT NULL, kind text NOT NULL,
 channel text NOT NULL, locale text NOT NULL, occurrence int NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(), handled_at timestamptz, outcome text, attempts int DEFAULT 0 NOT NULL,
 FOREIGN KEY(sale_id,business_id) REFERENCES sales(id,business_id) ON DELETE CASCADE,
 UNIQUE(sale_id,kind,channel,occurrence)
);
--> statement-breakpoint
CREATE UNIQUE INDEX storefront_notice_delivery ON comm_messages(entity_id) WHERE entity_type='storefront_notice';
--> statement-breakpoint
CREATE FUNCTION storefront_notice_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; n int:=0;
BEGIN
 IF TG_TABLE_NAME='sale_order_events' THEN
  k:=NEW.event_type;
  IF k='courier_status_updated' AND NEW.new_status IN ('cancelled','partial_delivered','failed') THEN k:='delivery_failed'; END IF;
  IF k NOT IN ('confirmed','ready_for_pickup','shipped','delivered','delivery_failed','cancelled','picked_up','payment_recorded') THEN RETURN NEW; END IF;
  IF k='delivery_failed' THEN SELECT coalesce(max(id),0) INTO n FROM sale_order_events WHERE sale_id=NEW.sale_id AND event_type='reattempt'; END IF;
 ELSIF TG_TABLE_NAME='sale_refunds' THEN k:='refund'; n:=NEW.id;
 ELSE
  IF NEW.status=OLD.status OR NEW.status='pending' THEN RETURN NEW; END IF;
  k:='payment_'||NEW.status;
 END IF;
 INSERT INTO storefront_notices(business_id,sale_id,kind,channel,locale,occurrence)
 SELECT s.business_id,s.id,k,ch,coalesce(m.config->>'serviceLanguage','en'),n FROM sales s
 JOIN storefront_payment_methods m ON m.storefront_id=s.origin_storefront_id AND m.method='cod'
 CROSS JOIN LATERAL jsonb_array_elements_text(m.config->'serviceChannels') ch
 WHERE s.id=NEW.sale_id AND ch IN ('sms','whatsapp','email')
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER storefront_progress AFTER INSERT ON sale_order_events FOR EACH ROW EXECUTE FUNCTION storefront_notice_event();
--> statement-breakpoint
CREATE TRIGGER storefront_refund AFTER INSERT ON sale_refunds FOR EACH ROW EXECUTE FUNCTION storefront_notice_event();
--> statement-breakpoint
CREATE TRIGGER storefront_payment AFTER UPDATE OF status ON online_order_payments FOR EACH ROW EXECUTE FUNCTION storefront_notice_event();
--> statement-breakpoint
CREATE TABLE storefront_statements (
 id serial PRIMARY KEY, business_id int NOT NULL REFERENCES businesses(id), provider text NOT NULL,
 reference text NOT NULL, invoice text NOT NULL, sale_id int, collected numeric(14,2) NOT NULL, charges numeric(14,2) NOT NULL,
 returned numeric(14,2) NOT NULL, paid numeric(14,2) NOT NULL, evidence text NOT NULL, state text NOT NULL,
 actor_id int NOT NULL REFERENCES users(id), created_at timestamptz DEFAULT now() NOT NULL,
 FOREIGN KEY(sale_id,business_id) REFERENCES sales(id,business_id) ON DELETE CASCADE, UNIQUE(business_id,provider,reference,invoice)
);

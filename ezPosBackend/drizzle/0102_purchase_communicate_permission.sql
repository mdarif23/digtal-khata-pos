-- 0102: Purchase Order Communication — Phase P2 (WhatsApp Click-to-Chat).
--
-- Adds the single new permission key for the feature,
-- `purchases.communicate`: sending a purchase order to a supplier and
-- recording communication evidence. Downloading/printing the PO document
-- stays `purchases.view` (read-only); supplier-response updates later reuse
-- `purchases.edit` (same gravity as outstanding-resolution).
--
-- Backfill by the 0099 analogy: every role that already holds
-- `purchases.edit` (managers in the default templates) may send POs to
-- suppliers — communication is an operational purchase action, not a
-- financial one. The owner holds the wildcard. ensureRbacSeed() inserts the
-- catalog key on fresh databases at startup; the INSERT here is idempotent.
--
-- Rollback:
--   DELETE FROM "role_permissions" WHERE "permission_id" IN
--     (SELECT "id" FROM "permissions" WHERE "key" = 'purchases.communicate');
--   DELETE FROM "permissions" WHERE "key" = 'purchases.communicate';

INSERT INTO
    "permissions" ("key", "module", "description")
VALUES
    ('purchases.communicate', 'purchases', 'Send purchase orders to suppliers (WhatsApp, email) and record the communication history')
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
INSERT INTO
    "role_permissions" ("role_id", "permission_id")
SELECT
    rp.role_id,
    p.id
FROM
    "role_permissions" rp
    JOIN "permissions" base ON base.key = 'purchases.edit'
    JOIN "permissions" p ON p.key = 'purchases.communicate'
WHERE
    rp.permission_id = base.id
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

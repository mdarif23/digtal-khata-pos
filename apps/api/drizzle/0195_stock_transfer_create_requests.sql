ALTER TABLE stock_transfers ADD COLUMN request_id uuid, ADD COLUMN request_hash varchar(64),
  ADD CONSTRAINT stock_transfers_create_request_uq UNIQUE (business_id, request_id);
--> statement-breakpoint
INSERT INTO permissions (key, module, description)
VALUES ('inventory.transfer_approve', 'inventory', 'Approve and reserve stock for branch transfers')
ON CONFLICT (key) DO NOTHING;
--> statement-breakpoint
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, approved.id
FROM roles r
JOIN permissions transfer ON transfer.key = 'inventory.transfer'
JOIN role_permissions existing ON existing.role_id = r.id AND existing.permission_id = transfer.id
JOIN permissions approved ON approved.key = 'inventory.transfer_approve'
WHERE r.is_system AND r.slug = 'manager'
ON CONFLICT DO NOTHING;

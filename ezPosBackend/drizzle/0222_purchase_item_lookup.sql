-- Both the receiving summary and cancellation check look up lines by purchase.
CREATE INDEX purchase_items_purchase_business_idx ON purchase_items (purchase_id, business_id);

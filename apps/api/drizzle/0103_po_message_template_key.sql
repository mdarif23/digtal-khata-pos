-- 0103: Purchase Order Communication — default message templates.
--
-- Migration 0069 locked comm_templates.template_key to a fixed list.
-- Two keys have since been added in code without extending the DB check:
--   - 'product_arrived' (Demand Tracker phase 4): customizing it in the
--     Comms settings has silently failed with 23514 ever since (latent bug).
--   - 'purchase_order' (this change): the business's default PO message,
--     Bangla-first, one row per channel, saved from the compose dialogs or
--     the Comms settings page.
-- Same drop-and-recreate pattern 0096 used for the promotions kind check.
--
-- Rollback:
--   ALTER TABLE "comm_templates" DROP CONSTRAINT "comm_templates_key_check";
--   ALTER TABLE "comm_templates" ADD CONSTRAINT "comm_templates_key_check"
--     CHECK ("template_key" IN ('sale_receipt','due_reminder','payment_received','custom'));

ALTER TABLE "comm_templates" DROP CONSTRAINT "comm_templates_key_check";--> statement-breakpoint
ALTER TABLE "comm_templates" ADD CONSTRAINT "comm_templates_key_check"
  CHECK ("template_key" IN ('sale_receipt', 'due_reminder', 'payment_received', 'custom', 'product_arrived', 'purchase_order'));

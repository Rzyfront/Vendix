-- QUI-761 — KDS: terminal state for kitchen tickets (and their items) whose
-- business day ended without being delivered (swept by KitchenTicketExpiryJob).
--
-- DATA IMPACT:
--   Tables affected: none (enum types kitchen_ticket_state_enum and
--     kitchen_ticket_item_state_enum only)
--   Expected row changes: none. No INSERT/UPDATE/DELETE, no backfill.
--   Destructive: none
--   Idempotency: ADD VALUE IF NOT EXISTS (re-running it is a no-op)
--
-- ALTER TYPE ... ADD VALUE cannot be used in the same transaction that adds
-- it, so this migration only adds the values; nothing here uses them.
ALTER TYPE "kitchen_ticket_state_enum" ADD VALUE IF NOT EXISTS 'expired';
ALTER TYPE "kitchen_ticket_item_state_enum" ADD VALUE IF NOT EXISTS 'expired';

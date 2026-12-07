-- QUI-1132 · Media header (image, video or document) of a WhatsApp template:
-- the file Vendix keeps in S3 to send it with every message.
--
-- DATA IMPACT:
-- Tables affected: crm_message_templates (one new nullable column)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD COLUMN IF NOT EXISTS

ALTER TABLE "crm_message_templates" ADD COLUMN IF NOT EXISTS "header_media" JSONB;

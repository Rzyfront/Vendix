-- QUI-1406 · Addi en el catálogo de métodos de pago de la plataforma.
-- DATA IMPACT:
-- Tables affected: system_payment_methods
-- Expected row changes: +1 row (name = 'addi'), only if it does not exist
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ON CONFLICT (name) DO NOTHING
-- It is born with is_active = false: no store sees it until the platform turns it
-- on, once the integration is tried with real Addi test keys.
INSERT INTO "system_payment_methods" (
  "name", "display_name", "description", "type", "provider",
  "is_active", "requires_config", "default_config",
  "supported_currencies", "processing_mode", "dian_code"
) VALUES (
  'addi',
  'Addi (compra ahora, paga después)',
  'El cliente paga a cuotas con Addi y la tienda recibe la venta completa.',
  'addi',
  'addi',
  false,
  true,
  '{"environment": "SANDBOX"}'::jsonb,
  ARRAY['COP'],
  'ONLINE',
  '1'
) ON CONFLICT ("name") DO NOTHING;

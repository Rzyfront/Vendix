-- QUI-1196 · Notificaciones por flujo: tipos de aviso nuevos para el catálogo
-- mínimo del ticket (§3) que hasta hoy no se emitían. Cada flujo nace apagado
-- en las tiendas existentes (regla de oro): solo valores de enum.
--   payment_failed, out_of_stock, batch_expiring, stock_transfer_received,
--   purchase_order_created, purchase_order_received, invoice_dian_rejected,
--   cash_session_opened, cash_session_closed, cash_session_discrepancy,
--   payroll_pending, ai_balance_low.
-- DATA IMPACT:
-- Tables affected: none (enum values only)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS

ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payment_failed';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'out_of_stock';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'batch_expiring';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'stock_transfer_received';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'purchase_order_created';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'purchase_order_received';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'invoice_dian_rejected';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'cash_session_opened';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'cash_session_closed';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'cash_session_discrepancy';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'payroll_pending';
ALTER TYPE "notification_type_enum" ADD VALUE IF NOT EXISTS 'ai_balance_low';

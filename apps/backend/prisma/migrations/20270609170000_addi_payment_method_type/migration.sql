-- QUI-1406 · Recibir pagos con Addi: nuevo valor del tipo de método de pago.
-- DATA IMPACT: none. Only adds an enum value (idempotent). It lives alone in its
-- file: the value cannot be used in the transaction that adds it.
ALTER TYPE "payment_methods_type_enum" ADD VALUE IF NOT EXISTS 'addi';

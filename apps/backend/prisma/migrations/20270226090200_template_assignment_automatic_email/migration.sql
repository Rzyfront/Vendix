-- QUI-1131 · Los correos automáticos que ya existen (recordatorios,
-- confirmaciones, datos actualizados…) también pueden usar una plantilla con
-- interruptor: nuevo scope `automatic_email` de `template_assignments`.
-- DATA IMPACT:
-- Tables affected: none (enum value added to template_assignment_scope_enum)
-- Expected row changes: none
-- Destructive operations: none
-- FK/cascade risk: none
-- Idempotency: ADD VALUE IF NOT EXISTS

ALTER TYPE "template_assignment_scope_enum" ADD VALUE IF NOT EXISTS 'automatic_email';

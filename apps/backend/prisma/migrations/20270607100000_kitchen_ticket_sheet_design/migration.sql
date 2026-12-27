-- ============================================================================
-- QUI-1443 · Nueva comanda de cocina como diseño de fábrica
-- ============================================================================
-- Marca el bloque de platos con `layout: "sheet"` y sube la nota de la orden
-- antes de los platos. Solo cambia `sections`: papel, columnas y estilos quedan
-- como están. Las comandas personalizadas viven en `store_print_format_configs`
-- y en las plantillas propias: aquí no se tocan, y sin la marca siguen saliendo
-- con el diseño anterior. El código anterior ignora la marca, así que se puede
-- aplicar antes de desplegar.
--
-- DATA IMPACT:
--   Tabla:    print_templates (1 fila: is_system = true y
--             format_type = 'kitchen_ticket')
--   Columnas: definition (solo la clave `sections`), description, updated_at
--   Idempotente: volver a correrla deja los mismos valores
--   Sin CASCADE / DROP / DELETE
-- ============================================================================

UPDATE "print_templates"
SET
  "definition" = jsonb_set(
    "definition"::jsonb,
    '{sections}',
    '[
      {"id": "sec_header", "type": "header", "title": "Encabezado Comanda", "enabled": true, "order": 1},
      {"id": "sec_table_info", "type": "table_info", "title": "Mesa, Mesero y Turno", "enabled": true, "order": 2},
      {"id": "sec_notes", "type": "custom_notes", "title": "Observaciones de Cocina", "enabled": true, "order": 3},
      {"id": "sec_items", "type": "kitchen_items", "title": "Platos y Modificadores", "enabled": true, "order": 4, "show_sku": false, "layout": "sheet"}
    ]'::jsonb
  ),
  "description" = 'Comanda para cocina o barra: mesa en grande, nota de la orden y cada plato en su bloque',
  "updated_at" = CURRENT_TIMESTAMP
WHERE "is_system" IS TRUE
  AND "format_type" = 'kitchen_ticket';

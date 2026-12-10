-- =====================================================
-- pos-venta-completada R5: impresión automática APAGADA en el ticket POS y la
-- factura electrónica POS de todas las tiendas (pedido explícito de Rafael,
-- 9-dic: «por default imprimir ticket pos o factura electrónica tengan el flag
-- apagado todas las tiendas»).
-- =====================================================
-- DATA IMPACT:
-- - Tabla afectada 1: print_templates. Solo filas con format_type IN
--   ('pos_sale_ticket', 'pos_electronic_invoice') —plantillas de sistema,
--   de organización y de tienda (personalizadas)— cuyo definition->'paper'
--   es un objeto y cuyo paper.auto_print NO es ya false. Cambio: solo la llave
--   paper.auto_print pasa a false (jsonb_set); el resto del JSON queda igual.
-- - Tabla afectada 2: store_print_format_configs. Mismo filtro de format_type
--   sobre overrides->'paper' (formato personalizado de cada tienda). Filas con
--   overrides NULL o sin paper no se tocan: heredan de la plantilla (tabla 1)
--   y la lectura de la app ya trata «ausente» como apagado para estos tipos.
-- - Conteo esperado: a lo sumo 1 fila por tienda y tipo en
--   store_print_format_configs (@@unique store_id+format_type) más las
--   plantillas de esos dos tipos; 0 en una segunda ejecución.
-- - Otros tipos de formato (cocina, despacho, etc.) y su
--   auto_print_after_pos_sale: NO se tocan.
-- - Operaciones destructivas: NINGUNA. Sin DELETE / TRUNCATE / DROP / ALTER /
--   CASCADE. Sin FKs implicadas (solo UPDATE de una columna jsonb).
-- - Idempotencia: el WHERE excluye las filas que ya tienen auto_print = false.
-- - Reversible: el comercio vuelve a encenderlo en Configuración → Formatos de
--   impresión → Papel → «Impresión automática» (la FE POS además exige la
--   emisión automática en mostrador).
-- - Aprobación: pedido textual de Rafael en el encargo pos-venta-completada (R5 b).
--   Tomar snapshot de producción antes del deploy.
-- =====================================================

UPDATE print_templates
SET definition = jsonb_set(definition::jsonb, '{paper,auto_print}', 'false'::jsonb, true),
    updated_at = NOW()
WHERE format_type IN ('pos_sale_ticket', 'pos_electronic_invoice')
  AND jsonb_typeof(definition::jsonb -> 'paper') = 'object'
  AND (definition::jsonb -> 'paper' -> 'auto_print') IS DISTINCT FROM 'false'::jsonb;

UPDATE store_print_format_configs
SET overrides = jsonb_set(overrides::jsonb, '{paper,auto_print}', 'false'::jsonb, true),
    updated_at = NOW()
WHERE format_type IN ('pos_sale_ticket', 'pos_electronic_invoice')
  AND overrides IS NOT NULL
  AND jsonb_typeof(overrides::jsonb -> 'paper') = 'object'
  AND (overrides::jsonb -> 'paper' -> 'auto_print') IS DISTINCT FROM 'false'::jsonb;

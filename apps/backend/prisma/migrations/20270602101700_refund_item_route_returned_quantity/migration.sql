-- QUI-1376 — cuántas unidades de esta línea reembolsada ya habían vuelto con la
-- ruta de despacho. NULL = reembolso anterior a esta columna, o línea sin nada
-- que hubiera vuelto con una ruta.
-- DATA IMPACT: ninguno. Columna nueva, opcional y sin valor por defecto; no
-- toca filas existentes.
ALTER TABLE "refund_items" ADD COLUMN IF NOT EXISTS "route_returned_quantity" INTEGER;

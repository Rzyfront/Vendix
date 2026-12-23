-- QUI-1365 — Productos cuyo «disponible» quedó descuadrado por la sobreventa.
--
-- SOLO LECTURA: corre dentro de una transacción READ ONLY y termina en ROLLBACK.
-- No forma parte del deploy ni de las migraciones. Ejecutarla en producción y,
-- sobre todo, corregir lo que encuentre requiere la aprobación de Rafael.
--
-- Qué lista: saldos donde  disponible guardado <> físico − reservas activas.
--   unidades_de_mas > 0  el panel muestra más disponible del real.
--   unidades_de_mas < 0  muestra menos del real.
--
-- Qué NO detecta (ahí el físico y el disponible están mal, pero coinciden entre sí):
--   1. Remisiones del mismo producto entregadas a la vez antes de esta corrección:
--      salieron todas, pero se descontó una sola. Se ve comparando el físico con
--      la suma de `inventory_transactions.quantity_change` del producto; esa suma
--      no guarda bodega y puede diferir por otras causas, así que se revisa a mano.
--   2. Mercancía recibida o devuelta sobre un físico negativo antes de esta
--      corrección: el sistema olvidó lo que faltaba (en −10 entraban 4 y quedaba 0;
--      ahora queda −6).
--   3. Un físico recortado a 0 porque la salida era mayor que las existencias.
--   4. Reservas que siguen activas sin que su pedido las necesite: cuentan como
--      reservadas y el saldo cuadra.
--   5. Tiendas que ya apagaron la sobreventa: para incluirlas, quitar la
--      condición marcada abajo.
--
-- Los pedidos en curso pueden aparecer un instante; repetirla antes de concluir.

BEGIN TRANSACTION READ ONLY;

WITH activas AS (
  SELECT product_id, product_variant_id, location_id, SUM(quantity)::int AS reservado
  FROM stock_reservations
  WHERE status = 'active'
  GROUP BY 1, 2, 3
)
SELECT s.id AS tienda_id, s.name AS tienda, p.id AS producto_id, p.name AS producto,
       sl.product_variant_id AS variante_id, il.name AS bodega,
       sl.quantity_on_hand AS fisico,
       sl.quantity_reserved AS reservado_guardado,
       COALESCE(a.reservado, 0) AS reservado_real,
       sl.quantity_available AS disponible_guardado,
       sl.quantity_on_hand - COALESCE(a.reservado, 0) AS disponible_correcto,
       sl.quantity_available - (sl.quantity_on_hand - COALESCE(a.reservado, 0)) AS unidades_de_mas
FROM stock_levels sl
JOIN products p ON p.id = sl.product_id
JOIN stores s ON s.id = p.store_id
JOIN inventory_locations il ON il.id = sl.location_id
JOIN store_settings ss ON ss.store_id = s.id
LEFT JOIN product_variants v ON v.id = sl.product_variant_id
LEFT JOIN activas a ON a.product_id = sl.product_id
  AND a.product_variant_id IS NOT DISTINCT FROM sl.product_variant_id
  AND a.location_id = sl.location_id
WHERE ss.settings #>> '{inventory,allow_negative_stock}' = 'true' -- quitar para incluir las que la apagaron
  AND COALESCE(v.track_inventory_override, p.track_inventory, false)
  AND sl.quantity_available <> sl.quantity_on_hand - COALESCE(a.reservado, 0)
ORDER BY s.id, ABS(sl.quantity_available - (sl.quantity_on_hand - COALESCE(a.reservado, 0))) DESC;

ROLLBACK;

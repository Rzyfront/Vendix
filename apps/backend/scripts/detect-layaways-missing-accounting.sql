-- QUI-1498 — Separados con dinero recibido que no llegó a contabilidad o que no
-- dice por dónde entró.
--
-- SOLO LECTURA: corre dentro de una transacción READ ONLY y termina en ROLLBACK.
-- No forma parte del deploy ni de las migraciones. Correrla en producción y,
-- sobre todo, corregir lo que encuentre requiere la aprobación de Rafael.
--
-- Una fila por separado:
--   cuota_inicial_sin_asiento  cuota inicial recibida que no tiene asiento.
--   abonos_sin_asiento         otros abonos sin asiento.
--   sin_medio_de_pago          dinero guardado sin medio; si tiene asiento, está en Caja.
--   tienda_con_asientos        la tienda ya tenía asientos automáticos cuando recibió
--                              el dinero. En «false» la falta de asiento es normal:
--                              no llevaba contabilidad automática.
--
-- Qué NO sabe, y se revisa a mano antes de tocar nada:
--   - si el contador ya corrigió la diferencia con un asiento manual;
--   - si la tienda apagó los asientos de separados: sale con «true» en
--     tienda_con_asientos aunque la falta de asiento sea por decisión suya.
--
-- La consulta no trae nombres de clientes.

BEGIN TRANSACTION READ ONLY;

WITH recibido AS (
  SELECT lp.layaway_plan_id AS plan_id,
         lp.amount,
         COALESCE(lp.paid_at, lp.created_at) AS fecha,
         lp.store_payment_method_id IS NULL AS sin_medio,
         -- La única fila que crea el servidor junto con el separado.
         (pl.down_payment_amount > 0
           AND lp.id = (SELECT MIN(x.id) FROM layaway_payments x
                         WHERE x.layaway_plan_id = pl.id)) AS es_cuota_inicial,
         NOT EXISTS (
           SELECT 1 FROM accounting_entries ae
            WHERE ae.organization_id = s.organization_id
              AND ae.source_type = 'layaway.payment'
              AND ae.source_id = lp.id
              AND ae.status = 'posted'
         ) AS sin_asiento
    FROM layaway_payments lp
    JOIN layaway_plans pl ON pl.id = lp.layaway_plan_id
    JOIN stores s ON s.id = pl.store_id
   WHERE lp.state = 'succeeded'
     AND lp.amount > 0
), resumen AS (
  SELECT plan_id,
         MIN(fecha) AS primer_pago,
         COALESCE(SUM(amount) FILTER (WHERE sin_asiento AND es_cuota_inicial), 0) AS cuota_inicial_sin_asiento,
         COALESCE(SUM(amount) FILTER (WHERE sin_asiento AND NOT es_cuota_inicial), 0) AS abonos_sin_asiento,
         COALESCE(SUM(amount) FILTER (WHERE sin_medio), 0) AS sin_medio_de_pago
    FROM recibido
   GROUP BY plan_id
)
SELECT s.id AS tienda_id,
       s.name AS tienda,
       pl.id AS separado_id,
       pl.plan_number AS separado,
       pl.state::text AS estado,
       r.primer_pago,
       pl.total_amount AS total,
       pl.paid_amount AS recibido,
       r.cuota_inicial_sin_asiento,
       r.abonos_sin_asiento,
       r.sin_medio_de_pago,
       EXISTS (
         SELECT 1 FROM accounting_entries ae
          WHERE ae.organization_id = s.organization_id
            AND ae.store_id = s.id
            AND ae.source_type IS NOT NULL
            AND ae.created_at <= r.primer_pago
       ) AS tienda_con_asientos
  FROM resumen r
  JOIN layaway_plans pl ON pl.id = r.plan_id
  JOIN stores s ON s.id = pl.store_id
 WHERE r.cuota_inicial_sin_asiento > 0
    OR r.abonos_sin_asiento > 0
    OR r.sin_medio_de_pago > 0
 ORDER BY tienda_con_asientos DESC, s.id, pl.id;

ROLLBACK;

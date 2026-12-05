-- QUI-1151 — Reservas que siguen activas aunque su orden ya está cancelada.
--
-- NO forma parte del deploy ni de las migraciones. El código (booking-occupancy.util.ts)
-- ya deja de contarlas como ocupadas en toda la disponibilidad desde que se despliega,
-- sin tocar datos. Este script solo pone su estado al día para que la agenda no las
-- muestre como pendientes/confirmadas.
--
-- DATA IMPACT:
--   bookings              -> status 'pending'/'confirmed' -> 'cancelled' (+ línea en internal_notes)
--                            SOLO reservas cuya orden está 'cancelled' y SIN movimientos de anticipo
--                            (service_deposits): esas se liquidan desde Reservas, igual que la cascada.
--   service_allocations   -> estados activos -> 'cancelled' de esas mismas reservas.
--   service_plan_departures.seats_sold -> se devuelven los cupos (pax) de las reservas de plan.
--   Conteo esperado: el que devuelva el PASO 1. Idempotente: una segunda corrida no encuentra filas.
--
-- Requisitos (CLAUDE.md §6.3): aprobación explícita de Rafael + snapshot de prod antes del PASO 2.
-- Sin CASCADE, sin TRUNCATE, sin DELETE. Todo UPDATE lleva WHERE.

-- ============================================================================
-- PASO 1 — Solo lectura: cuántas reservas afectaría (por tienda) y cuántas quedan
--          fuera por tener anticipo (esas se resuelven desde Reservas).
-- ============================================================================
SELECT b.store_id,
       COUNT(*) FILTER (WHERE d.booking_id IS NULL)     AS a_cancelar,
       COUNT(*) FILTER (WHERE d.booking_id IS NOT NULL) AS con_anticipo_no_se_tocan,
       MIN(b.date)                                      AS desde,
       MAX(b.date)                                      AS hasta
  FROM bookings b
  JOIN orders o ON o.id = b.order_id
  LEFT JOIN (SELECT DISTINCT store_id, booking_id FROM service_deposits WHERE booking_id IS NOT NULL) d
         ON d.store_id = b.store_id AND d.booking_id = b.id
 WHERE o.state = 'cancelled'
   AND b.status IN ('pending', 'confirmed')
 GROUP BY b.store_id
 ORDER BY a_cancelar DESC;

-- ============================================================================
-- PASO 2 — Corrección (solo con aprobación y snapshot). Descomentar para ejecutar.
-- ============================================================================
-- BEGIN;
--
-- CREATE TEMP TABLE qui1151_targets (id INT, store_id INT, departure_id INT, pax INT) ON COMMIT DROP;
--
-- -- Reservas: se reclaman con el mismo WHERE de estado (idempotente) y se cancelan
-- -- dejando constancia, como la cascada de la orden. Solo las reclamadas siguen.
-- WITH claimed AS (
--   UPDATE bookings b
--      SET status = 'cancelled',
--          internal_notes = CONCAT_WS(E'\n', NULLIF(RTRIM(b.internal_notes), ''),
--                                     'Cancelada con la orden ' || o.order_number
--                                     || '. Motivo: corrección QUI-1151 (la orden ya estaba cancelada)'),
--          updated_at = NOW()
--     FROM orders o
--    WHERE o.id = b.order_id
--      AND o.state = 'cancelled'
--      AND b.status IN ('pending', 'confirmed')
--      AND NOT EXISTS (
--            SELECT 1 FROM service_deposits sd
--             WHERE sd.store_id = b.store_id AND sd.booking_id = b.id)
--   RETURNING b.id, b.store_id, b.departure_id,
--             COALESCE(b.pax_adults, 0) + COALESCE(b.pax_children, 0) AS pax
-- )
-- INSERT INTO qui1151_targets SELECT id, store_id, departure_id, pax FROM claimed;
--
-- -- Asignaciones de estación/profesional de esas reservas (releaseBooking(..., 'cancelled')).
-- UPDATE service_allocations sa
--    SET state = 'cancelled', expires_at = NULL, updated_at = NOW()
--   FROM qui1151_targets t
--  WHERE sa.store_id = t.store_id
--    AND sa.booking_id = t.id
--    AND sa.state IN ('held', 'payment_pending', 'confirmed', 'in_service');
--
-- -- Cupos de plan (salidas): mismo GREATEST(..., 0) que releasePlanSeatsInTx.
-- UPDATE service_plan_departures dep
--    SET seats_sold = GREATEST(dep.seats_sold - s.pax, 0), updated_at = NOW()
--   FROM (SELECT departure_id, SUM(pax) AS pax
--           FROM qui1151_targets
--          WHERE departure_id IS NOT NULL AND pax > 0
--          GROUP BY departure_id) s
--  WHERE dep.id = s.departure_id;
--
-- -- Resumen antes de confirmar: reservas canceladas por tienda.
-- SELECT store_id, COUNT(*) AS canceladas FROM qui1151_targets GROUP BY store_id;
--
-- COMMIT;

-- QUI-1151 — Reservas que siguen activas aunque su orden ya está cancelada.
--
-- NO forma parte del deploy ni de las migraciones. El código (booking-occupancy.util.ts)
-- ya deja de contarlas como ocupadas en toda la disponibilidad desde que se despliega,
-- y libera al vuelo la asignación de estación que estorbe al agendar
-- (ServiceAllocationCoordinator.releaseNonOccupyingAllocations). Este script solo pone
-- los datos al día para que la agenda no las muestre como pendientes/confirmadas.
--
-- DATA IMPACT:
--   bookings              -> status 'pending'/'confirmed' -> 'cancelled' (+ línea en internal_notes)
--                            SOLO reservas cuya orden está 'cancelled' y SIN movimientos de anticipo
--                            (service_deposits): esas se liquidan desde Reservas, igual que la cascada.
--                            Las reservas en curso (arriving/in_progress/attending) NO se tocan: se
--                            cuentan en el PASO 1 para revisarlas a mano.
--   service_allocations   -> estados activos -> 'cancelled' cuando su reserva está cancelada (las de
--                            arriba y las huérfanas de antes), o -> 'released' cuando la reserva se
--                            conserva por anticipo pero su orden está cancelada (igual que la cascada).
--                            Las asignaciones de atenciones sin reserva (booking_id NULL) no se tocan.
--   service_plan_departures.seats_sold -> se devuelven los cupos (pax) de las reservas de plan canceladas.
--   Conteo esperado: el que devuelva el PASO 1. Idempotente: una segunda corrida no encuentra filas.
--
-- Requisitos (CLAUDE.md §6.3): aprobación explícita de Rafael + snapshot de prod antes del PASO 2.
-- Sin CASCADE, sin TRUNCATE, sin DELETE. Todo UPDATE lleva WHERE y empareja por store_id.

-- ============================================================================
-- PASO 1 — Solo lectura, por tienda:
--   a_cancelar                  reservas pending/confirmed de orden cancelada, sin anticipo
--   con_anticipo_no_se_tocan    ídem con anticipo (se liquidan desde Reservas; solo se libera su asignación)
--   en_curso_no_se_tocan        reservas arriving/in_progress/attending de orden cancelada (revisión manual)
--   asignaciones_a_liberar      asignaciones activas cuya reserva está cancelada o cuya orden está cancelada
--   cupos_a_devolver            pax de las reservas de plan que se cancelan (seats_sold que vuelve)
-- ============================================================================
WITH deposits AS (
  SELECT DISTINCT store_id, booking_id FROM service_deposits WHERE booking_id IS NOT NULL
), stale_bookings AS (
  SELECT b.store_id,
         b.status,
         (d.booking_id IS NOT NULL) AS has_deposit,
         CASE WHEN b.departure_id IS NOT NULL
              THEN COALESCE(b.pax_adults, 0) + COALESCE(b.pax_children, 0) ELSE 0 END AS pax,
         b.date
    FROM bookings b
    JOIN orders o ON o.id = b.order_id AND o.store_id = b.store_id
    LEFT JOIN deposits d ON d.store_id = b.store_id AND d.booking_id = b.id
   WHERE o.state = 'cancelled'
     AND b.status IN ('pending', 'confirmed', 'arriving', 'in_progress', 'attending')
), stale_allocations AS (
  SELECT sa.store_id, COUNT(*) AS n
    FROM service_allocations sa
    JOIN bookings b ON b.id = sa.booking_id AND b.store_id = sa.store_id
    LEFT JOIN orders o ON o.id = b.order_id AND o.store_id = b.store_id
   WHERE sa.state IN ('held', 'payment_pending', 'confirmed', 'in_service')
     AND (b.status = 'cancelled' OR o.state = 'cancelled')
   GROUP BY sa.store_id
), per_store AS (
  SELECT store_id,
         COUNT(*) FILTER (WHERE status IN ('pending', 'confirmed') AND NOT has_deposit) AS a_cancelar,
         COUNT(*) FILTER (WHERE status IN ('pending', 'confirmed') AND has_deposit)     AS con_anticipo_no_se_tocan,
         COUNT(*) FILTER (WHERE status IN ('arriving', 'in_progress', 'attending'))     AS en_curso_no_se_tocan,
         COALESCE(SUM(pax) FILTER (WHERE status IN ('pending', 'confirmed') AND NOT has_deposit), 0) AS cupos_a_devolver,
         MIN(date) AS desde,
         MAX(date) AS hasta
    FROM stale_bookings
   GROUP BY store_id
)
SELECT COALESCE(p.store_id, a.store_id)    AS store_id,
       COALESCE(p.a_cancelar, 0)           AS a_cancelar,
       COALESCE(p.con_anticipo_no_se_tocan, 0) AS con_anticipo_no_se_tocan,
       COALESCE(p.en_curso_no_se_tocan, 0) AS en_curso_no_se_tocan,
       COALESCE(a.n, 0)                    AS asignaciones_a_liberar,
       COALESCE(p.cupos_a_devolver, 0)     AS cupos_a_devolver,
       p.desde,
       p.hasta
  FROM per_store p
  FULL JOIN stale_allocations a ON a.store_id = p.store_id
 ORDER BY a_cancelar DESC, asignaciones_a_liberar DESC;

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
--      AND o.store_id = b.store_id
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
-- -- Asignaciones activas que ya no ocupan: de reserva cancelada (las de arriba y las
-- -- huérfanas de antes) -> 'cancelled'; de reserva conservada por anticipo cuya orden
-- -- está cancelada -> 'released' (lo mismo que hace la cascada desde QUI-1151).
-- UPDATE service_allocations sa
--    SET state = CASE WHEN b.status = 'cancelled' THEN 'cancelled' ELSE 'released' END,
--        expires_at = NULL,
--        updated_at = NOW()
--   FROM bookings b
--   LEFT JOIN orders o ON o.id = b.order_id AND o.store_id = b.store_id
--  WHERE b.id = sa.booking_id
--    AND b.store_id = sa.store_id
--    AND sa.state IN ('held', 'payment_pending', 'confirmed', 'in_service')
--    AND (b.status = 'cancelled' OR o.state = 'cancelled');
--
-- -- Cupos de plan (salidas): mismo GREATEST(..., 0) que releasePlanSeatsInTx, por tienda.
-- UPDATE service_plan_departures dep
--    SET seats_sold = GREATEST(dep.seats_sold - s.pax, 0), updated_at = NOW()
--   FROM (SELECT store_id, departure_id, SUM(pax) AS pax
--           FROM qui1151_targets
--          WHERE departure_id IS NOT NULL AND pax > 0
--          GROUP BY store_id, departure_id) s
--  WHERE dep.id = s.departure_id
--    AND dep.store_id = s.store_id;
--
-- -- Resumen antes de confirmar: reservas canceladas por tienda.
-- SELECT store_id, COUNT(*) AS canceladas FROM qui1151_targets GROUP BY store_id;
--
-- COMMIT;

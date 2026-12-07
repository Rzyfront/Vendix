-- QUI-1130 (fase 2) — una parada RECHAZADA deja de apartar su remisión.
--
-- El índice único parcial que garantiza «una sola parada activa por remisión»
-- excluía solo `released`. Ahora excluye también `rejected`: la parada
-- rechazada conserva su historia, su resultado y su cuadre en la planilla,
-- pero la remisión queda libre para volver a planillarse.
--
-- La regla de «parada activa» del código es la misma:
-- `apps/backend/src/domains/store/dispatch-routes/utils/active-stop.ts`.
--
-- DATA IMPACT:
-- Tables affected: dispatch_route_stops (solo el índice; ninguna fila cambia)
-- Expected row changes: 0
-- Destructive operations: none (el índice se recrea con un filtro más amplio)
-- FK/cascade risk: none
-- Idempotency: DROP INDEX IF EXISTS + CREATE UNIQUE INDEX IF NOT EXISTS.
--   El nuevo filtro cubre un subconjunto de las filas del anterior, así que la
--   unicidad que ya se cumplía se sigue cumpliendo: la creación no puede fallar
--   por datos existentes.
-- Approval: decisión de Rafael (QUI-1130, «Paradas rechazadas → A»).

DROP INDEX IF EXISTS dispatch_route_stops_dispatch_note_id_active_idx;

CREATE UNIQUE INDEX IF NOT EXISTS dispatch_route_stops_dispatch_note_id_active_idx
  ON dispatch_route_stops (dispatch_note_id)
  WHERE status NOT IN (
    'released'::dispatch_route_stop_status_enum,
    'rejected'::dispatch_route_stop_status_enum
  );

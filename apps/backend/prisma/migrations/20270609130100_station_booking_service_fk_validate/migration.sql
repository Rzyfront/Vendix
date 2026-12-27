-- QUI-1413: valida la FK creada en 20270609130000_station_booking_service. Va aparte para no
-- bloquear las escrituras de `service_stations` mientras recorre la tabla.
--
-- DATA IMPACT:
--   Tables affected: service_stations (solo lectura).
--   Expected row changes: 0. La columna es nueva y está en NULL.
--   Destructive operations: ninguna.
--   Idempotency: validar una FK ya validada no hace nada.

ALTER TABLE "service_stations" VALIDATE CONSTRAINT "service_stations_booking_product_fkey";

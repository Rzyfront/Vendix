-- Paquete estaciones (cierre): el anticipo consumible se registra como pago de la orden de la atención.
-- DATA IMPACT: none. Solo columnas nuevas con DEFAULT false, que conserva el flujo anterior en las filas
-- existentes (atenciones abiertas con anticipo en la billetera y estaciones con el tiempo «al abrir» en una
-- orden aparte). No modifica ni borra filas existentes.

-- Atención: true = su anticipo vive como pago de su orden (decidido al abrir). false = flujo anterior.
ALTER TABLE "service_sessions" ADD COLUMN IF NOT EXISTS "deposit_on_order" BOOLEAN NOT NULL DEFAULT false;
-- Fila del libro del anticipo: true = el dinero está en una orden (no en la billetera del cliente).
ALTER TABLE "service_deposits" ADD COLUMN IF NOT EXISTS "on_order" BOOLEAN NOT NULL DEFAULT false;
-- Estación: true = el tiempo cobrado «al abrir» va en la misma cuenta de la atención. false = orden aparte (previo).
ALTER TABLE "service_stations" ADD COLUMN IF NOT EXISTS "rental_at_start_same_account" BOOLEAN NOT NULL DEFAULT false;

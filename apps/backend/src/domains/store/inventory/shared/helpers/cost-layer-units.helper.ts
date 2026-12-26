/**
 * QUI-1365 (R50) — unidades de una entrada que quedan en su capa de costo.
 *
 * Con el físico en negativo, lo que entra cubre primero unidades que YA se
 * vendieron (y ya se costearon al salir). Solo lo que queda por encima de cero
 * existe en bodega; una capa por la entrada completa sumaría más unidades que
 * el físico. En −10 entran 4 → 0; entran 15 → 5.
 *
 * `onHandAfter` es el físico DESPUÉS de la entrada. Sin negativo previo siempre
 * devuelve la entrada completa.
 */
export function costLayerUnits(
  onHandAfter: number | null | undefined,
  received: number,
): number {
  if (onHandAfter == null) return received;
  return Math.max(0, Math.min(received, onHandAfter));
}

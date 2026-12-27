export interface PrintRouteScope {
  kds_id: number | null;
  cash_register_id: number | null;
}

/**
 * Regla que aplica a un destino: primero la de su estación o caja; si no hay,
 * la general del documento. Sin ninguna devuelve `null` y el documento se
 * imprime como hoy, con el cuadro del navegador.
 */
export function pickPrintRoute<T extends PrintRouteScope>(
  routes: readonly T[],
  scope: Partial<PrintRouteScope>,
): T | null {
  const kdsId = scope.kds_id ?? null;
  const registerId = scope.cash_register_id ?? null;
  const specific = routes.find(
    (r) =>
      (kdsId !== null && r.kds_id === kdsId) ||
      (registerId !== null && r.cash_register_id === registerId),
  );
  return (
    specific ??
    routes.find((r) => r.kds_id === null && r.cash_register_id === null) ??
    null
  );
}

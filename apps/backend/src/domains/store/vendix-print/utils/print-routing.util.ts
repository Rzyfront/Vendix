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

/**
 * Si todas las reglas del documento van a la misma impresora, esa regla: la
 * tienda ya dijo dónde sale, aunque a este destino no le haya puesto una. Con
 * varias impresoras no se adivina: `null`. Las copias son las de la plantilla
 * salvo que todas las reglas digan lo mismo.
 */
export function onlyPrinterRoute<
  T extends { copies: number | null; printer: { id: number } },
>(routes: readonly T[]): T | null {
  const [first] = routes;
  if (!first || routes.some((r) => r.printer.id !== first.printer.id)) return null;
  return routes.every((r) => r.copies === first.copies) ? first : { ...first, copies: null };
}

import type { RefundCoverageService } from '../../orders/order-flow/services/refund-coverage.service';

/**
 * nc-reembolso — la sección «Reembolsos» de la reimpresión toma lo cubierto
 * por NC de `RefundCoverageService` (fuente única: toda NC vigente de la
 * factura, ligada o no al reembolso), igual que el detalle de la orden.
 *
 * Solo reemplaza `nc_covered_*` de cada línea; la trazabilidad (`notes`) y
 * lo reembolsado siguen saliendo del provider. Nunca lanza: si la cobertura
 * no está disponible (spec sin el servicio) o falla, las líneas quedan con
 * el valor del puente que ya traían.
 */
export async function applyFiscalNcCoverage<
  T extends {
    order_item_id: number;
    nc_covered_qty: number;
    nc_covered_amount: number;
  },
>(
  coverage: Pick<RefundCoverageService, 'getCoverage'> | undefined,
  orderId: number,
  lines: T[],
): Promise<T[]> {
  if (!coverage) return lines;
  try {
    const result = await coverage.getCoverage(orderId);
    const byLine = new Map(result.lines.map((line) => [line.order_item_id, line]));
    return lines.map((line) => {
      const covered = byLine.get(line.order_item_id);
      return covered
        ? {
            ...line,
            nc_covered_qty: covered.nc_covered_qty,
            nc_covered_amount: covered.nc_covered_amount,
          }
        : line;
    });
  } catch {
    return lines;
  }
}

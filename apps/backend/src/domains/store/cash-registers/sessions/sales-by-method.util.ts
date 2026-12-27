import { Prisma } from '@prisma/client';
import { isServiceDepositSale } from '../movements/movements.service';

/**
 * QUI-543 — fuente única del desglose de ventas por método de pago de una
 * sesión de caja. La usan el cierre de caja (`computeCashSummary`) y el reporte
 * «Arqueo de caja» (pantalla y XLSX): ninguno de los dos puede divergir.
 */
export interface SalesByMethodEntry {
  method: string;
  count: number;
  total: number;
}

export interface SalesByMethodMovement {
  type: string;
  amount: Prisma.Decimal | number | string | null;
  payment_method?: string | null;
  source_type?: string | null;
}

/**
 * Etiquetas en español de los métodos de pago de caja. Compartidas con el
 * ticket de cierre (`print-layout-composer`).
 */
export const CASH_METHOD_LABELS: Readonly<Record<string, string>> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  bank_transfer: 'Transferencia',
  check: 'Cheque',
  voucher: 'Datáfono',
  wompi: 'Wompi',
  addi: 'Addi',
  wallet: 'Wallet',
  paypal: 'PayPal',
  original_payment: 'Medio de pago original',
  original: 'Medio de pago original',
  store_credit: 'Saldo a favor',
  unknown: 'Sin especificar',
};

/** Etiqueta legible del método, o el código tal cual si no tiene etiqueta. */
export function cashMethodLabel(method: string): string {
  return CASH_METHOD_LABELS[method] ?? method;
}

/**
 * Solo movimientos `sale`; un anticipo de reserva queda fuera (está en el cajón
 * por trazabilidad, no es venta — S14). Sin método → `unknown`. Orden: `cash`
 * primero y el resto alfabético (estable entre refrescos de la UI).
 */
export function computeSalesByMethod(
  movements: readonly SalesByMethodMovement[],
): SalesByMethodEntry[] {
  const byMethod = new Map<string, { count: number; total: Prisma.Decimal }>();

  for (const m of movements) {
    if (m.type !== 'sale' || isServiceDepositSale(m)) continue;
    const method = m.payment_method || 'unknown';
    const bucket = byMethod.get(method) ?? {
      count: 0,
      total: new Prisma.Decimal(0),
    };
    bucket.count++;
    bucket.total = bucket.total.plus(new Prisma.Decimal(m.amount ?? 0));
    byMethod.set(method, bucket);
  }

  return [...byMethod.entries()]
    .map(([method, val]) => ({
      method,
      count: val.count,
      total: val.total.toNumber(),
    }))
    .sort((a, b) => {
      if (a.method === b.method) return 0;
      if (a.method === 'cash') return -1;
      if (b.method === 'cash') return 1;
      return a.method.localeCompare(b.method);
    });
}

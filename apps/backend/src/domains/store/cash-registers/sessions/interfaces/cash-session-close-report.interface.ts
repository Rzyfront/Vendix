import type { CashSessionTransfers } from '../session-transfers.util';

/**
 * Consolidado por método de pago: lo que el cajero debe tener por cada método.
 * `entered` = sales + cash_in; `exited` = refunds + cancellations + withdrawals.
 * Efectivo: `expected = opening + entered − exited`. No efectivo:
 * `expected = entered − exited`, `counted`/`difference` = null.
 */
export interface CashConsolidatedRow {
  method: string;
  sales: number;
  cash_in: number;
  entered: number;
  refunds: number;
  cancellations: number;
  withdrawals: number;
  exited: number;
  expected: number;
  counted: number | null;
  difference: number | null;
}

export interface CashConsolidated {
  rows: CashConsolidatedRow[];
  totals: { entered: number; exited: number; expected: number };
}

export interface CashBreakdown {
  opening: number;
  sales: number;
  cash_in: number;
  refunds: number;
  cancellations: number;
  withdrawals: number;
  expected: number;
  counted: number | null;
  difference: number | null;
}

export interface CashOutflow {
  id: number;
  at: string;
  kind: 'refund' | 'cancellation' | 'withdrawal';
  order_id: number | null;
  order_number: string | null;
  payment_method: string;
  amount: number;
  reason: string | null;
  /** Referencia escrita por el cajero (null si es una referencia interna del sistema). */
  reference: string | null;
  notes: string | null;
  user_name: string | null;
}

/** Entrada manual de efectivo (`cash_in`) de la sesión. */
export interface CashInflow {
  id: number;
  at: string;
  amount: number;
  reference: string | null;
  notes: string | null;
  user_name: string | null;
  payment_method: string;
}

export interface CashIntegrity {
  sales_match: boolean;
  notes: string[];
}

export interface CashSalesSummary {
  orders_count: number;
  payments_count: number;
  subtotal: number;
  discounts: number;
  product_taxes: number;
  shipping_taxes: number;
  taxes: number;
  shipping: number;
  tips: number;
  /** Total cobrado: Σ movimientos `sale` de ESTA sesión (no `orders.grand_total`). */
  grand_total: number;
  /** Σ `orders.grand_total` de las órdenes no canceladas con venta en la sesión. */
  orders_grand_total: number;
  /** orders_grand_total / orders_count. */
  average_ticket: number;
  /** Órdenes de la sesión canceladas o totalmente reembolsadas (excluidas arriba). */
  cancelled: { count: number; total: number };
}

/**
 * QUI-1288 — resumen de productos del cierre impreso (solo con la opción
 * «Incluir productos vendidos en el cierre»). Mismo cálculo que «Productos
 * vendidos» del detalle de la sesión.
 */
export interface CashCloseProductsSold {
  rows: {
    name: string;
    /** Unidad de los productos por peso; null = unidades. */
    unit: string | null;
    net_quantity: number;
    net_amount: number;
  }[];
  /** `net_quantity` es null cuando las filas mezclan unidades (und y kg). */
  totals: { net_quantity: number | null; net_amount: number };
}

/**
 * QUI-1378 — «Canceladas y devueltas» del cierre. Sale del mismo cálculo que el
 * reporte de Devoluciones y cancelaciones. Informativo: no entra al arqueo.
 * Cancelar una venta cobrada crea además su reembolso, así que una orden puede
 * estar en los dos grupos: no se suman entre sí.
 */
export interface CashCloseReversals {
  /** `count` = órdenes con algo cancelado; `total` = solo lo cancelado. */
  cancellations: { count: number; total: number; tax: number };
  /**
   * Pueden no ser los de `returns`: ahí un reembolso sin caja registrada sale en
   * toda caja que abrió o cerró quien lo hizo; aquí, en una sola.
   */
  refunds: { count: number; total: number; tax: number };
  money: {
    /** Efectivo que salió de la caja por las órdenes de este bloque. */
    cash_out: number;
    /** Devuelto por otros medios. */
    other_out: number;
    /** Cancelado sin haberse cobrado: nunca entró. */
    never_entered: number;
    /** Efectivo devuelto que ninguna caja registra: abonos de Cartera y ventas cobradas sin caja. */
    unrecorded_cash: number;
    /** De ventas canceladas, lo que el cliente aún no recibe: no está en `refunds`. */
    to_return: number;
    /** Efectivo de `refunds` cuya salida de caja sigue en cola: el esperado no lo resta. */
    cash_due: number;
  };
  /** Órdenes cobradas y canceladas: su valor está en los dos grupos. */
  in_both: number;
  /** Productos entregados y cancelados sin motivo claro que nadie explicó. */
  unexplained: { count: number; total: number };
  /** Órdenes canceladas o devueltas en el turno sin caja identificable: fuera de estos totales. */
  unassigned: number;
  /** Grupos en 0 que no se pueden asegurar (otro dato de la sesión lo contradice o no se pudo comprobar): se dice en vez del 0. */
  uncertain?: ('cancellation' | 'refund')[];
  /** Con «Devueltas» en `uncertain`: los reembolsos que cuenta el cierre y se sabe que salieron de otra caja o turno. */
  refunds_elsewhere?: number;
  /** Opción de la tienda: imprimir el listado o solo los totales. */
  show_detail: boolean;
  /** Listado corto; `more` = órdenes que no caben. */
  rows: {
    kind: 'cancellation' | 'refund';
    order_id: number;
    order_number: string;
    at: string;
    total: number;
    reason: string | null;
    unexplained: number;
  }[];
  more: number;
}

/**
 * Reporte consolidado de una sesión de caja
 * (`GET store/cash-registers/sessions/:id/close-report`).
 *
 * Casi todo son agregados; las únicas listas línea a línea son `outflows` e
 * `inflows` (movimientos manuales/salidas). Los montos viajan como `number`
 * redondeado a 2 decimales. El frontend consume este contrato tal cual.
 */
export interface CashSessionCloseReport {
  session: {
    id: number;
    status: string;
    register: { id: number; name: string; code: string | null } | null;
    opened_by: { id: number; name: string } | null;
    closed_by: { id: number; name: string } | null;
    opened_at: string;
    closed_at: string | null;
    closing_notes: string | null;
  };
  currency: { code: string; symbol: string };
  cash: {
    opening: number;
    cash_sales: number;
    cash_in: { count: number; total: number };
    cash_out: { count: number; total: number };
    cash_refunds: { count: number; total: number };
    expected: number;
    declared: number | null;
    difference: number | null;
  };
  payment_methods: { method: string; count: number; total: number }[];
  /** QUI-1463 — transferencias verificadas en Pagos, por verificar y que no llegaron; `null` si no hubo. */
  transfers: CashSessionTransfers | null;
  consolidated: CashConsolidated;
  cash_breakdown: CashBreakdown;
  outflows: CashOutflow[];
  /** Entradas manuales (`cash_in`) una a una, por fecha ascendente. */
  inflows: CashInflow[];
  sales_summary: CashSalesSummary;
  integrity: CashIntegrity;
  sales: {
    orders_count: number;
    payments_count: number;
    subtotal: number;
    discounts: number;
    /** Impuesto de productos (`orders.tax_amount`). */
    product_taxes: number;
    /** Impuesto del domicilio (`orders.shipping_tax_amount`). */
    shipping_taxes: number;
    /** Total de impuestos = product_taxes + shipping_taxes. */
    taxes: number;
    /** Envíos NETOS de impuesto (shipping_cost − shipping_tax_amount). */
    shipping: number;
    tips: number;
    grand_total: number;
    average_ticket: number;
  };
  refunds: {
    count: number;
    total: number;
    by_method: { method: string; count: number; total: number }[];
    payment_cancellations: { count: number; total: number };
  };
  /** Devoluciones: mismos valores que `refunds`, en un bloque plano. */
  returns: {
    refunds_count: number;
    refunds_total: number;
    /** Impuesto reembolsado (`refunds.tax_refund`). */
    refunds_tax: number;
    payments_cancelled_count: number;
    payments_cancelled_total: number;
  };
  /** Neto: ventas y impuestos tras devoluciones y pagos anulados. */
  net: {
    net_sales: number;
    net_taxes: number;
  };
  /** Órdenes enviadas/entregadas con saldo por cobrar al momento de la consulta. */
  pending_collection: { count: number; total: number };
  discounts: {
    orders_with_discount: number;
    total: number;
    promotions: { name: string; count: number; total: number }[];
    coupons: { code: string; count: number; total: number }[];
    other: { count: number; total: number };
  };
  /** QUI-1288 — solo presente con la opción de la tienda activa. */
  products_sold?: CashCloseProductsSold;
  /** QUI-1378 — en 0 si no hubo; ausente solo si no se pudieron leer (`reversals_failed`). */
  reversals?: CashCloseReversals;
  /** QUI-1378 — hubo un error al leerlas: no es lo mismo que «no hubo nada». */
  reversals_failed?: true;
  generated_at: string;
}

/**
 * QUI-1402 — qué se hace con cada producto devuelto. Siempre lo elige la persona: el
 * motivo no decide ni bloquea. Módulo puro, compartido por el reembolso y la decisión.
 */
export const RETURN_DECISIONS = [
  'refund',
  'partial_refund',
  'store_credit',
  'replace',
  'customer_assumes',
] as const;
export type ReturnDecision = (typeof RETURN_DECISIONS)[number];

export const RETURN_PRODUCT_ACTIONS = ['restock', 'write_off', 'no_return'] as const;
export type ReturnProductAction = (typeof RETURN_PRODUCT_ACTIONS)[number];

/** Devuelven las unidades completas en dinero: las cuenta el reembolso. */
export const isMoneyDecision = (decision: string): decision is 'refund' | 'store_credit' =>
  decision === 'refund' || decision === 'store_credit';

export interface DecidedRow {
  order_item_id: number;
  decision: string;
  quantity: number;
  inventory_action: string;
  replacement_status: string | null;
}

export interface RefundedUnitsRow {
  order_item_id: number;
  quantity: unknown;
  inventory_action?: string | null;
  route_returned_quantity?: number | null;
}

export interface ReturnLimits {
  /** Vendidas menos reembolsadas menos pendientes por reponer. */
  available: number;
  /** De esas, las que pueden volver al devolver su dinero (las de ruta las descuenta el reembolso). */
  returnable: number;
  /** De esas, las que admiten una decisión sin devolver su dinero. */
  decidable: number;
  /** De las que se deciden sin dinero, las que el cliente todavía puede traer. */
  held: number;
  pending_replacement: number;
}

export function returnLimits(
  line: { id: number; quantity: unknown },
  refunded: ReadonlyArray<RefundedUnitsRow>,
  decided: ReadonlyArray<DecidedRow>,
  /** Unidades que ya volvieron con una remisión: su reposición sale de ella. */
  back_by_note = 0,
  /** De esas, las de una remisión hecha a mano: el reembolso no sabe de ellas. */
  back_by_hand = 0,
): ReturnLimits {
  const sold = Number(line.quantity);
  const refunds = refunded.filter((row) => row.order_item_id === line.id);
  const decisions = decided.filter(
    (row) => row.order_item_id === line.id && !isMoneyDecision(row.decision),
  );
  const sum = <T>(rows: T[], units: (row: T) => number) =>
    rows.reduce((total, row) => total + units(row), 0);
  const refunded_units = sum(refunds, (row) => Number(row.quantity));
  const refunded_back = sum(
    refunds.filter((row) => row.inventory_action !== 'no_return'),
    (row) => Number(row.quantity),
  );
  const pending = sum(
    decisions.filter((row) => row.replacement_status === 'pending'),
    (row) => row.quantity,
  );
  // Una reposición entregada deja al cliente con las mismas unidades.
  const back = sum(
    decisions.filter(
      (row) => row.inventory_action !== 'no_return' && row.replacement_status !== 'delivered',
    ),
    (row) => row.quantity,
  );
  const note_refunded = sum(refunds, (row) =>
    Number(row.route_returned_quantity ?? row.quantity),
  );
  const note_pending = Math.max(0, back_by_note - note_refunded);
  const available = Math.max(0, sold - refunded_units - pending);
  const returnable = Math.max(0, Math.min(available, sold - refunded_back - back - back_by_hand));
  const decidable = Math.max(0, available - note_pending);
  const held = Math.max(
    0,
    Math.min(decidable, returnable, sold - refunded_back - back - note_pending),
  );
  return { available, returnable, decidable, held, pending_replacement: pending };
}

/**
 * Unidades que volvieron por una decisión y siguen sin reembolso. Un reembolso que no trae
 * producto es primero de ellas: ya estaban en la tienda.
 */
export function decidedNotRefunded(
  decided_units: number,
  refunded: ReadonlyArray<Pick<RefundedUnitsRow, 'quantity' | 'inventory_action'>>,
): number {
  const without_goods = refunded
    .filter((row) => row.inventory_action === 'no_return')
    .reduce((sum, row) => sum + Number(row.quantity), 0);
  return Math.max(0, decided_units - without_goods);
}

/** Lo que cambia cuando alguien más decide o devuelve mientras se revisa la pantalla. */
export const returnVersion = (
  decisions: ReadonlyArray<{ id: number }>,
  refunds: ReadonlyArray<{ id: number }>,
): string =>
  `${Math.max(0, ...decisions.map((row) => row.id))}:${Math.max(0, ...refunds.map((row) => row.id))}`;

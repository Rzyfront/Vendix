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
  id: number;
  order_item_id: number;
  decision: string;
  quantity: number;
  inventory_action: string;
  replacement_status: string | null;
  created_at: Date;
  /** Cuándo se entregó la reposición, o cuándo se decidió que ya no se repone. */
  replacement_at: Date | null;
}

export interface RefundedUnitsRow {
  order_item_id: number;
  quantity: unknown;
  inventory_action?: string | null;
  route_returned_quantity?: number | null;
  created_at?: Date | null;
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

type RefundOut = Pick<RefundedUnitsRow, 'quantity' | 'inventory_action' | 'created_at'>;

/** Unidades que ya estaban en la tienda cuando se decidió reponerlas. */
export interface ReplacedFromStore<T> {
  source: T;
  units: number;
}

/**
 * Qué repuso cada reposición entregada que «no volvió», por id: primero, una unidad que ya
 * estaba en la tienda por otra decisión. Las filas son de una sola línea. Va en orden de
 * fecha: un reembolso sin producto usa también primero esas unidades, y una reposición
 * pendiente las aparta hasta que se entrega o se cancela.
 */
export function replacedFromStore<T extends DecidedRow>(
  refunded: ReadonlyArray<RefundOut>,
  decided: ReadonlyArray<T>,
): Map<number, ReplacedFromStore<T>[]> {
  const in_store: ReplacedFromStore<T>[] = [];
  const replaced = new Map<number, ReplacedFromStore<T>[]>();
  const take = (units: number) => {
    const taken: ReplacedFromStore<T>[] = [];
    let left = units;
    while (left > 0 && in_store.length > 0) {
      const { source, units: stored } = in_store[0];
      const used = Math.min(left, stored);
      taken.push({ source, units: used });
      left -= used;
      if (used === stored) in_store.shift();
      else in_store[0] = { source, units: stored - used };
    }
    return taken;
  };
  const steps: Array<{ at: number; run: () => void }> = refunded
    .filter((row) => row.inventory_action === 'no_return')
    .map((row) => ({ at: row.created_at?.getTime() ?? 0, run: () => void take(Number(row.quantity)) }));
  for (const row of [...decided].sort((a, b) => a.id - b.id)) {
    if (isMoneyDecision(row.decision)) continue;
    const decided_at = row.created_at.getTime();
    const closed_at = row.replacement_at?.getTime() ?? decided_at;
    const is_cancelled = row.replacement_status === 'cancelled';
    if (row.inventory_action !== 'no_return') {
      // Lo que volvió para reponerse está apartado mientras no se cancele.
      if (row.decision === 'replace' && !is_cancelled) continue;
      steps.push({
        at: is_cancelled ? closed_at : decided_at,
        run: () => void in_store.push({ source: row, units: row.quantity }),
      });
    } else if (row.decision === 'replace') {
      let taken: ReplacedFromStore<T>[] = [];
      steps.push({
        at: decided_at,
        run: () => {
          taken = take(row.quantity);
          if (row.replacement_status === 'delivered') replaced.set(row.id, taken);
        },
      });
      if (is_cancelled) steps.push({ at: closed_at, run: () => void in_store.push(...taken) });
    }
  }
  steps.sort((a, b) => a.at - b.at).forEach((step) => step.run());
  return replaced;
}

/**
 * Unidades de una línea que volvieron por una decisión sin dinero y no se han repuesto: una
 * reposición entregada deja al cliente con las mismas unidades. Con `action`, solo las que
 * quedaron así.
 */
export function decidedUnitsBack(
  refunded: ReadonlyArray<RefundOut>,
  decided: ReadonlyArray<DecidedRow>,
  action?: 'restock',
): number {
  const counts = (row: DecidedRow) =>
    action ? row.inventory_action === action : row.inventory_action !== 'no_return';
  const back = decided
    .filter(
      (row) =>
        !isMoneyDecision(row.decision) && counts(row) && row.replacement_status !== 'delivered',
    )
    .reduce((total, row) => total + row.quantity, 0);
  const replaced = [...replacedFromStore(refunded, decided).values()]
    .flat()
    .filter(({ source }) => counts(source))
    .reduce((total, { units }) => total + units, 0);
  return back - replaced;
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
  const back = decidedUnitsBack(refunds, decisions);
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

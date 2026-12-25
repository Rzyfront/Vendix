const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

export interface ReturnMoneyInput {
  order: {
    is_credit: boolean;
    grand_total: unknown;
    /** Lo que se debe hoy: una nota ya aplicada a la deuda no está aquí. */
    remaining_balance: unknown;
    paid: unknown;
    /** Lo ya reembolsado de estas mismas unidades (`refundedOfReturns`). */
    refunded: unknown;
  };
  rows: ReadonlyArray<{
    id: number;
    /** Valor de la nota hecha o propuesta. `null` = no se pudo calcular. */
    total: number | null;
    has_note: boolean;
    /** Lo que la nota ya bajó de la deuda; `null` = todavía nada. */
    debt_applied: number | null;
  }>;
}

export interface ReturnMoney {
  /** Venta a crédito: cuánto baja la deuda con la nota. */
  debt_reduction: number;
  /** Lo que queda por devolverle al cliente con la nota. Vendix no lo mueve. */
  refund_due: number;
}

/**
 * Dinero de cada devolución si se corrige con nota crédito. Primero baja la
 * deuda y solo lo que el cliente pagó de más queda por devolver; dos notas de la
 * misma orden no cuentan el mismo peso dos veces.
 */
export function planReturnMoney(input: ReturnMoneyInput): Map<number, ReturnMoney> {
  const { order } = input;
  const net_paid = cents(order.paid) - cents(order.refunded);
  const result = new Map<number, ReturnMoney>();
  let debt_left = order.is_credit ? Math.max(0, cents(order.remaining_balance)) : 0;
  let noted = 0;
  let refund_given = 0;

  // Las notas que ya existen van primero: las propuestas parten de ellas.
  const rows = [...input.rows].sort((a, b) => Number(b.has_note) - Number(a.has_note));
  for (const row of rows) {
    if (row.total == null) continue;
    const total = cents(row.total);
    let debt = 0;
    if (order.is_credit) {
      if (row.debt_applied != null) debt = cents(row.debt_applied);
      else {
        debt = Math.min(total, debt_left);
        debt_left -= debt;
      }
    }
    const overpaid = net_paid - (cents(order.grand_total) - noted - total);
    const refund = Math.max(0, Math.min(total - debt, overpaid - refund_given));
    result.set(row.id, { debt_reduction: debt / 100, refund_due: refund / 100 });
    if (row.has_note) {
      noted += total;
      refund_given += refund;
    }
  }
  return result;
}

/**
 * Cuánto se reembolsó de lo que volvió por la ruta. Un reembolso posterior cubre
 * primero esas unidades; el de otros productos no cuenta, y uno sin detalle sí.
 */
export function refundedOfReturns(
  refunds: ReadonlyArray<{
    created_at: Date | null;
    amount: unknown;
    refund_items: ReadonlyArray<{
      order_item_id: number;
      quantity: unknown;
      refund_amount: unknown;
    }>;
  }>,
  returns: ReadonlyArray<{
    settled_at: Date | null;
    items: ReadonlyArray<{ order_item_id: number | null; quantity: number }>;
  }>,
): number {
  let refunded = 0;
  const left = returns.map((row) => ({ ...row, items: row.items.map((item) => ({ ...item })) }));
  for (const refund of refunds) {
    const after = left.filter(
      (row) => row.settled_at && refund.created_at && refund.created_at > row.settled_at,
    );
    if (after.length === 0) continue;
    if (refund.refund_items.length === 0) {
      refunded += cents(refund.amount);
      continue;
    }
    for (const line of refund.refund_items) {
      const quantity = Number(line.quantity);
      let open = quantity;
      for (const item of after.flatMap((row) => row.items)) {
        if (item.order_item_id !== line.order_item_id || open <= 0) continue;
        const units = Math.min(item.quantity, open);
        item.quantity -= units;
        open -= units;
      }
      if (quantity > 0) {
        refunded += Math.round((cents(line.refund_amount) * (quantity - open)) / quantity);
      }
    }
  }
  return refunded / 100;
}

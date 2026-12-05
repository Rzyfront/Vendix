import { Prisma } from '@prisma/client';

/**
 * FQ5 · TQ5.10 → FT2 · RT4.1: saldos de las líneas contables agrupados por
 * cuenta y tercero (el tercero tal como quedó en la línea). Una consulta para
 * el saldo inicial (antes de `from`) y otra para los movimientos del rango.
 *
 * Es la consulta del Excel del auxiliar por tercero de la exógena (TQ5.10) y
 * la que da los saldos del libro auxiliar (TT2.4): un solo cálculo, sin
 * duplicarlo.
 */
export const LINE_BALANCE_GROUP_BY = [
  'account_id',
  'third_party_type',
  'third_party_tax_id',
  'third_party_name',
] as const;

export interface LineBalanceGroup {
  account_id: number;
  third_party_type: string | null;
  third_party_tax_id: string | null;
  third_party_name: string | null;
  _sum?: {
    debit_amount?: Prisma.Decimal | number | null;
    credit_amount?: Prisma.Decimal | number | null;
  } | null;
}

/** Lo mínimo del cliente Prisma (con scope) que hace falta. */
export interface LineBalanceReader {
  accounting_entry_lines: {
    groupBy(args: any): Promise<any>;
  };
}

export interface LineBalanceFilter {
  /** Condición sobre el asiento (estado, visibilidad de la tienda…). */
  entry_where: Prisma.accounting_entriesWhereInput;
  /** Condición sobre la línea (cuenta, tercero, tienda de la línea…). */
  line_where?: Prisma.accounting_entry_linesWhereInput;
  /** Inicio del rango (incluido); sin él no hay saldo inicial. */
  from?: Date | null;
  /** Fin del rango (excluido). */
  to?: Date | null;
}

export async function groupLineBalances(
  db: LineBalanceReader,
  filter: LineBalanceFilter,
): Promise<{ opening: LineBalanceGroup[]; movement: LineBalanceGroup[] }> {
  const run = (entry_date: Prisma.DateTimeFilter) =>
    db.accounting_entry_lines.groupBy({
      by: [...LINE_BALANCE_GROUP_BY],
      where: {
        ...(filter.line_where ?? {}),
        entry: { ...filter.entry_where, entry_date },
      },
      _sum: { debit_amount: true, credit_amount: true },
    }) as Promise<LineBalanceGroup[]>;

  const from = filter.from ?? null;
  const to = filter.to ?? null;
  const [opening, movement] = await Promise.all([
    from ? run({ lt: from }) : Promise.resolve([] as LineBalanceGroup[]),
    run({ ...(from && { gte: from }), ...(to && { lt: to }) }),
  ]);
  return { opening, movement };
}

/** Débito y crédito de un grupo como números. */
export function groupAmounts(group: LineBalanceGroup): { debit: number; credit: number } {
  return {
    debit: Number(group._sum?.debit_amount ?? 0),
    credit: Number(group._sum?.credit_amount ?? 0),
  };
}

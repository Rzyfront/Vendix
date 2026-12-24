import {
  isMeaninglessReason,
  normalizeReason,
} from '../../utils/reversal-reason.util';
import type {
  ReversalRow,
  ReviewSignal,
  ReviewSignalType,
  SaleContext,
} from './sale-reversals.types';

/** «Mucho más que el equipo»: at least this many sales and this many times. */
export const ABOVE_TEAM_MIN_SALES = 5;
export const ABOVE_TEAM_TIMES = 2;
/** «Cerca del cierre»: minutes before the cash session was closed. */
export const NEAR_CLOSE_MINUTES = 60;
/** «Seguidas»: this many sales within this many minutes. */
export const REPEATED_MIN_SALES = 3;
export const REPEATED_WINDOW_MINUTES = 30;

const MINUTE = 60_000;

const ORDER: readonly ReviewSignalType[] = [
  'delivered_cancelled',
  'same_person_near_close',
  'above_team',
  'repeated_reason',
  'meaningless_reason',
];

const oneDecimal = (value: number): string =>
  (Math.round(value * 10) / 10).toString().replace('.', ',');

/**
 * QUI-1349 — cases outside the usual, each one with its reason in plain words.
 * They are hints for a person to look at, never a conclusion about anybody.
 *
 * `period` is everybody's rows: filtering by one person must not hide that they
 * cancel more than the rest.
 */
export function buildReviewSignals(
  rows: readonly ReversalRow[],
  sales: ReadonlyMap<number, SaleContext>,
  period: readonly ReversalRow[] = rows,
): ReviewSignal[] {
  const signals: ReviewSignal[] = [];
  const ordersOf = (list: readonly ReversalRow[]) =>
    [...new Set(list.map((r) => r.order_id))].map((order_id) => ({
      order_id,
      order_number: sales.get(order_id)?.order_number ?? String(order_id),
    }));
  const total = (list: readonly ReversalRow[]) =>
    Math.round(list.reduce((sum, r) => sum + r.amount, 0) * 100) / 100;
  const byPerson = <T extends ReversalRow>(list: readonly T[]) => {
    const map = new Map<number, T[]>();
    for (const row of list) {
      if (row.person.id <= 0) continue;
      map.set(row.person.id, [...(map.get(row.person.id) ?? []), row]);
    }
    return map;
  };

  const cancellations = rows.filter((r) => r.kind === 'cancellation');

  // 1. Delivered and cancelled afterwards, one case per sale.
  const delivered = new Map<number, ReversalRow[]>();
  for (const row of cancellations) {
    if (row.stage !== 'delivered') continue;
    delivered.set(row.order_id, [...(delivered.get(row.order_id) ?? []), row]);
  }
  for (const [orderId, list] of delivered) {
    const sale = sales.get(orderId);
    const products = [...new Set(list.map((r) => r.product_name))];
    const shown = products.slice(0, 3).join(', ');
    const more = products.length > 3 ? ` y ${products.length - 3} más` : '';
    signals.push({
      type: 'delivered_cancelled',
      title: sale?.paid_in_cash
        ? 'Entregado y luego cancelado, en una venta con efectivo'
        : 'Entregado y luego cancelado',
      explanation: `${shown}${more}: se canceló después de haberse entregado.`,
      person: list[0].person.name,
      at: list[0].at,
      amount: total(list),
      orders: ordersOf(list),
    });
  }

  // 2. Same person collected the sale and undid it close to the cash closing.
  const nearClose = new Map<string, ReversalRow[]>();
  for (const row of rows) {
    const sale = sales.get(row.order_id);
    if (!sale || row.person.id <= 0 || sale.collector?.id !== row.person.id) continue;
    const closes = sale.session_closings.some((closing) => {
      const gap = closing.getTime() - row.at.getTime();
      return gap >= 0 && gap <= NEAR_CLOSE_MINUTES * MINUTE;
    });
    if (!closes) continue;
    const key = `${row.order_id}:${row.kind}`;
    nearClose.set(key, [...(nearClose.get(key) ?? []), row]);
  }
  for (const list of nearClose.values()) {
    signals.push({
      type: 'same_person_near_close',
      title:
        list[0].kind === 'refund'
          ? 'Cobró y devolvió la misma persona, cerca del cierre de caja'
          : 'Cobró y canceló la misma persona, cerca del cierre de caja',
      explanation: `Se hizo en la última hora antes de cerrar la caja donde se cobró la venta.`,
      person: list[0].person.name,
      at: list[0].at,
      amount: total(list),
      orders: ordersOf(list),
    });
  }

  // 3. Cancels in many more sales than the rest of the team.
  const people = byPerson(cancellations);
  const salesPerPerson = [
    ...byPerson(period.filter((r) => r.kind === 'cancellation')),
  ].map(([id, list]) => ({
    id,
    list,
    sales: new Set(list.map((r) => r.order_id)).size,
  }));
  const allSales = salesPerPerson.reduce((sum, p) => sum + p.sales, 0);
  for (const person of salesPerPerson) {
    if (!people.has(person.id) || person.sales < ABOVE_TEAM_MIN_SALES) continue;
    const others = salesPerPerson.length - 1;
    const average = others ? (allSales - person.sales) / others : 0;
    if (person.sales < average * ABOVE_TEAM_TIMES) continue;
    // Nobody else cancelled: only worth a look when others work in the store.
    if (!others && !worksWithOthers(person.id, sales)) continue;
    signals.push({
      type: 'above_team',
      title: others
        ? 'Cancela mucho más que el resto del equipo'
        : 'Una sola persona hizo todas las cancelaciones',
      explanation: others
        ? `Canceló en ${person.sales} ventas; las demás personas que cancelaron promedian ${oneDecimal(average)}.`
        : `Canceló en ${person.sales} ventas del período; nadie más del equipo aparece cancelando.`,
      person: person.list[0].person.name,
      at: latest(person.list),
      amount: total(person.list),
      orders: ordersOf(person.list),
    });
  }

  // 4. Several sales in a row with the same reason.
  for (const list of people.values()) {
    const byReason = new Map<string, ReversalRow[]>();
    for (const row of list) {
      // Texts the system writes repeat by themselves: nobody chose them.
      if (row.reason_category === 'none' || row.reason_category === 'automatic') continue;
      const reason = normalizeReason(row.reason);
      if (reason) byReason.set(reason, [...(byReason.get(reason) ?? []), row]);
    }
    for (const same of byReason.values()) {
      for (const run of runsWithin(same)) {
        const minutes = Math.max(
          1,
          Math.round((latest(run).getTime() - earliest(run).getTime()) / MINUTE),
        );
        const orders = ordersOf(run);
        signals.push({
          type: 'repeated_reason',
          title: 'Varias cancelaciones seguidas con el mismo motivo',
          explanation: `${orders.length} ventas en ${minutes} min con el motivo «${run[0].reason?.trim()}».`,
          person: run[0].person.name,
          at: latest(run),
          amount: total(run),
          orders,
        });
      }
    }
  }

  // 5. Reasons that say nothing, one case per person and text.
  const meaningless = new Map<string, ReversalRow[]>();
  for (const row of rows) {
    if (!isMeaninglessReason(row.reason)) continue;
    const key = `${row.person.id}:${normalizeReason(row.reason)}`;
    meaningless.set(key, [...(meaningless.get(key) ?? []), row]);
  }
  for (const list of meaningless.values()) {
    signals.push({
      type: 'meaningless_reason',
      title: 'Motivo que no explica nada',
      explanation: `Se escribió «${list[0].reason?.trim()}» como motivo.`,
      person: list[0].person.name,
      at: latest(list),
      amount: total(list),
      orders: ordersOf(list),
    });
  }

  return signals.sort(
    (a, b) =>
      ORDER.indexOf(a.type) - ORDER.indexOf(b.type) ||
      b.at.getTime() - a.at.getTime(),
  );
}

/** Somebody else sold or collected in the sales of the report. */
function worksWithOthers(
  personId: number,
  sales: ReadonlyMap<number, SaleContext>,
): boolean {
  return [...sales.values()].some((sale) =>
    [sale.seller, sale.collector].some((p) => !!p && p.id > 0 && p.id !== personId),
  );
}

function latest(rows: readonly ReversalRow[]): Date {
  return rows.reduce((max, r) => (r.at > max ? r.at : max), rows[0].at);
}

function earliest(rows: readonly ReversalRow[]): Date {
  return rows.reduce((min, r) => (r.at < min ? r.at : min), rows[0].at);
}

/** Groups of rows whose sales follow each other inside the window. */
function runsWithin(rows: readonly ReversalRow[]): ReversalRow[][] {
  const sorted = [...rows].sort((a, b) => a.at.getTime() - b.at.getTime());
  const runs: ReversalRow[][] = [];
  let run: ReversalRow[] = [];
  const flush = () => {
    if (new Set(run.map((r) => r.order_id)).size >= REPEATED_MIN_SALES) runs.push(run);
    run = [];
  };
  for (const row of sorted) {
    if (
      run.length &&
      row.at.getTime() - run[0].at.getTime() > REPEATED_WINDOW_MINUTES * MINUTE
    ) {
      flush();
    }
    run.push(row);
  }
  flush();
  return runs;
}

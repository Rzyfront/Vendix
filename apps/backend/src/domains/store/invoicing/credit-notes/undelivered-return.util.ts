import { Prisma } from '@prisma/client';
import {
  ORDER_ROUTE_RETURNS,
  orderLineOf,
  paidReturnIds,
  replacedUnits,
  routeUnitsOf,
  withoutReplaced,
} from '../../dispatch-routes/utils/route-returned-units.util';
import { VendixHttpException } from '../../../../common/errors';
import { VOID_REFUND_STATES } from '../utils/order-kept-lines.util';
import { CreditNoteBalanceService } from './credit-note-balance.service';
import { readManualItems, type ManualReturnItem } from './manual-return-note.util';
import type { CreateInvoiceNoteItemDto } from './dto/create-invoice-note-item.dto';
import { isDianUnitCode } from '../providers/dian-direct/constants/dian-unit-codes';

/**
 * QUI-1383 — lo que volvió de una entrega parcial y la factura sí cobró.
 *
 * Una devolución queda por decidir cuando la ruta ya cerró, la orden tiene una
 * factura de venta viva que cobró esas unidades y ninguna nota las descontó.
 */

/** Facturas de venta que admiten nota crédito, desde que tienen número. */
export const BILLED_SALE_WHERE = {
  invoice_type: { in: ['sales_invoice', 'export_invoice'] },
  status: { in: ['validated', 'sent', 'accepted'] },
} satisfies Prisma.invoicesWhereInput;

/**
 * Nota que todavía responde por la devolución. Una rechazada por la DIAN se puede
 * corregir y reenviar: solo anularla (o borrar el borrador) deja decidir otra vez.
 */
export const OPEN_RETURN_NOTE_WHERE = {
  status: { notIn: ['cancelled', 'voided'] },
} satisfies Prisma.invoicesWhereInput;

/** Notas vivas que documentan un reembolso: la suya o una hecha a mano que lo incluye. */
export const REFUND_NOTES_SELECT = {
  invoices: {
    where: { invoice_type: 'credit_note', ...OPEN_RETURN_NOTE_WHERE },
    select: { id: true },
  },
  credit_note_answers: {
    where: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } },
    select: { credit_note_id: true, is_included: true },
  },
} satisfies Prisma.refundsSelect;

const STOP_SELECT = {
  id: true,
  settled_at: true,
  partial_collection_mode: true,
  route: { select: { id: true, route_number: true } },
  dispatch_note: {
    select: { id: true, dispatch_number: true, order_id: true, invoice_id: true },
  },
  return_dispatch_note: {
    select: {
      id: true,
      dispatch_number: true,
      status: true,
      dispatch_note_items: {
        orderBy: { id: 'asc' },
        select: {
          sales_order_item_id: true,
          product_id: true,
          product_variant_id: true,
          dispatched_quantity: true,
          product: { select: { name: true } },
        },
      },
      return_resolution: {
        select: { decision: true, credit_note_id: true, debt_applied_amount: true },
      },
      return_manual_notes: {
        where: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          items: true,
          amount: true,
          debt_applied_amount: true,
          credit_note: {
            select: { id: true, invoice_number: true, status: true, total_amount: true },
          },
        },
      },
    },
  },
} satisfies Prisma.dispatch_route_stopsSelect;

type StopRow = Prisma.dispatch_route_stopsGetPayload<{ select: typeof STOP_SELECT }>;

export interface PlanOrderLine {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string | null;
  /** Lo que se cobró por la línea; en $0 es un regalo y la factura no la lleva. */
  total_price?: unknown;
}

export interface PlanInvoice {
  id: number;
  created_at: Date | null;
  items: ReadonlyArray<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
    description: string | null;
    source_order_item_id: number | null;
    /** Unidades que la factura todavía admite en una nota. */
    available: number;
  }>;
  /**
   * Notas vivas de esta factura que no son de una devolución de ruta. También las
   * que siguen en borrador: al enviarse descuentan las mismas unidades.
   */
  credits: ReadonlyArray<{
    id: number;
    /** La DIAN todavía no la acepta. */
    is_open: boolean;
    created_at: Date | null;
    /** Corrige un reembolso, no una corrección hecha a mano. */
    of_refund: boolean;
    /** Por línea de la orden, las reembolsadas que NO volvieron con la ruta. */
    kept?: ReadonlyMap<number, number>;
    lines: ReadonlyMap<number, number>;
  }>;
}

export interface PlanReturn {
  id: number;
  /** «Recaudar solo lo entregado»: lo que volvió nunca se cobró. */
  uncollected: boolean;
  /** El cliente la pagó: un reembolso por unidades la cubre primero. */
  paid: boolean;
  settled_at: Date | null;
  /** Factura propia de la remisión, si la tiene. */
  invoice_id: number | null;
  items: ReadonlyArray<{
    sales_order_item_id: number | null;
    product_id: number;
    product_variant_id: number | null;
    dispatched_quantity: number;
  }>;
}

export interface UndeliveredPlan {
  invoice_id: number;
  /** Vacío = otra nota ya las descuenta (`open_note_id` o `is_credited`). */
  lines: Array<{ source_invoice_item_id: number; quantity: number }>;
  /** Nota sin aceptar, hecha por otro camino, que ya lleva todo lo que volvió. */
  open_note_id?: number;
  /** Notas aceptadas, hechas por otro camino, ya descontaron todo lo que volvió. */
  is_credited?: boolean;
}

const units = (value: number): number => Math.round(value * 10_000) / 10_000;
const numberOf = (row: { id: number; invoice_number: string | null }): string =>
  row.invoice_number || `#${row.id}`;
const isFree = (line: PlanOrderLine): boolean =>
  line.total_price != null && Number(line.total_price) <= 0;
const isBefore = (a: Date | null | undefined, b: Date | null | undefined): boolean =>
  !!a && !!b && a < b;

/**
 * Qué líneas de qué factura descuenta cada devolución. Reglas:
 *
 *  - Una factura hecha después de una ruta cobrada «solo lo entregado» ya salió
 *    sin esas unidades.
 *  - Si lo que volvió estaba pagado, un reembolso cubre primero lo que volvió por la ruta (la
 *    misma convención de `unitsBackByRoute`): si es anterior a la factura, ella
 *    ya salió sin esas unidades; si tiene nota crédito, ya están descontadas.
 *  - Una nota hecha a mano después de la entrega también las descuenta, aunque
 *    siga en borrador.
 *  - Lo que volvió de una línea en $0, o de una que no se puede distinguir de
 *    ella, no se propone: la factura nunca lo cobró.
 */
export function planUndeliveredReturns(input: {
  order_lines: ReadonlyArray<PlanOrderLine>;
  refunds: ReadonlyArray<{
    created_at: Date | null;
    items: ReadonlyArray<{ order_item_id: number; quantity: number }>;
  }>;
  invoices: ReadonlyArray<PlanInvoice>;
  /** Las que siguen sin nota propia, de la más antigua a la más nueva. */
  returns: ReadonlyArray<PlanReturn>;
  /** Se llena con lo que una nota que no es de un reembolso ya descontó de cada una. */
  noted?: Map<number, Map<number, number>>;
  /** Se llena con las notas que ya descontaron algo de cada una. */
  covering?: Map<number, Set<number>>;
}): Map<number, UndeliveredPlan> {
  const result = new Map<number, UndeliveredPlan>();
  const available = new Map<number, number>();
  for (const item of input.invoices.flatMap((invoice) => invoice.items)) {
    available.set(item.id, item.available);
  }
  /** Lo que otra devolución ya tomó de un mismo crédito o reembolso. */
  const used = new Map<string, number>();

  for (const ret of input.returns) {
    const own = input.invoices.filter((invoice) => invoice.id === ret.invoice_id);
    const candidates = (own.length ? own : input.invoices).filter(
      (invoice) => !(ret.uncollected && isBefore(ret.settled_at, invoice.created_at)),
    );
    let best: {
      plan: UndeliveredPlan;
      total: number;
      used: Map<string, number>;
      noted: Map<number, number>;
    } | null = null;

    for (const invoice of candidates) {
      // Las aceptadas primero: un borrador solo cuenta por lo que ellas no cubren.
      const credits = [...invoice.credits].sort(
        (a, b) => Number(a.is_open) - Number(b.is_open) || a.id - b.id,
      );
      const spent = new Map<string, number>();
      const taken = new Map<number, number>();
      const noted = new Map<number, number>();
      let open_note_id: number | undefined;
      /** Descuenta hasta `wanted` de una bolsa compartida. */
      const absorb = (key: string, size: number, wanted: number): number => {
        const free = size - (used.get(key) ?? 0) - (spent.get(key) ?? 0);
        const amount = Math.max(0, Math.min(free, wanted));
        if (amount > 0) spent.set(key, (spent.get(key) ?? 0) + amount);
        return amount;
      };

      for (const item of ret.items) {
        const line_id = orderLineOf(item, input.order_lines);
        const line = input.order_lines.find((row) => row.id === line_id);
        const same = input.order_lines.filter(
          (row) =>
            row.product_id === item.product_id &&
            (row.product_variant_id ?? null) === (item.product_variant_id ?? null),
        );
        if (line ? isFree(line) : same.some(isFree)) continue;
        let left = Number(item.dispatched_quantity);
        if (!ret.uncollected && line_id != null) {
          const refunded = input.refunds
            .filter((refund) => isBefore(refund.created_at, invoice.created_at))
            .flatMap((refund) => refund.items)
            .filter((row) => row.order_item_id === line_id)
            .reduce((sum, row) => sum + Number(row.quantity), 0);
          left -= absorb(`refund:${invoice.id}:${line_id}`, refunded, left);
        }
        const matches = invoice.items.filter((row) =>
          row.source_order_item_id != null
            ? row.source_order_item_id === line_id
            : row.product_id != null
              ? row.product_id === item.product_id &&
                (row.product_variant_id == null ||
                  row.product_variant_id === (item.product_variant_id ?? null))
              : !!line?.product_name &&
                (row.description ?? '').trim() === line.product_name.trim(),
        );
        // El mismo producto en varias líneas (otro precio): la factura las copia
        // en el mismo orden, sin las de $0.
        const twins = same.filter((row) => !isFree(row));
        const billed =
          twins.length > 1 && twins.length === matches.length
            ? matches.filter((_, index) => twins[index].id === line_id)
            : matches;
        for (const row of billed) {
          for (const note of credits) {
            if (isBefore(note.created_at, ret.settled_at)) continue;
            if (note.of_refund && !ret.paid) continue;
            const amount = absorb(
              `credit:${note.id}:${row.id}`,
              (note.lines.get(row.id) ?? 0) - (note.kept?.get(line_id ?? 0) ?? 0),
              left,
            );
            left -= amount;
            if (amount > 0 && !note.of_refund && line_id != null) {
              noted.set(line_id, (noted.get(line_id) ?? 0) + amount);
            }
            if (amount > 0 && note.is_open) open_note_id ??= note.id;
          }
        }
        for (const row of billed) {
          const free = (available.get(row.id) ?? 0) - (taken.get(row.id) ?? 0);
          const amount = units(Math.max(0, Math.min(free, left)));
          if (amount <= 0) continue;
          taken.set(row.id, units((taken.get(row.id) ?? 0) + amount));
          left -= amount;
        }
      }

      const total = [...taken.values()].reduce((sum, quantity) => sum + quantity, 0);
      if (total <= 0 && best) continue;
      if (!best || total > best.total) {
        best = {
          total,
          used: spent,
          noted,
          plan: {
            invoice_id: invoice.id,
            lines: [...taken].map(([source_invoice_item_id, quantity]) => ({
              source_invoice_item_id,
              quantity,
            })),
            ...(total <= 0 && open_note_id != null
              ? { open_note_id }
              : total <= 0 && [...spent.keys()].some((key) => key.startsWith('credit:'))
                ? { is_credited: true }
                : {}),
          },
        };
      }
    }

    if (!best) continue;
    if (best.noted.size > 0) input.noted?.set(ret.id, best.noted);
    const covering = [...best.used.keys()].filter((key) => key.startsWith('credit:'));
    if (covering.length > 0) {
      input.covering?.set(ret.id, new Set(covering.map((key) => Number(key.split(':')[1]))));
    }
    for (const [key, amount] of best.used) used.set(key, (used.get(key) ?? 0) + amount);
    if (best.total <= 0 && best.plan.open_note_id == null && !best.plan.is_credited) continue;
    for (const line of best.plan.lines) {
      available.set(
        line.source_invoice_item_id,
        (available.get(line.source_invoice_item_id) ?? 0) - line.quantity,
      );
    }
    result.set(ret.id, best.plan);
  }
  return result;
}

export interface ReturnNote {
  id: number;
  invoice_number: string;
  status: string;
  total_amount: Prisma.Decimal;
}

/** Nota hecha a mano que lleva unidades de esta devolución. */
export interface ManualReturnNote {
  id: number;
  note: ReturnNote;
  items: ManualReturnItem[];
  /** Valor de esas unidades dentro de la nota. */
  amount: number;
  debt_applied_amount: number | null;
}

export interface UndeliveredReturn {
  id: number;
  dispatch_number: string;
  status: string;
  uncollected: boolean;
  /** «Solo lo entregado» y sin abono que lo cubra: un reembolso no es de aquí. */
  is_unpaid: boolean;
  settled_at: Date | null;
  route: { id: number; route_number: string };
  /** Remisión original. */
  dispatch_note: { id: number; dispatch_number: string };
  order_id: number;
  items: Array<{ order_item_id: number | null; product_name: string; quantity: number }>;
  decision: string | null;
  debt_applied_amount: Prisma.Decimal | null;
  /** Nota viva que la corrige. */
  credit_note: (ReturnNote & { related_invoice_id: number | null }) | null;
  /**
   * Nota sin aceptar hecha por otro camino (la de un reembolso o una manual) que
   * ya lleva estas unidades: no se propone otra.
   */
  other_note: ReturnNote | null;
  /** Notas aceptadas hechas por otro camino ya la descontaron completa. */
  is_credited: boolean;
  /** Notas hechas a mano desde la factura que llevan parte (o todo) de ella. */
  manual_notes?: ManualReturnNote[];
  /** Por línea de la factura, lo que ya llevan sus notas vivas. */
  noted_lines?: Array<ManualReturnItem & { note: ReturnNote }>;
  /** Por línea de la orden, lo descontado por notas viejas que no se registraron. */
  untracked_units?: ReadonlyMap<number, number>;
  /** Notas vivas hechas por otro camino que descontaron todo o parte de ella. */
  covering_notes?: ReturnNote[];
  /** Lo que quedaba por resolver ya se le envió al cliente sin cobrarlo (o va en camino). */
  replaced: boolean;
  /** Lo que lleva su reposición viva, aunque sea una parte; sin ella no viene. */
  replaced_items?: UndeliveredReturn['items'];
  /** Lo que volvió, sin lo repuesto ni lo que lleva una nota hecha a mano. */
  open_items?: UndeliveredReturn['items'];
  /** Lo que falta descontar de la factura; `null` = nada que decidir. */
  proposal: {
    invoice: {
      id: number;
      invoice_number: string;
      status: string;
      /** Tiene una nota vieja que no se puede leer: no se propone otra. */
      is_unreadable: boolean;
    };
    items: CreateInvoiceNoteItemDto[];
    /** Línea de la orden de cada línea de la factura que se descuenta. */
    order_items?: Record<number, number | null>;
  } | null;
}

/** El cliente de la tienda, o una transacción suya con la orden bloqueada. */
type ReturnsReader = Pick<
  Prisma.TransactionClient,
  'dispatch_route_stops' | 'dispatch_notes' | 'orders' | 'invoices'
>;

/** Devoluciones de ruta de unas órdenes, con lo que cada una le debe a la factura. */
export async function loadUndeliveredReturns(
  prisma: ReturnsReader,
  balance: Pick<CreditNoteBalanceService, 'credited'>,
  input: {
    store_id: number;
    order_ids: readonly number[];
    /** También las órdenes canceladas o reembolsadas por completo. */
    include_closed_orders?: boolean;
  },
): Promise<UndeliveredReturn[]> {
  const { store_id } = input;
  if (input.order_ids.length === 0) return [];
  const stops = await prisma.dispatch_route_stops.findMany({
    where: {
      result: 'partial',
      route: { store_id, status: 'closed' },
      dispatch_note: { store_id, order_id: { in: [...input.order_ids] } },
      return_dispatch_note: { store_id, status: { in: ['confirmed', 'received'] } },
    },
    orderBy: [{ settled_at: 'asc' }, { id: 'asc' }],
    select: STOP_SELECT,
  });
  if (stops.length === 0) return [];

  const order_ids = [...new Set(stops.map((stop) => stop.dispatch_note.order_id!))];
  const linked_ids = stops.flatMap(
    (stop) => stop.return_dispatch_note?.return_resolution?.credit_note_id ?? [],
  );
  const [orders, invoices, linked] = await Promise.all([
    prisma.orders.findMany({
      where: {
        id: { in: order_ids },
        store_id,
        ...(input.include_closed_orders ? {} : { state: { notIn: ['cancelled', 'refunded'] } }),
      },
      select: {
        id: true,
        dispatch_notes: ORDER_ROUTE_RETURNS,
        order_items: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            product_name: true,
            variant_attributes: true,
            total_price: true,
          },
        },
        refunds: {
          where: { state: { notIn: [...VOID_REFUND_STATES] } },
          select: {
            id: true,
            created_at: true,
            refund_items: {
              select: { order_item_id: true, quantity: true, route_returned_quantity: true },
            },
          },
        },
      },
    }),
    prisma.invoices.findMany({
      where: {
        store_id,
        AND: [
          BILLED_SALE_WHERE,
          {
            OR: [
              { order_id: { in: order_ids } },
              { id: { in: stops.flatMap((stop) => stop.dispatch_note.invoice_id ?? []) } },
            ],
          },
        ],
      },
      orderBy: { id: 'desc' },
      select: {
        id: true,
        order_id: true,
        invoice_number: true,
        status: true,
        created_at: true,
        invoice_items: {
          orderBy: { id: 'asc' },
          select: {
            id: true,
            product_id: true,
            product_variant_id: true,
            description: true,
            quantity: true,
            unit_price: true,
            total_amount: true,
            unit_code: true,
            financial_source_line: { select: { source_order_item_id: true, kind: true } },
          },
        },
      },
    }),
    prisma.invoices.findMany({
      where: { id: { in: linked_ids }, invoice_type: 'credit_note', ...OPEN_RETURN_NOTE_WHERE },
      select: {
        id: true,
        invoice_number: true,
        status: true,
        total_amount: true,
        related_invoice_id: true,
        invoice_items: { select: { source_invoice_item_id: true, quantity: true } },
      },
    }),
  ]);

  const replaced = await replacedUnits(prisma, store_id, stops);

  const plan_invoices = new Map<number, Awaited<ReturnType<typeof readPlanInvoice>>>();
  for (const invoice of invoices) {
    plan_invoices.set(
      invoice.id,
      await readPlanInvoice(prisma, balance, invoice, new Set(linked_ids)),
    );
  }

  const own_notes = linked.map((note) => ({ ...note, invoice_number: numberOf(note) }));
  const manualOf = (stop: StopRow): ManualReturnNote[] =>
    (stop.return_dispatch_note!.return_manual_notes ?? []).flatMap((row) =>
      row.credit_note
        ? {
            id: row.id,
            note: { ...row.credit_note, invoice_number: numberOf(row.credit_note) },
            items: readManualItems(row.items),
            amount: Number(row.amount),
            debt_applied_amount:
              row.debt_applied_amount == null ? null : Number(row.debt_applied_amount),
          }
        : [],
    );
  // Lo que una nota a mano ya lleva de una devolución no descuenta otra distinta.
  const manual_units = new Map<string, number>();
  for (const { note, items } of stops.flatMap(manualOf)) {
    for (const item of items) {
      const key = `${note.id}:${item.source_invoice_item_id}`;
      manual_units.set(key, (manual_units.get(key) ?? 0) + item.quantity);
    }
  }
  const noteOf = (stop: StopRow) =>
    own_notes.find(
      (note) => note.id === stop.return_dispatch_note!.return_resolution?.credit_note_id,
    ) ?? null;
  const untracked = new Map<number, Map<number, number>>();
  const covering = new Map<number, Set<number>>();
  const rows: UndeliveredReturn[] = [];
  for (const order of orders) {
    const own_stops = stops.filter((stop) => stop.dispatch_note.order_id === order.id);
    const order_invoices = invoices.filter(
      (invoice) =>
        invoice.order_id === order.id ||
        own_stops.some((stop) => stop.dispatch_note.invoice_id === invoice.id),
    );
    const paid_ids = paidReturnIds(order);
    /** Lo que volvió sin las unidades de las notas a mano y, luego, sin las repuestas. */
    const openOf = (stop: StopRow) => {
      const ret = stop.return_dispatch_note!;
      const unnoted = withoutManualUnits(
        ret.dispatch_note_items,
        manualOf(stop),
        order.order_items,
      );
      return { unnoted, open: withoutReplaced(unnoted, replaced.get(ret.id)) };
    };
    const plans = planUndeliveredReturns({
      noted: untracked,
      covering,
      order_lines: order.order_items,
      refunds: order.refunds.map((refund) => ({
        created_at: refund.created_at,
        items: refund.refund_items.map((item) => ({
          order_item_id: item.order_item_id,
          quantity: routeUnitsOf(item),
        })),
      })),
      invoices: order_invoices.map((invoice) => {
        const planned = plan_invoices.get(invoice.id)!;
        return {
          ...planned,
          credits: planned.credits.map((note) => ({
            ...note,
            lines: new Map(
              [...note.lines].map(([id, quantity]) => [
                id,
                units(quantity - (manual_units.get(`${note.id}:${id}`) ?? 0)),
              ]),
            ),
            kept: keptUnits(order.refunds.filter((refund) => note.refund_ids.includes(refund.id))),
          })),
        };
      }),
      returns: own_stops
        .filter((stop) => !noteOf(stop))
        .map((stop) => ({
          id: stop.return_dispatch_note!.id,
          uncollected: stop.partial_collection_mode === 'delivered_only',
          paid:
            stop.partial_collection_mode !== 'delivered_only' ||
            paid_ids.has(stop.return_dispatch_note!.id),
          settled_at: stop.settled_at,
          invoice_id: stop.dispatch_note.invoice_id,
          items: openOf(stop).open,
        })),
    });
    for (const stop of own_stops) {
      const ret = stop.return_dispatch_note!;
      const plan = plans.get(ret.id);
      const own_note = noteOf(stop);
      const manual_notes = manualOf(stop);
      // Si no queda nada por descontar, responde la nota a mano que la lleva.
      const by_manual = !own_note && !plan?.lines.length && manual_notes.length > 0;
      const open_manual = manual_notes.find(({ note }) => note.status !== 'accepted')?.note;
      const invoice = plan && order_invoices.find((row) => row.id === plan.invoice_id);
      const items = ret.dispatch_note_items.map((item) => {
        const order_item_id = orderLineOf(item, order.order_items);
        const line = order.order_items.find((row) => row.id === order_item_id);
        return {
          order_item_id,
          product_name: [line?.product_name ?? item.product.name, line?.variant_attributes]
            .filter(Boolean)
            .join(' · '),
          quantity: Number(item.dispatched_quantity),
        };
      });
      const { unnoted, open } = openOf(stop);
      const has_replacement = replaced.has(ret.id);
      rows.push({
        id: ret.id,
        dispatch_number: ret.dispatch_number,
        status: ret.status,
        uncollected: stop.partial_collection_mode === 'delivered_only',
        is_unpaid: stop.partial_collection_mode === 'delivered_only' && !paid_ids.has(ret.id),
        settled_at: stop.settled_at,
        route: stop.route,
        dispatch_note: {
          id: stop.dispatch_note.id,
          dispatch_number: stop.dispatch_note.dispatch_number,
        },
        order_id: order.id,
        items,
        decision: ret.return_resolution?.decision ?? null,
        debt_applied_amount: ret.return_resolution?.debt_applied_amount ?? null,
        credit_note: own_note,
        other_note:
          (plan?.open_note_id != null &&
            plan_invoices
              .get(plan.invoice_id)
              ?.notes.find((note) => note.id === plan.open_note_id)) ||
          (by_manual && open_manual) ||
          null,
        is_credited: !!plan?.is_credited || (by_manual && !open_manual && !plan?.open_note_id),
        manual_notes,
        noted_lines: [
          ...(own_note?.invoice_items ?? []).flatMap((item) =>
            item.source_invoice_item_id == null
              ? []
              : {
                  order_item_id: null,
                  source_invoice_item_id: item.source_invoice_item_id,
                  quantity: Number(item.quantity),
                  note: own_note!,
                },
          ),
          ...manual_notes.flatMap(({ note, items }) => items.map((item) => ({ ...item, note }))),
        ],
        untracked_units: untracked.get(ret.id),
        covering_notes: order_invoices
          .flatMap((row) => plan_invoices.get(row.id)!.notes)
          .filter(
            (note) =>
              covering.get(ret.id)?.has(note.id) && !['cancelled', 'voided'].includes(note.status),
          ),
        replaced: has_replacement && open.every((item) => Number(item.dispatched_quantity) <= 0),
        ...(has_replacement
          ? {
              replaced_items: items
                .map((item, index) => ({
                  ...item,
                  quantity: units(
                    Number(unnoted[index].dispatched_quantity) -
                      Number(open[index].dispatched_quantity),
                  ),
                }))
                .filter((item) => item.quantity > 0),
            }
          : {}),
        open_items: items.map((item, index) => ({
          ...item,
          quantity: Number(open[index].dispatched_quantity),
        })),
        proposal:
          plan?.lines.length && invoice
            ? {
                invoice: {
                  id: invoice.id,
                  invoice_number: numberOf(invoice),
                  status: invoice.status,
                  is_unreadable: plan_invoices.get(invoice.id)!.is_unreadable,
                },
                items: plan.lines.map((line) => {
                  const source = invoice.invoice_items.find(
                    (item) => item.id === line.source_invoice_item_id,
                  )!;
                  const unit_code = source.unit_code?.trim();
                  return {
                    source_invoice_item_id: source.id,
                    quantity: line.quantity,
                    unit_price: Number(source.unit_price),
                    ...(unit_code && isDianUnitCode(unit_code) ? { unit_code } : {}),
                  };
                }),
                order_items: Object.fromEntries(
                  plan.lines.map(({ source_invoice_item_id: id }) => {
                    const source = invoice.invoice_items.find((item) => item.id === id)!;
                    return [
                      id,
                      source.financial_source_line?.source_order_item_id ??
                        orderLineOfBilled(source, ret.dispatch_note_items, order.order_items),
                    ];
                  }),
                ),
              }
            : null,
      });
    }
  }
  return rows;
}

/** Lo que falta de una devolución después de las unidades que ya lleva una nota a mano. */
function withoutManualUnits<
  T extends {
    sales_order_item_id: number | null;
    product_id: number;
    product_variant_id: number | null;
    dispatched_quantity: number;
  },
>(items: readonly T[], notes: readonly ManualReturnNote[], lines: readonly PlanOrderLine[]): T[] {
  if (notes.length === 0) return [...items];
  const taken = manualUnitsByLine(notes.flatMap((row) => row.items));
  return items.map((item) => ({
    ...item,
    dispatched_quantity: takeUnits(
      taken,
      orderLineOf(item, lines),
      Number(item.dispatched_quantity),
    ),
  }));
}

/** Unidades por línea de la orden. */
export function manualUnitsByLine(items: readonly ManualReturnItem[]): Map<number | null, number> {
  const result = new Map<number | null, number>();
  for (const { order_item_id, quantity } of items) {
    result.set(order_item_id, (result.get(order_item_id) ?? 0) + quantity);
  }
  return result;
}

/** Descuenta de la bolsa lo que quepa y devuelve lo que queda de `quantity`. */
export function takeUnits(
  pool: Map<number | null, number>,
  line_id: number | null,
  quantity: number,
): number {
  const taken = Math.min(pool.get(line_id) ?? 0, quantity);
  if (taken > 0) pool.set(line_id, units((pool.get(line_id) ?? 0) - taken));
  return units(quantity - taken);
}

/** Línea de la orden que devolvió la ruta y cobró esta línea de la factura. */
function orderLineOfBilled(
  billed: { product_id: number | null; product_variant_id: number | null; description: string | null },
  returned: NonNullable<StopRow['return_dispatch_note']>['dispatch_note_items'],
  lines: ReadonlyArray<PlanOrderLine>,
): number | null {
  for (const item of returned) {
    const line_id = orderLineOf(item, lines);
    const line = lines.find((row) => row.id === line_id);
    const is_same =
      billed.product_id != null
        ? billed.product_id === item.product_id &&
          (billed.product_variant_id == null ||
            billed.product_variant_id === (item.product_variant_id ?? null))
        : !!line?.product_name && (billed.description ?? '').trim() === line.product_name.trim();
    if (is_same && !(line && isFree(line))) return line_id;
  }
  return null;
}

/** Por línea, las unidades de esos reembolsos que tenía el cliente. */
function keptUnits(
  refunds: ReadonlyArray<{
    refund_items: ReadonlyArray<{
      order_item_id: number;
      quantity: unknown;
      route_returned_quantity: number | null;
    }>;
  }>,
): Map<number, number> {
  const kept = new Map<number, number>();
  for (const item of refunds.flatMap((refund) => refund.refund_items)) {
    const units = Number(item.quantity) - routeUnitsOf(item);
    if (units > 0) kept.set(item.order_item_id, (kept.get(item.order_item_id) ?? 0) + units);
  }
  return kept;
}

/** Rebaja, ajuste de precio o descuento comercial: cambia el valor, no volvió nada. */
const PRICE_CONCEPTS = ['3', '4', '5', '6'];
const isPriceOnly = (note: {
  note_concept_code: string | null;
  refund_id: number | null;
  refund_answers: readonly unknown[];
}): boolean =>
  PRICE_CONCEPTS.includes(note.note_concept_code ?? '') &&
  note.refund_id == null &&
  note.refund_answers.length === 0;

async function readPlanInvoice(
  prisma: ReturnsReader,
  balance: Pick<CreditNoteBalanceService, 'credited'>,
  invoice: {
    id: number;
    status: string;
    created_at: Date | null;
    invoice_items: ReadonlyArray<{
      id: number;
      product_id: number | null;
      product_variant_id: number | null;
      description: string | null;
      quantity: unknown;
      total_amount: unknown;
      financial_source_line: { source_order_item_id: number | null; kind: string } | null;
    }>;
  },
  linked_ids: ReadonlySet<number>,
): Promise<
  Omit<PlanInvoice, 'credits'> & {
    credits: Array<PlanInvoice['credits'][number] & { refund_ids: number[] }>;
    is_unreadable: boolean;
    notes: ReturnNote[];
  }
> {
  // Antes de que la DIAN la acepte no hay notas: su saldo es lo facturado.
  let credited: Awaited<ReturnType<typeof balance.credited>> | null = null;
  let is_unreadable = false;
  if (invoice.status === 'accepted') {
    try {
      credited = await balance.credited(invoice.id);
    } catch (error) {
      // Una nota vieja sin sus líneas no tumba la lista de toda la ruta.
      if (!(error instanceof VendixHttpException)) throw error;
      is_unreadable = true;
    }
  }
  const consumed = new Map((credited?.notes ?? []).map((note) => [note.credit_note_id, note]));
  // `credited` deja fuera los borradores y las rechazadas: siguen vivos.
  const notes = await prisma.invoices.findMany({
    where: {
      related_invoice_id: invoice.id,
      invoice_type: 'credit_note',
      id: { notIn: [...linked_ids] },
      OR: [OPEN_RETURN_NOTE_WHERE, { id: { in: [...consumed.keys()] } }],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      invoice_number: true,
      status: true,
      total_amount: true,
      created_at: true,
      note_concept_code: true,
      refund_id: true,
      refund_answers: { where: { is_included: true }, select: { refund_id: true } },
      invoice_items: { select: { source_invoice_item_id: true, quantity: true } },
    },
  });
  return {
    id: invoice.id,
    is_unreadable,
    created_at: invoice.created_at,
    items: invoice.invoice_items
      .filter(
        (item) => item.financial_source_line?.kind !== 'shipping' && Number(item.total_amount) > 0,
      )
      .map((item) => {
        const line = credited?.lines.get(item.id);
        return {
          id: item.id,
          product_id: item.product_id,
          product_variant_id: item.product_variant_id,
          description: item.description,
          source_order_item_id: item.financial_source_line?.source_order_item_id ?? null,
          available: line
            ? line.invoiced_quantity.minus(line.credited_quantity).toNumber()
            : Number(item.quantity),
        };
      }),
    notes: notes.map((note) => ({ ...note, invoice_number: numberOf(note) })),
    credits: notes.filter((note) => !isPriceOnly(note)).map((note) => {
      const lines = new Map<number, number>();
      const read = consumed.get(note.id);
      if (read) for (const [id, line] of read.lines) lines.set(id, line.quantity.toNumber());
      else {
        for (const { source_invoice_item_id: id, quantity } of note.invoice_items) {
          if (id != null) lines.set(id, (lines.get(id) ?? 0) + Number(quantity));
        }
      }
      return {
        id: note.id,
        is_open: note.status !== 'accepted',
        created_at: note.created_at,
        of_refund: note.refund_id != null || note.refund_answers.length > 0,
        refund_ids: [
          ...new Set([
            ...(note.refund_id != null ? [note.refund_id] : []),
            ...note.refund_answers.map((answer) => answer.refund_id),
          ]),
        ],
        lines,
      };
    }),
  };
}

/**
 * Nota de una devolución de ruta (la suya o una hecha a mano que lleva parte) que
 * ya descuenta (o va a descontar) unidades de este reembolso. El reembolso cubre lo que la persona dijo que había vuelto por la
 * ruta (sin ese dato, primero eso), así que
 * una nota guiada por él las descontaría dos veces. `whole` = lo cubre todo.
 */
export async function returnNoteOfRefund(
  prisma: Pick<
    Prisma.TransactionClient,
    'dispatch_route_stops' | 'dispatch_notes' | 'orders' | 'order_items' | 'refunds'
  >,
  refund: {
    id: number;
    order_id: number;
    /** Un reembolso anterior a la entrega no puede ser de lo que volvió en ella. */
    created_at?: Date | null;
    refund_items: ReadonlyArray<{
      order_item_id: number;
      quantity: unknown;
      route_returned_quantity?: number | null;
    }>;
  },
): Promise<{
  id: number;
  invoice_number: string | null;
  status: string;
  whole: boolean;
} | null> {
  const rows = refund.refund_items.filter((row) => Number(row.quantity) > 0);
  if (rows.length === 0) return null;
  const note_select = {
    id: true,
    invoice_number: true,
    status: true,
    refund_answers: { select: { refund_id: true, is_included: true } },
  } satisfies Prisma.invoicesSelect;
  const noted = await prisma.dispatch_route_stops.findMany({
    where: {
      result: 'partial',
      dispatch_note: { order_id: refund.order_id },
      return_dispatch_note: {
        OR: [
          { return_resolution: { is: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } } } },
          { return_manual_notes: { some: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } } } },
        ],
      },
    },
    orderBy: [{ settled_at: 'asc' }, { id: 'asc' }],
    select: {
      settled_at: true,
      partial_collection_mode: true,
      return_dispatch_note: {
        select: {
          id: true,
          store_id: true,
          dispatch_note_items: {
            orderBy: { id: 'asc' },
            select: {
              sales_order_item_id: true,
              product_id: true,
              product_variant_id: true,
              dispatched_quantity: true,
            },
          },
          return_resolution: { select: { credit_note: { select: note_select } } },
          return_manual_notes: {
            where: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } },
            orderBy: { id: 'asc' },
            select: { items: true, credit_note: { select: note_select } },
          },
        },
      },
    },
  });
  const is_uncollected = (stop: (typeof noted)[number]) =>
    stop.partial_collection_mode === 'delivered_only';
  // Lo que nunca se pagó no es lo que cubre un reembolso por unidades.
  const paid_ids = noted.some(is_uncollected)
    ? paidReturnIds(
        (await prisma.orders.findFirst({
          where: { id: refund.order_id },
          select: { dispatch_notes: ORDER_ROUTE_RETURNS },
        })) ?? {},
      )
    : new Set<number>();
  const stops = noted.filter(
    (stop) =>
      (!is_uncollected(stop) || paid_ids.has(stop.return_dispatch_note!.id)) &&
      !isBefore(refund.created_at, stop.settled_at),
  );
  if (stops.length === 0) return null;
  const [lines, earlier] = await Promise.all([
    prisma.order_items.findMany({
      where: { order_id: refund.order_id },
      select: { id: true, product_id: true, product_variant_id: true },
    }),
    prisma.refunds.findMany({
      where: {
        order_id: refund.order_id,
        id: { lt: refund.id },
        state: { notIn: [...VOID_REFUND_STATES] },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        created_at: true,
        refund_items: {
          select: { order_item_id: true, quantity: true, route_returned_quantity: true },
        },
      },
    }),
  ]);

  // Lo repuesto no está en la nota de la devolución: lo tiene el cliente.
  const own_stops = stops.filter((stop) => stop.return_dispatch_note!.return_resolution?.credit_note);
  const replaced = own_stops.length
    ? await replacedUnits(prisma, own_stops[0].return_dispatch_note!.store_id, own_stops)
    : undefined;

  type LinkedNote = { id: number; invoice_number: string | null; status: string };
  /** Unidades que lleva cada nota, por línea de la orden. */
  const pools = stops.flatMap((stop) => {
    const ret = stop.return_dispatch_note!;
    const manual = (ret.return_manual_notes ?? []).flatMap((row) =>
      row.credit_note
        ? {
            note: row.credit_note as LinkedNote,
            settled_at: stop.settled_at,
            // Las unidades se ligaron sin las de los reembolsos por los que se preguntó.
            denied: new Set((row.credit_note.refund_answers ?? []).map((answer) => answer.refund_id)),
            left: manualUnitsByLine(readManualItems(row.items)),
          }
        : [],
    );
    const own = ret.return_resolution?.credit_note;
    if (!own || ['cancelled', 'voided'].includes(own.status)) return manual;
    const by_manual = manualUnitsByLine(
      (ret.return_manual_notes ?? []).flatMap((row) => readManualItems(row.items)),
    );
    const left = new Map<number | null, number>();
    const unnoted = ret.dispatch_note_items.map((item) => ({
      ...item,
      dispatched_quantity: takeUnits(
        by_manual,
        orderLineOf(item, lines),
        Number(item.dispatched_quantity),
      ),
    }));
    for (const item of withoutReplaced(unnoted, replaced?.get(ret.id))) {
      const id = orderLineOf(item, lines);
      left.set(id, (left.get(id) ?? 0) + item.dispatched_quantity);
    }
    return [
      {
        note: own as LinkedNote,
        settled_at: stop.settled_at,
        // La persona dijo que ese reembolso es otra devolución.
        denied: new Set(
          (own.refund_answers ?? [])
            .filter((answer) => !answer.is_included)
            .map((answer) => answer.refund_id),
        ),
        left,
      },
      ...manual,
    ];
  });
  let note: LinkedNote | null = null;
  /** Toma de las notas las unidades de una línea reembolsada y dice cuántas eran. */
  const cover = (
    row: { id?: number; created_at?: Date | null },
    line: (typeof rows)[number],
  ): number => {
    let pending = routeUnitsOf(line);
    let covered = 0;
    for (const pool of pools) {
      if (isBefore(row.created_at, pool.settled_at) || pool.denied.has(row.id ?? 0)) continue;
      const rest = takeUnits(pool.left, line.order_item_id, pending);
      if (rest < pending && row === refund) note ??= pool.note;
      covered += pending - rest;
      pending = rest;
    }
    return covered;
  };
  for (const row of earlier) for (const line of row.refund_items) cover(row, line);
  let whole = true;
  for (const line of rows) {
    if (units(cover(refund, line)) < Number(line.quantity)) whole = false;
  }
  if (!note) return null;
  const { id, invoice_number, status } = note as LinkedNote;
  return { id, invoice_number, status, whole };
}

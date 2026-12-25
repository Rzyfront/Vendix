import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ReturnReplacementService } from '../../dispatch-notes/return-replacement.service';
import type { ReturnReplacementView } from '../../dispatch-notes/utils/return-replacement.util';
import { CreditNotesService } from '../../invoicing/credit-notes/credit-notes.service';
import {
  OPEN_RETURN_NOTE_WHERE,
  takeUnits,
  type UndeliveredReturn,
} from '../../invoicing/credit-notes/undelivered-return.util';
import { VOID_REFUND_STATES } from '../../invoicing/utils/order-kept-lines.util';
import { OrderFlowService } from '../../orders/order-flow/order-flow.service';
import { getSettledOrderAmount } from '../../payments/services/payment-validator.service';
import { replacedUnits } from '../utils/route-returned-units.util';
import { creditPaidAmount } from '../../payments/utils/order-balance-sync.util';
import {
  REFUND_OF_ORDER_SELECT,
  chosenMoneyBack,
  manualPartId,
  planReturnMoney,
  refundsByReturn,
} from './undelivered-return-money.util';

export type UndeliveredReturnStatus =
  /** Nadie ha decidido. */
  | 'pending'
  /** Se repone después; la factura no cambia. */
  | 'replacement_pending'
  /** La reposición ya se creó y no ha llegado al cliente. */
  | 'replacement_open'
  /** Hay nota crédito y la DIAN no la ha aceptado. */
  | 'note_open'
  /** La nota quedó aceptada y falta devolverle dinero al cliente. */
  | 'refund_due';

export interface UndeliveredReturnView {
  id: number;
  dispatch_number: string;
  status: UndeliveredReturnStatus;
  order: { id: number; order_number: string };
  route: { id: number; route_number: string };
  dispatch_note: { id: number; dispatch_number: string };
  invoice: { id: number; invoice_number: string } | null;
  credit_note: { id: number; invoice_number: string; status: string } | null;
  replacement: ReturnReplacementView | null;
  items: Array<{ product_name: string; quantity: number }>;
  /** Valor de la nota con sus impuestos. */
  tax_amount: number | null;
  total_amount: number | null;
  debt_reduction: number;
  refund_due: number;
  /** ¿Se puede hacer la nota ya? Si no, por qué. */
  can_credit: boolean;
  credit_blocked_reason: string | null;
  /** ¿Se puede reponer sin cobrar? */
  can_replace: boolean;
  /** Lo que se repondría, solo si es menos de lo que volvió. */
  replace_items: Array<{ product_name: string; quantity: number }> | null;
}

const WAITING_DIAN = 'La nota crédito se puede hacer cuando la DIAN acepte la factura.';
const NO_PREVIEW = 'No se pudo preparar la nota crédito. Hazla desde la factura.';
const DELIVERED_NOTE = ['delivered', 'invoiced'];
const DELIVERED_ORDER = ['delivered', 'finished'];

/** QUI-1383 — entregas parciales de órdenes ya facturadas: qué falta resolver. */
@Injectable()
export class UndeliveredReturnsService {
  private readonly logger = new Logger(UndeliveredReturnsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly creditNotes: CreditNotesService,
    private readonly replacements: ReturnReplacementService,
    private readonly orderFlow: OrderFlowService,
  ) {}

  /** Lo que sigue abierto de una orden o de una ruta. Lo resuelto no se lista. */
  async list(query: { order_id?: number; route_id?: number }): Promise<UndeliveredReturnView[]> {
    const order_ids = await this.orderIds(query);
    if (order_ids.length === 0) return [];
    let rows = await this.creditNotes.undeliveredReturns(order_ids);
    // El aviso de aceptación se pudo perder: la deuda se corrige una sola vez.
    if (await this.applyMissedNotes(rows)) {
      rows = await this.creditNotes.undeliveredReturns(order_ids);
    }
    const views = await this.toViews(rows);
    return query.route_id ? views.filter((view) => view.route.id === query.route_id) : views;
  }

  /** «Orden de devolución» o «Decidir después». La nota la crea facturación. */
  async decide(return_id: number, decision: 'replacement' | 'later'): Promise<void> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const stop = await this.prisma.dispatch_route_stops.findFirst({
      where: { return_dispatch_note_id: return_id },
      select: { dispatch_note: { select: { order_id: true } } },
    });
    const order_id = stop?.dispatch_note?.order_id;
    const view = order_id
      ? (await this.list({ order_id })).find((row) => row.id === return_id)
      : undefined;
    const allowed =
      view?.status === 'pending' || view?.status === 'replacement_pending';
    if (!allowed || (decision === 'replacement' && !view.can_replace)) {
      throw new VendixHttpException(ErrorCodes.INVOICING_RETURN_NOTE_001);
    }

    // Lo que se decide es lo que queda sin reponer: una reposición a la vista no estorba.
    const has_replacement = !!(
      view.replacement?.replacement ?? view.replacement?.replacement_order
    );
    await this.prisma.$transaction(async (tx) => {
      // El mismo bloqueo que usan la nota crédito y la reposición.
      await tx.$queryRaw`
        SELECT id FROM dispatch_notes
        WHERE id = ${return_id} AND store_id = ${store_id}
        FOR UPDATE
      `;
      const noted = await tx.dispatch_return_resolutions.findFirst({
        where: { return_dispatch_note_id: return_id, credit_note: { is: OPEN_RETURN_NOTE_WHERE } },
        select: { id: true },
      });
      const replaced = await replacedUnits(tx, store_id, [{ return_dispatch_note: { id: return_id } }]);
      if (noted || (!has_replacement && replaced.has(return_id))) {
        throw new VendixHttpException(ErrorCodes.INVOICING_RETURN_NOTE_001);
      }
      if (decision === 'later') {
        await tx.dispatch_return_resolutions.deleteMany({
          where: { return_dispatch_note_id: return_id },
        });
        return;
      }
      const data = {
        decision: 'replacement',
        credit_note_id: null,
        debt_applied_amount: null,
        decided_by_user_id: context?.user_id ?? null,
        updated_at: new Date(),
      };
      await tx.dispatch_return_resolutions.upsert({
        where: { return_dispatch_note_id: return_id },
        create: { ...data, return_dispatch_note_id: return_id },
        update: data,
      });
    });
  }

  private async orderIds(query: { order_id?: number; route_id?: number }): Promise<number[]> {
    if (query.order_id) return [query.order_id];
    if (!query.route_id) return [];
    const stops = await this.prisma.dispatch_route_stops.findMany({
      where: { route_id: query.route_id, result: 'partial' },
      select: { dispatch_note: { select: { order_id: true } } },
    });
    return [
      ...new Set<number>(
        stops.flatMap((stop: (typeof stops)[number]) => stop.dispatch_note?.order_id ?? []),
      ),
    ];
  }

  private async applyMissedNotes(rows: readonly UndeliveredReturn[]): Promise<boolean> {
    const store_id = RequestContextService.getStoreId();
    const missed = new Set(
      rows.flatMap((row) => [
        ...(row.credit_note?.status === 'accepted' && row.debt_applied_amount == null
          ? [row.credit_note.id]
          : []),
        ...(row.manual_notes ?? [])
          .filter(({ note, debt_applied_amount }) => note.status === 'accepted' && debt_applied_amount == null)
          .map(({ note }) => note.id),
      ]),
    );
    let applied = false;
    for (const note_id of missed) {
      if (!store_id) break;
      try {
        await this.orderFlow.applyReturnCreditNote(note_id, store_id);
        applied = true;
      } catch (error) {
        this.logger.error(
          `Credit note #${note_id} not applied to its order: ${(error as Error).message}`,
        );
      }
    }
    return applied;
  }

  private async toViews(rows: readonly UndeliveredReturn[]): Promise<UndeliveredReturnView[]> {
    const relevant = rows.filter(
      (row) =>
        row.credit_note ||
        row.other_note ||
        row.replaced_items ||
        row.proposal ||
        row.manual_notes?.length,
    );
    if (relevant.length === 0) return [];
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: [...new Set(relevant.map((row) => row.order_id))] } },
      select: {
        id: true,
        store_id: true,
        order_number: true,
        grand_total: true,
        payment_form: true,
        remaining_balance: true,
        payments: {
          select: {
            id: true,
            state: true,
            amount: true,
            withheld_amount: true,
            paid_at: true,
            gateway_response: true,
          },
        },
        refunds: {
          where: { state: { notIn: [...VOID_REFUND_STATES] } },
          orderBy: { id: 'asc' },
          select: REFUND_OF_ORDER_SELECT,
        },
      },
    });

    const views: UndeliveredReturnView[] = [];
    for (const order of orders) {
      const own = await Promise.all(
        relevant
          .filter((row) => row.order_id === order.id)
          .map(async (row) => ({ row, preview: await this.preview(row) })),
      );
      const is_credit = order.payment_form === '2';
      // Una nota que lleva varias devoluciones cuenta una vez en el dinero.
      const counted = new Set<number>();
      const values = own.map(({ row, preview }) => {
        const note = noteOf(row);
        const is_repeated = !!note && counted.has(note.id);
        if (note) counted.add(note.id);
        return {
          row,
          note,
          total: is_repeated
            ? null
            : note
              ? Number(note.total_amount)
              : (preview?.total_amount ?? null),
          // La deuda solo baja con la nota de la devolución.
          debt_applied: note && !row.credit_note
            ? 0
            : row.debt_applied_amount == null
              ? null
              : Number(row.debt_applied_amount),
        };
      });
      // Lo que lleva una nota a mano va aparte, con su propio valor y su descuento.
      const parts = own.flatMap(({ row }) =>
        (row.manual_notes ?? []).map((part) => ({ row, part, id: manualPartId(part.id) })),
      );
      // Lo que se repuso o nunca se pagó no es lo que cubre un reembolso.
      const refunded = refundsByReturn(
        order.refunds,
        [
          ...parts
            .filter(({ row }) => !row.is_unpaid)
            .map(({ row, part, id }) => ({
              id,
              settled_at: row.settled_at,
              note_id: null,
              manual_note_id: part.note.id,
              total: part.amount,
              debt_applied: part.debt_applied_amount,
              items: part.items,
            })),
          ...values
            .filter(({ row }) => !row.replaced && !row.is_unpaid)
            .map(({ row, note, total, debt_applied }) => ({
              id: row.id,
              settled_at: row.settled_at,
              note_id: note?.id ?? null,
              total,
              debt_applied,
              items: row.open_items ?? row.items,
            })),
        ],
      );
      const money = planReturnMoney({
        order: {
          is_credit,
          grand_total: order.grand_total,
          remaining_balance: order.remaining_balance,
          // A crédito también cuenta lo abonado en Cuentas por cobrar.
          paid: is_credit
            ? await creditPaidAmount(this.prisma as unknown as Prisma.TransactionClient, order)
            : getSettledOrderAmount(order).minus(chosenMoneyBack(order.refunds)),
        },
        rows: [
          ...parts.map(({ part, id }) => ({
            id,
            total: part.amount,
            has_note: true,
            debt_applied: part.debt_applied_amount,
            refunded: refunded.get(id)?.amount ?? 0,
          })),
          ...values.map(({ row, note, total, debt_applied }) => ({
            id: row.id,
            total,
            has_note: !!note,
            debt_applied,
            refunded: refunded.get(row.id)?.amount ?? 0,
          })),
        ],
      });

      for (const { row, preview } of own) {
        const manual = row.manual_notes ?? [];
        // Mientras falte decidir se ve solo eso; ya resuelta, todas sus notas juntas.
        const shown = row.proposal
          ? [money.get(row.id)]
          : [money.get(row.id), ...manual.map((part) => money.get(manualPartId(part.id)))];
        const amounts = {
          debt_reduction: sumMoney(shown.map((item) => item?.debt_reduction)),
          refund_due: sumMoney(shown.map((item) => item?.refund_due)),
        };
        const note = row.credit_note ?? row.other_note ?? (row.proposal ? null : manual.at(-1)?.note) ?? null;
        const replacement =
          (note && !row.replaced_items) || row.uncollected
            ? null
            : await this.replacements.describe({
                id: row.id,
                subtype: 'customer_return',
                reason: null,
                related_dispatch_id: null,
              });
        const status = statusOf(row, replacement, {
          refund_due: amounts.refund_due,
          is_refunded: !!refunded.get(row.id)?.is_whole,
        });
        if (!status) continue;

        const own_note = noteOf(row);
        const total = own_note
          ? Number(own_note.total_amount)
          : note
            ? sumMoney(manual.map((part) => part.amount))
            : (preview?.total_amount ?? null);
        const accepted = row.proposal?.invoice.status === 'accepted';
        views.push({
          id: row.id,
          dispatch_number: row.dispatch_number,
          status,
          order: { id: order.id, order_number: order.order_number },
          route: row.route,
          dispatch_note: row.dispatch_note,
          invoice: row.proposal && {
            id: row.proposal.invoice.id,
            invoice_number: row.proposal.invoice.invoice_number,
          },
          credit_note: note && {
            id: note.id,
            invoice_number: note.invoice_number,
            status: note.status,
          },
          replacement,
          // La nota descuenta lo que falta, que puede ser menos de lo que volvió.
          items:
            status === 'replacement_open'
              ? namesOf(row.replaced_items ?? [])
              : preview
                ? preview.lines.map((line) => ({
                    product_name: line.description,
                    quantity: line.quantity,
                  }))
                : unreplacedItems(row),
          tax_amount: preview?.tax_amount ?? null,
          total_amount: total,
          ...amounts,
          can_credit: !!row.proposal && accepted && !!preview,
          credit_blocked_reason:
            !row.proposal || (accepted && preview) ? null : accepted ? NO_PREVIEW : WAITING_DIAN,
          can_replace:
            !note &&
            !row.replaced &&
            !!replacement?.destinations.standalone.available,
          replace_items:
            !row.replaced_items &&
            replacement?.owed_units?.some(
              (quantity, index) => quantity < (row.items[index]?.quantity ?? 0),
            )
              ? owedItems(row, replacement)
              : null,
        });
      }
    }
    return views;
  }

  private async preview(row: UndeliveredReturn) {
    if (!row.proposal || row.proposal.invoice.is_unreadable) return null;
    try {
      return await this.creditNotes.previewNote(row.proposal.invoice.id, row.proposal.items);
    } catch (error) {
      this.logger.warn(
        `Credit note preview failed for return #${row.id}: ${(error as Error).message}`,
      );
      return null;
    }
  }
}

const sumMoney = (values: ReadonlyArray<number | undefined>): number =>
  Math.round(values.reduce<number>((sum, value) => sum + (value ?? 0) * 100, 0)) / 100;

/** La nota que vale completa por esta devolución; una hecha a mano se cuenta por partes. */
function noteOf(row: UndeliveredReturn) {
  if (row.credit_note) return row.credit_note;
  const is_manual = row.manual_notes?.some(({ note }) => note.id === row.other_note?.id);
  return is_manual ? null : row.other_note;
}

const namesOf = (items: UndeliveredReturn['items']) =>
  items.map(({ product_name, quantity }) => ({ product_name, quantity }));

/** Lo que volvió, sin lo que se repuso. */
function unreplacedItems(row: UndeliveredReturn) {
  const sent = new Map<number | null, number>();
  for (const item of row.replaced_items ?? []) {
    sent.set(item.order_item_id, (sent.get(item.order_item_id) ?? 0) + item.quantity);
  }
  return namesOf(
    row.items.map((item) => ({
      ...item,
      quantity: takeUnits(sent, item.order_item_id, item.quantity),
    })),
  ).filter((item) => item.quantity > 0);
}

/** Lo que falta reponer: sin las unidades ya reembolsadas o descontadas con una nota. */
function owedItems(row: UndeliveredReturn, replacement: ReturnReplacementView | null) {
  return row.items
    .map(({ product_name, quantity }, index) => ({
      product_name,
      quantity: replacement?.owed_units?.[index] ?? quantity,
    }))
    .filter((item) => item.quantity > 0);
}

function statusOf(
  row: UndeliveredReturn,
  replacement: ReturnReplacementView | null,
  { refund_due, is_refunded }: { refund_due: number; is_refunded: boolean },
): UndeliveredReturnStatus | null {
  const is_replacing = !!row.replaced_items && !isDelivered(replacement);
  if (row.credit_note) {
    if (row.credit_note.status !== 'accepted') return 'note_open';
    if (refund_due > 0) return 'refund_due';
    return is_replacing ? 'replacement_open' : null;
  }
  // Hecha por otro camino: lleva estas unidades aunque la DIAN no la acepte aún.
  if (row.other_note) return 'note_open';
  // Aceptadas las notas a mano, puede faltar devolver el dinero de esas unidades.
  const settled = refund_due > 0 && row.manual_notes?.length ? 'refund_due' : null;
  // Si lo que falta ya se reembolsó, su nota puede esperar a que llegue la reposición.
  if (is_replacing && (!row.proposal || is_refunded)) return 'replacement_open';
  if (!row.proposal) return settled;
  // Con una reposición, la decisión de reponer ya se cumplió: lo que queda es otra cosa.
  return row.decision === 'replacement' && !row.replaced_items
    ? 'replacement_pending'
    : 'pending';
}

/** La reposición ya está en manos del cliente. */
function isDelivered(replacement: ReturnReplacementView | null): boolean {
  return replacement?.replacement
    ? DELIVERED_NOTE.includes(replacement.replacement.status ?? '')
    : DELIVERED_ORDER.includes(replacement?.replacement_order?.state ?? '');
}

import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { REFUND_LEDGER_STATES } from '../../orders/order-flow/services/refund-calculation.service';
import { awaitsGatewayConfirmation } from '../../payments/utils/gateway-refund-claim.util';
import {
  assertRefundBilledInInvoice,
  billsOrderLines,
} from '../utils/order-refunded-lines.util';
import { lineIdentityResolver } from '../../accounting/auto-entries/sale-return-union.util';
import { LIVE_REFUND_CREDIT_NOTE_WHERE } from './credit-note-balance.service';

/** The store client, or a transaction of it holding the order row lock. */
type RefundReader = Pick<Prisma.TransactionClient, 'refunds' | 'invoices' | 'order_items'>;

/** Invoice being corrected, as `createNote` and the options endpoint read it. */
export interface RefundOptionsInvoice {
  id: number;
  order_id: number | null;
  invoice_type: string;
  financial_account_id?: number | null;
  created_at?: Date | null;
  invoice_items: ReadonlyArray<{
    id: number;
    product_id: number | null;
    product_variant_id: number | null;
    description: string | null;
    quantity: unknown;
    total_amount: unknown;
    financial_source_line?: {
      source_order_item_id: number | null;
      kind: string;
    } | null;
  }>;
}

/** A refund already made on the sale, as the person sees it. */
export interface RefundOption {
  id: number;
  created_at: Date | null;
  amount: string;
  items: { product_name: string; quantity: number }[];
  /** Credit note that already includes it, if any. */
  included_in: string | null;
}

export interface RefundAnswer {
  refund_id: number;
  is_included: boolean;
}

interface RefundRow {
  id: number;
  value: Prisma.Decimal;
  created_at: Date | null;
  included_in: string | null;
  /** Gives back shipping, and whether it gives back nothing else. */
  shipping: boolean;
  only_shipping: boolean;
  items: {
    order_item_id: number;
    product_id: number | null;
    product_variant_id: number | null;
    product_name: string;
    quantity: number;
    amount: Prisma.Decimal;
  }[];
}

const SALE_INVOICE_TYPES = ['sales_invoice', 'export_invoice'];
/** Pesos of rounding between a refund and the invoice line it returns. */
const ROUNDING = new Prisma.Decimal(1);

/**
 * QUI-1370 — refunds of the sale the person has to answer about when creating a
 * credit note by hand. Left out: those the gateway has not confirmed, those with
 * their own credit note (`invoices.refund_id`), change given back on a delivery
 * route, those this invoice never billed, and money the sale still owes (QUI-1397:
 * the sale did not change). Money left as a discount is asked by what it took off.
 */
async function readRefunds(
  prisma: RefundReader,
  invoice: RefundOptionsInvoice,
): Promise<RefundRow[]> {
  if (invoice.order_id == null || !SALE_INVOICE_TYPES.includes(invoice.invoice_type)) {
    return [];
  }
  const order_id = invoice.order_id;
  const refunds = await prisma.refunds.findMany({
    where: { order_id, state: { in: [...REFUND_LEDGER_STATES] } },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      state: true,
      amount: true,
      subtotal_refund: true,
      tax_refund: true,
      shipping_refund: true,
      refund_method: true,
      gateway_response: true,
      created_at: true,
      order_effect: true,
      order_effect_at: true,
      order_discount_amount: true,
      refund_items: {
        select: {
          order_item_id: true,
          quantity: true,
          refund_amount: true,
          order_items: {
            select: { product_id: true, product_variant_id: true, product_name: true },
          },
        },
      },
    },
  });
  const open = refunds.filter(
    (refund) =>
      refund.refund_method !== 'cash_on_route' &&
      refund.order_effect !== 'owed' &&
      !awaitsGatewayConfirmation(refund),
  );
  if (!open.length) return [];

  const ids = open.map((refund) => refund.id);
  const notes = await prisma.invoices.findMany({
    where: {
      invoice_type: 'credit_note',
      AND: [
        LIVE_REFUND_CREDIT_NOTE_WHERE,
        {
          OR: [
            { refund_id: { in: ids } },
            { refund_answers: { some: { refund_id: { in: ids }, is_included: true } } },
          ],
        },
      ],
    },
    select: {
      id: true,
      invoice_number: true,
      refund_id: true,
      refund_answers: {
        where: { is_included: true },
        select: { refund_id: true },
      },
    },
    orderBy: { id: 'asc' },
  });
  const linked = new Set(notes.map((note) => note.refund_id));

  const rows: RefundRow[] = [];
  for (const refund of open) {
    if (linked.has(refund.id)) continue;
    const discount = new Prisma.Decimal(refund.order_discount_amount ?? 0);
    // The sale went down when it became a discount, which may be after the money left.
    const at = discount.gt(0) ? (refund.order_effect_at ?? refund.created_at) : refund.created_at;
    if (!(await isBilledBy(prisma, { ...invoice, order_id }, { ...refund, created_at: at }))) continue;
    const value = new Prisma.Decimal(refund.subtotal_refund ?? 0)
      .plus(refund.tax_refund ?? 0)
      .plus(refund.shipping_refund ?? 0);
    const holder = notes.find((note) =>
      note.refund_answers.some((answer) => answer.refund_id === refund.id),
    );
    rows.push({
      id: refund.id,
      created_at: refund.created_at,
      // `amount` may also carry the tip, which is not sale value.
      value: !value.isZero() ? value : discount.gt(0) ? discount : new Prisma.Decimal(refund.amount),
      included_in: holder ? holder.invoice_number || `#${holder.id}` : null,
      shipping: Number(refund.shipping_refund ?? 0) > 0,
      only_shipping:
        !refund.refund_items.length &&
        Number(refund.shipping_refund ?? 0) > 0 &&
        Number(refund.subtotal_refund ?? 0) === 0,
      items: refund.refund_items.map((item) => ({
        order_item_id: item.order_item_id,
        product_id: item.order_items?.product_id ?? null,
        product_variant_id: item.order_items?.product_variant_id ?? null,
        product_name: item.order_items?.product_name ?? '',
        quantity: Number(item.quantity),
        amount: new Prisma.Decimal(item.refund_amount ?? 0),
      })),
    });
  }
  return rows;
}

async function isBilledBy(
  prisma: RefundReader,
  invoice: RefundOptionsInvoice & { order_id: number },
  refund: {
    id: number;
    created_at: Date | null;
    refund_items: ReadonlyArray<{ order_item_id: number }>;
  },
): Promise<boolean> {
  // By amount or only shipping: no product tells it apart, so its date does, as
  // in the ledger (`AutoEntryService.orderReturns`).
  if (
    !refund.refund_items.length &&
    refund.created_at &&
    invoice.created_at &&
    refund.created_at < invoice.created_at
  ) {
    return false;
  }
  if (!billsOrderLines(invoice)) {
    // A split account bills its own share of the order lines.
    const billed = new Set(
      invoice.invoice_items.map((item) => item.financial_source_line?.source_order_item_id),
    );
    return (
      !refund.refund_items.length ||
      refund.refund_items.some((item) => billed.has(item.order_item_id))
    );
  }
  try {
    await assertRefundBilledInInvoice(prisma, invoice, refund);
    return true;
  } catch (error) {
    if (error instanceof VendixHttpException) return false;
    throw error;
  }
}

export async function findRefundOptions(
  prisma: RefundReader,
  invoice: RefundOptionsInvoice,
): Promise<RefundOption[]> {
  return (await readRefunds(prisma, invoice)).map((refund) => ({
    id: refund.id,
    created_at: refund.created_at,
    amount: refund.value.toFixed(2),
    items: refund.items.map(({ product_name, quantity }) => ({ product_name, quantity })),
    included_in: refund.included_in,
  }));
}

/**
 * Checks the answers of the person against the refunds the sale has now.
 *
 *  - An included refund that is no longer there (it failed, or got its own
 *    note meanwhile) stops the note: the person has to choose again. So does
 *    one that appeared while the note was open: nobody was asked about it.
 *  - A note cannot include a refund it shares no product nor shipping with.
 *  - «It is another return» cannot be true when the units of the note plus the
 *    refunded ones are worth more than what was billed of that product.
 */
export async function resolveRefundAnswers(
  prisma: RefundReader,
  invoice: RefundOptionsInvoice,
  answers: readonly RefundAnswer[],
  note_lines: ReadonlyArray<{ source_invoice_item_id: number; total_amount: Prisma.Decimal.Value }>,
): Promise<RefundAnswer[]> {
  const refunds = new Map((await readRefunds(prisma, invoice)).map((row) => [row.id, row]));
  const ids = answers.map((answer) => answer.refund_id);
  const gone = answers.filter((row) => row.is_included && !refunds.has(row.refund_id));
  const unasked = [...refunds.keys()].filter((id) => !ids.includes(id));
  if (gone.length || unasked.length || new Set(ids).size !== ids.length) {
    throw new VendixHttpException(ErrorCodes.INVOICING_NOTE_REFUND_001, undefined, {
      related_invoice_id: invoice.id,
      refund_ids: [...gone.map((row) => row.refund_id), ...unasked],
    });
  }
  const valid = answers.filter((row) => refunds.has(row.refund_id));
  await assertIncludedInNote(
    prisma,
    invoice,
    valid.filter((row) => row.is_included).map((row) => refunds.get(row.refund_id)!),
    note_lines,
  );
  assertOtherReturnFits(
    invoice,
    valid.filter((row) => !row.is_included).map((row) => refunds.get(row.refund_id)!),
    note_lines,
  );
  return valid.map(({ refund_id, is_included }) => ({ refund_id, is_included }));
}

async function assertIncludedInNote(
  prisma: RefundReader,
  invoice: RefundOptionsInvoice,
  included: readonly RefundRow[],
  note_lines: ReadonlyArray<{ source_invoice_item_id: number }>,
): Promise<void> {
  // A refund by amount does not say what came back: the person knows.
  const told = included.filter((refund) => refund.items.length || refund.only_shipping);
  if (!told.length || invoice.order_id == null) return;
  const sold = await prisma.order_items.findMany({
    where: { order_id: invoice.order_id },
    select: { id: true, product_id: true, product_variant_id: true, product_name: true },
  });
  const identity = lineIdentityResolver(sold, invoice.invoice_items);
  const source_ids = new Set(note_lines.map((line) => line.source_invoice_item_id));
  const noted = invoice.invoice_items.filter((item) => source_ids.has(item.id));
  const foreign = told.filter(
    (refund) =>
      !identity.bills(noted, [
        ...refund.items.map((item) => identity.ofRefundedItem({ ...item, id: item.order_item_id })),
        ...(refund.shipping ? [identity.refunded_shipping] : []),
      ]),
  );
  if (!foreign.length) return;
  throw new VendixHttpException(ErrorCodes.INVOICING_NOTE_REFUND_004, undefined, {
    related_invoice_id: invoice.id,
    refund_ids: foreign.map((refund) => refund.id),
  });
}

function assertOtherReturnFits(
  invoice: RefundOptionsInvoice,
  others: readonly RefundRow[],
  note_lines: ReadonlyArray<{ source_invoice_item_id: number; total_amount: Prisma.Decimal.Value }>,
): void {
  // By product: a line may have lost its variant when it was edited by hand.
  const add = (map: Map<number, Prisma.Decimal>, key: number, value: Prisma.Decimal.Value) =>
    map.set(key, (map.get(key) ?? new Prisma.Decimal(0)).plus(value));
  const billed = new Map<number, Prisma.Decimal>();
  const product_of = new Map<number, number>();
  for (const item of invoice.invoice_items) {
    if (item.product_id == null || item.financial_source_line) continue;
    product_of.set(item.id, item.product_id);
    add(billed, item.product_id, String(item.total_amount ?? 0));
  }
  const noted = new Map<number, Prisma.Decimal>();
  for (const line of note_lines) {
    const product_id = product_of.get(line.source_invoice_item_id);
    if (product_id !== undefined) add(noted, product_id, line.total_amount);
  }
  const refunded = new Map<number, Prisma.Decimal>();
  for (const item of others.flatMap((refund) => refund.items)) {
    if (item.product_id != null) add(refunded, item.product_id, item.amount);
  }
  for (const [product_id, value] of refunded) {
    const note_value = noted.get(product_id);
    if (!note_value || note_value.isZero()) continue;
    if (note_value.plus(value).greaterThan(billed.get(product_id)!.plus(ROUNDING))) {
      throw new VendixHttpException(ErrorCodes.INVOICING_NOTE_REFUND_002, undefined, {
        related_invoice_id: invoice.id,
        refund_ids: others
          .filter((refund) => refund.items.some((item) => item.product_id === product_id))
          .map((refund) => refund.id),
      });
    }
  }
}

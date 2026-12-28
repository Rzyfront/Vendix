import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  formatStoreDate,
  formatStoreTime,
  resolveStoreTimezone,
} from 'src/common/utils/store-timezone.util';
import { creditUnappliedAmount } from '../../../payments/utils/credit-payment-legs.util';
import { settledPaymentDecimal } from '../../../payments/utils/payment-settled-amount.util';
import {
  resolvePrintGeometry,
  type PrintGeometry,
} from '../../../print-formats/lib/print-geometry';
import {
  attributeRefundTipCents,
  refundTipCents,
} from '../utils/refund-tip.util';
import {
  formatRefundActorName,
  formatRefundMethodLabel,
  formatRefundMoney,
  formatRefundStateLabel,
} from '../utils/refund-labels.util';
import { REFUND_LEDGER_STATES } from './refund-calculation.service';
import { refundedOnCancelledLines } from '../../shared/refund-cancelled-lines.util';

const toCents = (value: Prisma.Decimal.Value | null | undefined): number =>
  new Prisma.Decimal(value ?? 0).times(100).toDecimalPlaces(0).toNumber();

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RefundTicketLineModel {
  order_item_id: number;
  product_name: string;
  quantity: number;
  amount: number;
  amount_formatted: string;
}

export interface RefundTicketDataModel {
  refund_id: number;
  order_id: number;
  order_number: string;
  is_full_refund: boolean;
  /** Verdadero cuando es un reembolso parcial que completa la devolución total de la orden. */
  completes_order: boolean;
  title: 'Reembolso total' | 'Reembolso parcial';
  state: string;
  state_label: string;
  date_formatted: string;
  processed_by: string | null;
  reason: string | null;
  store_name: string;
  store_tax_id: string | null;
  store_address: string | null;
  store_phone: string | null;
  items: RefundTicketLineModel[];
  subtotal_refund: number;
  tax_refund: number;
  shipping_refund: number;
  tip_refund: number;
  /** Residuo sin desglose (reembolso directo del pago o fila antigua). */
  unitemized_refund: number;
  /** Intereses de la venta a crédito devueltos con los productos (QUI-1398). */
  interest_refund: number;
  order_tip_amount: number;
  partial_tip_notice: string | null;
  total_refund: number;
  withholding_reversed: number;
  cash_refund: number;
  refund_method: string | null;
  refund_method_label: string;
  paid_amount: number;
  prior_refunded: number;
  remaining_paid: number;
}

export interface RenderedRefundTicket {
  html: string;
  copies: number;
  paper_format: string;
  geometry: PrintGeometry;
  data: RefundTicketDataModel;
}

/**
 * QUI-1300 — Tiquete impreso individual de un reembolso (58 mm y 80 mm).
 *
 * Lee la fila persistida del reembolso y el historial cronológico de la orden
 * para emitir su propio comprobante (parcial o total) con desglose exacto
 * (productos, impuestos, envío, propina), medio de entrega y resumen de lo
 * pagado / devuelto antes / devuelto ahora / queda pagado. Respeta el kernel
 * `resolvePrintGeometry` (vendix-print-geometry) sin anchos fijos ni cortes.
 */
@Injectable()
export class RefundTicketService {
  private readonly logger = new Logger(RefundTicketService.name);

  constructor(private readonly prisma: StorePrismaService) {}

  async renderRefundTicket(
    orderId: number,
    refundId: number,
    paperOverride?: 'thermal_58' | 'thermal_80',
  ): Promise<RenderedRefundTicket> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      include: {
        stores: {
          select: {
            id: true,
            name: true,
            legal_name: true,
            // El teléfono de la sede vive en `addresses.phone_number`.
            addresses: { take: 1 },
            organizations: { select: { tax_id: true, legal_name: true } },
          },
        },
        order_items: {
          where: { cancelled_at: null },
          select: { id: true, quantity: true },
        },
        payments: {
          where: {
            state: {
              in: ['succeeded', 'captured', 'partially_refunded', 'refunded'],
            },
          },
          orderBy: { id: 'asc' },
          select: {
            id: true,
            amount: true,
            withheld_amount: true,
            gateway_response: true,
            store_payment_method: {
              select: {
                display_name: true,
                system_payment_method: {
                  select: { display_name: true, type: true },
                },
              },
            },
          },
        },
        refunds: {
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
          include: {
            refund_items: {
              include: {
                order_items: {
                  select: {
                    product_name: true,
                    variant_sku: true,
                    cancelled_at: true,
                  },
                },
              },
            },
            users: {
              select: { first_name: true, last_name: true },
            },
            resolvedByUser: {
              select: { first_name: true, last_name: true },
            },
          },
        },
      },
    });

    if (!order) {
      throw new VendixHttpException(
        ErrorCodes.REF_FIND_001,
        `Orden #${orderId} no encontrada`,
      );
    }

    const refunds = order.refunds ?? [];
    const target = refunds.find((r) => r.id === refundId);
    if (!target) {
      throw new VendixHttpException(
        ErrorCodes.REF_FIND_001,
        `Reembolso #${refundId} no encontrado en la orden #${orderId}`,
      );
    }
    // Solo hay comprobante de reembolsos que cuentan en el libro (los mismos
    // estados que muestran el botón): uno fallido o cancelado no entregó dinero.
    if (!(REFUND_LEDGER_STATES as string[]).includes(target.state)) {
      throw new VendixHttpException(
        ErrorCodes.REF_VALIDATE_001,
        'Este reembolso no se completó, así que no tiene tiquete.',
      );
    }

    const tz = await resolveStoreTimezone(this.prisma, order.store_id);
    const { geometry, copies } = await this.resolvePaper(
      order.store_id,
      paperOverride,
    );

    const paidCents = await this.resolvePaidCents(order);

    const ledgerRefunds = refunds.filter((r) =>
      (REFUND_LEDGER_STATES as string[]).includes(r.state),
    );
    const timeOf = (r: (typeof refunds)[number]) =>
      (r.created_at ?? r.requested_at ?? new Date(0)).getTime();
    const chronological = [...ledgerRefunds].sort(
      (a, b) => timeOf(a) - timeOf(b) || a.id - b.id,
    );
    const priorRefunds = chronological.slice(
      0,
      chronological.findIndex((r) => r.id === target.id),
    );
    // Propina de cada fila acotada a la que la orden cobró (0 si no cobró):
    // un reembolso directo del pago no se imprime como propina.
    const tipByRefund = attributeRefundTipCents(chronological, order.tip_amount);

    const priorRefundedCents = priorRefunds.reduce(
      (sum, r) => sum + toCents(r.amount) + toCents(r.interest_refund),
      0,
    );

    const interestCents = toCents(target.interest_refund);
    const amountCents = toCents(target.amount) + interestCents;
    const subtotalCents = toCents(target.subtotal_refund);
    const taxCents = toCents(target.tax_refund);
    const shippingCents = toCents(target.shipping_refund);
    const tipCents = tipByRefund.get(target) ?? 0;
    const unitemizedCents = Math.max(0, refundTipCents(target) - tipCents);
    const withholdingCents = toCents(target.withholding_reversed);
    const cashOutCents = Math.max(0, amountCents - withholdingCents);

    const orderTipCents = toCents(order.tip_amount);
    const remainingPaidCents = Math.max(
      0,
      paidCents - priorRefundedCents - amountCents,
    );

    // Los intereses que la tienda conservó siguen pagados y no dejan el reembolso a medias.
    const keptInterestCents = [...priorRefunds, target].reduce(
      (sum, r) => sum + toCents(r.interest_kept_paid),
      0,
    );
    const nothingLeft = remainingPaidCents <= keptInterestCents;

    // ¿Este reembolso cubrió la totalidad de lo pagado en una sola devolución?
    const targetQtyByItem = new Map<number, number>();
    for (const ri of target.refund_items ?? []) {
      targetQtyByItem.set(
        ri.order_item_id,
        (targetQtyByItem.get(ri.order_item_id) ?? 0) + ri.quantity,
      );
    }
    const allActiveLinesCovered =
      (order.order_items ?? []).length === 0 ||
      (order.order_items ?? []).every(
        (oi) => (targetQtyByItem.get(oi.id) ?? 0) >= oi.quantity,
      );
    const isFullRefund =
      priorRefundedCents === 0 &&
      nothingLeft &&
      (orderTipCents === 0 || tipCents >= orderTipCents) &&
      allActiveLinesCovered;

    const priorTipCents = priorRefunds.reduce(
      (sum, r) => sum + (tipByRefund.get(r) ?? 0),
      0,
    );
    // Avisa solo si, contando este reembolso y los anteriores, todavía queda
    // propina de la orden por devolver. Con reembolsos previos de propina dice
    // también el acumulado, para que el papel no sugiera que solo se devolvió
    // lo de este reembolso.
    const accumulatedTipCents = priorTipCents + tipCents;

    const cumQtyByItem = new Map<number, number>();
    for (const r of [...priorRefunds, target]) {
      for (const ri of r.refund_items ?? []) {
        cumQtyByItem.set(
          ri.order_item_id,
          (cumQtyByItem.get(ri.order_item_id) ?? 0) + ri.quantity,
        );
      }
    }
    const allActiveLinesCumCovered =
      (order.order_items ?? []).length === 0 ||
      (order.order_items ?? []).every(
        (oi) => (cumQtyByItem.get(oi.id) ?? 0) >= oi.quantity,
      );
    const completesOrder =
      !isFullRefund &&
      paidCents > 0 &&
      nothingLeft &&
      (orderTipCents === 0 || accumulatedTipCents >= orderTipCents) &&
      allActiveLinesCumCovered;
    const partialTipNotice =
      orderTipCents > 0 && accumulatedTipCents < orderTipCents
        ? priorTipCents > 0
          ? `Propina devuelta: ${formatRefundMoney(tipCents / 100)} en este reembolso; ${formatRefundMoney(accumulatedTipCents / 100)} de ${formatRefundMoney(orderTipCents / 100)} en total`
          : `Propina devuelta: ${formatRefundMoney(tipCents / 100)} de ${formatRefundMoney(orderTipCents / 100)}`
        : null;

    const payments = order.payments ?? [];
    const linkedPayment =
      (target.payment_id != null
        ? payments.find((p) => p.id === target.payment_id)
        : null) ?? payments[0];
    const originalPaymentLabel =
      linkedPayment?.store_payment_method?.display_name ??
      linkedPayment?.store_payment_method?.system_payment_method?.display_name ??
      null;
    const isSplitPayment = payments.length > 1;
    const refundMethodLabel = formatRefundMethodLabel(target.refund_method, {
      originalPaymentLabel,
      isSplitPayment,
    });

    const eventDate = new Date(
      target.processed_at ?? target.created_at ?? target.requested_at ?? new Date(),
    );
    const dateFormatted = `${formatStoreDate(eventDate, tz)} ${formatStoreTime(eventDate, tz)}`;
    const processedBy =
      formatRefundActorName(target.users) ??
      formatRefundActorName(target.resolvedByUser) ??
      null;

    const store = order.stores;
    const storeAddr = store?.addresses?.[0];
    const storeAddress = storeAddr
      ? [storeAddr.address_line1, storeAddr.address_line2, storeAddr.city]
          .filter(Boolean)
          .join(', ')
      : null;

    const items: RefundTicketLineModel[] = (target.refund_items ?? []).map((ri) => {
      const amt = toCents(ri.refund_amount) / 100;
      return {
        order_item_id: ri.order_item_id,
        product_name: ri.order_items?.product_name ?? 'Producto',
        quantity: ri.quantity,
        amount: amt,
        amount_formatted: formatRefundMoney(amt),
      };
    });

    const data: RefundTicketDataModel = {
      refund_id: target.id,
      order_id: order.id,
      order_number: String(order.order_number),
      is_full_refund: isFullRefund,
      completes_order: completesOrder,
      title: isFullRefund ? 'Reembolso total' : 'Reembolso parcial',
      state: target.state,
      state_label: formatRefundStateLabel(target.state),
      date_formatted: dateFormatted,
      processed_by: processedBy,
      reason: target.reason ?? null,
      store_name: store?.name || 'Vendix',
      store_tax_id: store?.organizations?.tax_id ?? null,
      store_address: storeAddress,
      store_phone: storeAddr?.phone_number ?? null,
      items,
      subtotal_refund: subtotalCents / 100,
      tax_refund: taxCents / 100,
      shipping_refund: shippingCents / 100,
      tip_refund: tipCents / 100,
      unitemized_refund: unitemizedCents / 100,
      interest_refund: interestCents / 100,
      order_tip_amount: orderTipCents / 100,
      partial_tip_notice: partialTipNotice,
      total_refund: amountCents / 100,
      withholding_reversed: withholdingCents / 100,
      cash_refund: cashOutCents / 100,
      refund_method: target.refund_method ?? null,
      refund_method_label: refundMethodLabel,
      paid_amount: paidCents / 100,
      prior_refunded: priorRefundedCents / 100,
      remaining_paid: remainingPaidCents / 100,
    };

    const html = this.buildHtml(data, geometry);
    return {
      html,
      copies,
      paper_format: geometry.format,
      geometry,
      data,
    };
  }

  private async resolvePaidCents(order: {
    id: number;
    store_id: number;
    grand_total: Prisma.Decimal.Value;
    payments?: Array<{
      id: number;
      amount: Prisma.Decimal.Value;
      withheld_amount?: Prisma.Decimal.Value | null;
      gateway_response?: unknown;
    }>;
    refunds?: Array<{
      state: string;
      refund_items?: Array<{
        refund_amount?: Prisma.Decimal.Value | null;
        tax_amount?: Prisma.Decimal.Value | null;
        order_items?: { cancelled_at?: Date | string | null } | null;
      }>;
    }>;
  }): Promise<number> {
    const payments = order.payments ?? [];
    const counted = new Map(
      payments.map((p) => [p.id, settledPaymentDecimal(p)]),
    );
    let paid = payments.reduce(
      // QUI-1287: igual que el cálculo del reembolso, el sobrante «Por
      // conciliar» es del cliente y no cuenta como pagado de la venta.
      (sum, p) => sum.plus(settledPaymentDecimal(p)).minus(creditUnappliedAmount(p)),
      new Prisma.Decimal(0),
    );

    const receivables = await this.prisma.accounts_receivable.findMany({
      where: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
      select: { ar_payments: { select: { payment_id: true, amount: true } } },
    });
    for (const ar of receivables ?? []) {
      for (const abono of ar.ar_payments ?? []) {
        const already =
          abono.payment_id != null ? counted.get(abono.payment_id) : undefined;
        if (already !== undefined) {
          const withheld = new Prisma.Decimal(abono.amount).minus(already);
          if (withheld.greaterThan(0)) paid = paid.plus(withheld);
          continue;
        }
        paid = paid.plus(abono.amount);
      }
    }

    const paidCents = toCents(paid);
    if (paidCents > 0) return paidCents;

    // Respaldo para órdenes sin filas de pago cargadas.
    const ledgerRefunds = (order.refunds ?? []).filter((r) =>
      (REFUND_LEDGER_STATES as string[]).includes(r.state),
    );
    const cancelledRefunded = refundedOnCancelledLines(ledgerRefunds).amount;
    return toCents(new Prisma.Decimal(order.grand_total).plus(cancelledRefunded));
  }

  private async resolvePaper(
    storeId: number,
    paperOverride?: 'thermal_58' | 'thermal_80',
  ): Promise<{ geometry: PrintGeometry; copies: number }> {
    let format = 'thermal_80';
    let width_mm: number | null = null;
    let printable_width_mm: number | null = null;
    let margin_mm: number | null = null;
    let copies = 1;

    try {
      const cfg = await this.prisma.store_print_format_configs.findFirst({
        where: { store_id: storeId, format_type: 'pos_sale_ticket' },
        select: { overrides: true, template: { select: { definition: true } } },
      });
      const basePaper = (cfg?.template?.definition as any)?.paper ?? {};
      const overPaper = (cfg?.overrides as any)?.paper ?? {};
      const merged = { ...basePaper, ...overPaper };
      if (typeof merged.format === 'string' && merged.format) format = merged.format;
      if (typeof merged.width_mm === 'number') width_mm = merged.width_mm;
      if (typeof merged.printable_width_mm === 'number') {
        printable_width_mm = merged.printable_width_mm;
      }
      if (typeof merged.margin_mm === 'number') margin_mm = merged.margin_mm;
      if (typeof merged.copies === 'number' && merged.copies >= 1) {
        copies = Math.min(10, Math.trunc(merged.copies));
      }
    } catch (error) {
      // Sin config legible del Hub se cae a store_settings, pero sin ocultarlo.
      this.logger.warn(
        `No se pudo leer el papel del Hub de impresión de la tienda ${storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (!width_mm && format === 'thermal_80') {
      try {
        const settingsRow = await this.prisma.store_settings.findFirst({
          where: { store_id: storeId },
          select: { settings: true },
        });
        const receipts = (settingsRow?.settings as any)?.receipts;
        const posPrinting = receipts?.printing?.pos_ticket;
        const legacyFmt = posPrinting?.format ?? receipts?.pos_ticket_format;
        if (typeof legacyFmt === 'string' && legacyFmt) format = legacyFmt;
        if (typeof posPrinting?.printable_width_mm === 'number') {
          printable_width_mm = posPrinting.printable_width_mm;
        }
        if (typeof posPrinting?.margin_mm === 'number') {
          margin_mm = posPrinting.margin_mm;
        }
        const cfgCopies = posPrinting?.copies ?? receipts?.pos_ticket_copies;
        if (typeof cfgCopies === 'number' && cfgCopies >= 1) {
          copies = Math.min(10, Math.trunc(cfgCopies));
        }
      } catch {
        // Default 80mm.
      }
    }

    if (paperOverride) {
      format = paperOverride;
      width_mm = paperOverride === 'thermal_58' ? 58 : 80;
      printable_width_mm = null;
    }

    const geometry = resolvePrintGeometry({
      format,
      width_mm,
      printable_width_mm,
      margin_mm,
      is_roll: format === 'thermal_58' || format === 'thermal_80' ? true : null,
    });
    return { geometry, copies };
  }

  /**
   * Genera el documento HTML completo del tiquete de reembolso.
   * Geometría estricta `vendix-print-geometry`: ancho en `content_width_mm`,
   * `table-layout: fixed`, `overflow-wrap: anywhere`, cero `overflow: hidden`.
   */
  buildHtml(data: RefundTicketDataModel, geo: PrintGeometry): string {
    const isNarrow = geo.content_width_mm <= 52;
    const baseFontPx = isNarrow ? 10 : 12;
    const titleFontPx = isNarrow ? 13 : 15;
    // Monoespaciada ≈ 0,6 em por carácter: con estos anchos un monto de 13
    // caracteres («$1.234.567,89») cabe en su columna en 48 y 72 mm, también
    // en la fila del total; en rollo caben además «Cant.» y «12,5x».
    // Si algo no cabe, parte línea: nunca se corta.
    const totalFontPx = isNarrow ? 10.5 : 14;
    const subFontPx = isNarrow ? 9 : 11;
    const col = isNarrow
      ? { qty: 20, prod: 36, amt: 44, lbl: 52, totalAmt: 48 }
      : { qty: geo.is_roll ? 16 : 14, prod: geo.is_roll ? 44 : 46, amt: 40, lbl: 55, totalAmt: 45 };
    const { top, right, bottom, left } = geo.margins;

    const moneyRow = (label: string, amount: number, cls = ''): string =>
      `<tr${cls ? ` class="${cls}"` : ''}><td class="lbl">${escapeHtml(label)}</td><td class="amt">${escapeHtml(formatRefundMoney(amount))}</td></tr>`;

    const itemsRows = data.items
      .map(
        (item) =>
          `<tr>` +
          `<td class="qty">${escapeHtml(item.quantity)}x</td>` +
          `<td class="prod">${escapeHtml(item.product_name)}</td>` +
          `<td class="amt">${escapeHtml(item.amount_formatted)}</td>` +
          `</tr>`,
      )
      .join('');

    const itemsSection =
      data.items.length > 0
        ? `<div class="sec">` +
          `<div class="sec-title">PRODUCTOS DEVUELTOS</div>` +
          `<table class="items">` +
          `<thead><tr><th class="qty">Cant.</th><th class="prod">Producto</th><th class="amt">Valor</th></tr></thead>` +
          `<tbody>${itemsRows}</tbody>` +
          `</table>` +
          `</div>`
        : '';

    const breakdownRows: string[] = [];
    if (data.subtotal_refund > 0) {
      breakdownRows.push(moneyRow('Productos (sin impuestos)', data.subtotal_refund));
    }
    if (data.tax_refund > 0) {
      breakdownRows.push(moneyRow('Impuestos', data.tax_refund));
    }
    if (data.shipping_refund > 0) {
      breakdownRows.push(moneyRow('Envío', data.shipping_refund));
    }
    if (data.tip_refund > 0) {
      breakdownRows.push(moneyRow('Propina', data.tip_refund));
    }
    if (data.unitemized_refund > 0) {
      breakdownRows.push(moneyRow('Sin desglose', data.unitemized_refund));
    }
    if (data.interest_refund > 0) {
      breakdownRows.push(moneyRow('Intereses', data.interest_refund));
    }

    const withholdingRows =
      data.withholding_reversed > 0
        ? `<tr class="sub"><td class="lbl">Retención reversada</td><td class="amt">-${escapeHtml(formatRefundMoney(data.withholding_reversed))}</td></tr>` +
          moneyRow('Entregado al cliente', data.cash_refund, 'total-row')
        : '';

    const partialTipBox = data.partial_tip_notice
      ? `<div class="notice">${escapeHtml(data.partial_tip_notice)}</div>`
      : '';

    const completedOrderNotice = data.completes_order
      ? `<div class="notice">Con este reembolso la orden queda reembolsada por completo.</div>`
      : '';

    const partialBalanceSection = !data.is_full_refund
      ? `<div class="sec">` +
        `<div class="sec-title">RESUMEN DE LA ORDEN</div>` +
        `<table class="totals">` +
        moneyRow('Lo pagado', data.paid_amount) +
        moneyRow('Ya devuelto antes', data.prior_refunded) +
        moneyRow('Devuelto ahora', data.total_refund) +
        moneyRow('Queda pagado', data.remaining_paid, 'strong-row') +
        `</table>` +
        completedOrderNotice +
        `</div>`
      : '';

    const reasonBlock = data.reason
      ? `<div class="meta-line"><strong>Motivo:</strong> ${escapeHtml(data.reason)}</div>`
      : '';

    return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>${escapeHtml(data.title)} · Orden ${escapeHtml(data.order_number)}</title>
<style>
  @page { size: ${geo.page_size}; margin: ${top}mm ${right}mm ${bottom}mm ${left}mm; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  .vx-print-root {
    width: ${geo.content_width_mm}mm;
    max-width: ${geo.content_width_mm}mm;
    margin: 0 auto;
    box-sizing: border-box;
    font-family: monospace;
    font-size: ${baseFontPx}px;
    line-height: 1.38;
    color: #000;
    background: #fff;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .vx-print-root * { box-sizing: border-box; max-width: 100%; }
  .center { text-align: center; }
  .store-name { font-weight: bold; font-size: ${titleFontPx}px; text-align: center; }
  .store-meta { font-size: ${subFontPx}px; text-align: center; }
  .doc-title {
    text-align: center;
    font-weight: bold;
    font-size: ${titleFontPx}px;
    text-transform: uppercase;
    border-top: 1px dashed #000;
    border-bottom: 1px dashed #000;
    padding: 4px 0;
    margin: 6px 0;
  }
  .meta-line { font-size: ${subFontPx}px; margin: 2px 0; }
  .sec { border-top: 1px dashed #000; margin-top: 6px; padding-top: 5px; }
  .sec-title { font-weight: bold; font-size: ${subFontPx}px; margin-bottom: 4px; text-transform: uppercase; }
  table { width: 100%; table-layout: fixed; border-collapse: collapse; }
  th, td { vertical-align: top; padding: 2px 0; overflow-wrap: anywhere; word-break: break-word; }
  th { font-size: ${subFontPx}px; border-bottom: 1px solid #000; text-align: left; }
  .items .qty { width: ${col.qty}%; text-align: left; padding-right: 4px; }
  .items .prod { width: ${col.prod}%; text-align: left; padding-right: 4px; }
  .items .amt { width: ${col.amt}%; text-align: right; }
  .totals .lbl { width: ${col.lbl}%; text-align: left; padding-right: 4px; }
  .totals .amt { width: ${col.totalAmt}%; text-align: right; }
  .total-row td {
    font-weight: bold;
    font-size: ${totalFontPx}px;
    border-top: 1px solid #000;
    padding-top: 4px;
  }
  .strong-row td { font-weight: bold; }
  .method-box {
    margin-top: 5px;
    padding: 3px 0;
    font-size: ${baseFontPx}px;
    font-weight: bold;
  }
  .notice {
    margin-top: 5px;
    padding: 3px 4px;
    border: 1px dashed #000;
    font-size: ${subFontPx}px;
    font-weight: bold;
  }
  .foot {
    margin-top: 8px;
    border-top: 1px dashed #000;
    padding-top: 5px;
    text-align: center;
    font-size: ${subFontPx}px;
  }
</style>
</head>
<body>
<div class="vx-print-root">
  <div class="store-name">${escapeHtml(data.store_name)}</div>
  ${data.store_tax_id ? `<div class="store-meta">NIT: ${escapeHtml(data.store_tax_id)}</div>` : ''}
  ${data.store_address ? `<div class="store-meta">${escapeHtml(data.store_address)}</div>` : ''}
  ${data.store_phone ? `<div class="store-meta">Tel: ${escapeHtml(data.store_phone)}</div>` : ''}

  <div class="doc-title">${escapeHtml(data.title)}</div>

  <div class="meta-line"><strong>Orden:</strong> #${escapeHtml(data.order_number)} · <strong>Reembolso:</strong> #${escapeHtml(data.refund_id)}</div>
  <div class="meta-line"><strong>Fecha:</strong> ${escapeHtml(data.date_formatted)}</div>
  ${data.processed_by ? `<div class="meta-line"><strong>Realizado por:</strong> ${escapeHtml(data.processed_by)}</div>` : ''}
  <div class="meta-line"><strong>Estado:</strong> ${escapeHtml(data.state_label)}</div>
  ${reasonBlock}

  ${itemsSection}

  <div class="sec">
    <div class="sec-title">DETALLE DE LO DEVUELTO</div>
    <table class="totals">
      ${breakdownRows.join('')}
      <tr class="total-row">
        <td class="lbl">Total devuelto</td>
        <td class="amt">${escapeHtml(formatRefundMoney(data.total_refund))}</td>
      </tr>
      ${withholdingRows}
    </table>
    <div class="method-box">Medio de entrega: ${escapeHtml(data.refund_method_label)}</div>
    ${partialTipBox}
  </div>

  ${partialBalanceSection}

  <div class="foot">Comprobante de reembolso · Conserve este tiquete</div>
</div>
</body>
</html>`;
  }
}

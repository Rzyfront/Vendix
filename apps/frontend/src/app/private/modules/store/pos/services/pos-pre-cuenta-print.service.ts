import { Injectable, inject } from '@angular/core';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { computeSuggestedTip } from '../../../../../core/utils/tip-policy.util';
import { grossBeforeDiscount, unsavedOrderTipBase } from '../utils/pos-discount-tax.util';
import type { CartState } from './pos-cart.service';
import { cartOptionLines } from '../models/cart.model';
import type { TicketData, TicketItem } from '../models/ticket.model';
import { PosTicketService } from './pos-ticket.service';
import {
  isLegacyWeightLine,
  isSaleUnitLine,
  resolveSaleQuantity,
} from '../utils/line-units.util';

/** Pre-cuenta de las estaciones de servicio (`buildSessionPreBill`). */
export interface PreCuentaDoc {
  title?: string;
  customerName?: string | null;
  customerDocument?: string | null;
  lines: { qty: number; name: string; total: number; addons?: string[] }[];
  subtotal: number;
  discount: number;
  taxAmount: number;
  withholding: number;
  /** QUI-1362 — propina que `total` ya incluye: sale en su renglón y no se sugiere otra. */
  tip?: number;
  total: number;
  /**
   * QUI-1169 — lo ya pagado (anticipo, abonos) con su método de pago. Sin
   * pagos ni `due` la pre-cuenta se imprime igual que siempre (POS y mesa).
   */
  payments?: { label: string; method?: string | null; amount: number }[];
  /** QUI-1169 — saldo por pagar; 0 imprime «PAGADO». Por defecto: total − pagos. */
  due?: number;
}

/**
 * PSVERSION0001 paso 6 — impresión de Pre-cuenta.
 *
 * Carrito del POS (QUI-1324): «Imprimir ticket» de un carrito que todavía no
 * es orden imprime el TIQUETE POS (`PosTicketService.printPreBillTicket`)
 * armado con los datos del carrito y rotulado «Pre-cuenta». No crea orden, no
 * toca el backend (cero POST /store/orders) y no muta el carrito: `CartState`
 * se lee y se convierte en `TicketData`.
 *
 * `printPreCuentaDoc` (modelo neutro) conserva la plantilla propia de
 * pre-cuenta para las estaciones de servicio; la mesa y el carrito con orden
 * sin cambios pendientes imprimen el tiquete de la orden
 * (`PosTicketService.printOrderTicket`).
 */
/* Tabla de ancho automático: la columna del monto crece hasta que quepa entero y cede el nombre. */
const PRE_CUENTA_PRINT_STYLES = `
  .precuenta { font-family: monospace; width: 100%; margin: 0; padding: 0; box-sizing: border-box; overflow-wrap: anywhere; background: #fff; color: #000; font-size: 12px; line-height: 1.45; }
  .precuenta h1 { font-size: 16px; text-align: center; margin: 0 0 2px; letter-spacing: 1px; }
  .precuenta .store { text-align: center; font-weight: bold; font-size: 13px; }
  .precuenta .meta { text-align: center; font-size: 11px; margin: 2px 0 6px; }
  .precuenta .legend { text-align: center; font-weight: bold; border-top: 1px dashed #000; border-bottom: 1px dashed #000; padding: 4px 0; margin: 6px 0; font-size: 12px; }
  .precuenta table { width: 100%; table-layout: auto; border-collapse: collapse; }
  .precuenta td { vertical-align: top; padding: 1px 0; overflow-wrap: anywhere; }
  .precuenta .qty { width: 14%; white-space: nowrap; padding-right: 6px; }
  .precuenta .amount { width: 36%; text-align: right; white-space: nowrap; }
  .precuenta .totals { margin-top: 6px; border-top: 1px dashed #000; padding-top: 4px; }
  .precuenta .total-row td { font-weight: bold; font-size: 14px; }
  .precuenta .foot { text-align: center; font-size: 11px; margin-top: 8px; }
`;

@Injectable({ providedIn: 'root' })
export class PosPreCuentaPrintService {
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly authFacade = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly posTicket = inject(PosTicketService);

  /**
   * QUI-1324 — botón «Imprimir ticket» del carrito del POS.
   *
   * - Carrito espejo de una orden (`linkedOrderId`) sin cambios pendientes: el
   *   MISMO camino que el detalle de la orden (FE si la tiene; si no, el
   *   tiquete POS de la tienda, con «Pre-cuenta» pequeño mientras no esté
   *   pagada).
   * - Carrito espejo con cambios sin guardar (`hasUnsavedChanges`): la
   *   «Pre-cuenta» del carrito, porque la orden guardada ya no es lo que el
   *   cajero tiene en pantalla.
   * - Carrito sin orden: el tiquete POS con los datos del carrito y
   *   «Pre-cuenta» (nunca factura: no hay venta).
   */
  async printTicket(state: CartState): Promise<void> {
    if (state.linkedOrderId != null && !state.hasUnsavedChanges) {
      await this.posTicket.printOrderTicket(state.linkedOrderId);
      return;
    }
    await this.printPreCuenta(state);
  }

  /**
   * QUI-1324 — imprime el tiquete POS «Pre-cuenta» del carrito sin orden. El
   * estado se copia a `TicketData` en el acto: lecturas posteriores del
   * carrito no afectan al papel y el papel no afecta al carrito.
   */
  async printPreCuenta(state: CartState): Promise<void> {
    await this.posTicket.printPreBillTicket(this.buildTicketData(state));
  }

  /** Imprime una pre-cuenta armada desde un modelo neutro (estaciones de servicio). */
  async printPreCuentaDoc(doc: PreCuentaDoc): Promise<void> {
    await this.documentPrint.print({
      document: 'pos_ticket',
      body: this.buildDocBody(doc),
      title: 'Pre-cuenta',
      styles: PRE_CUENTA_PRINT_STYLES,
      direct: { document: 'pre_bill', documentId: 'service' },
    });
  }

  /**
   * QUI-1324 — el carrito como `TicketData` del tiquete POS (solo lectura, sin
   * red ni mutaciones). Mismas cifras que mostraba la pre-cuenta: líneas con
   * su total, subtotal, descuento, impuestos, retención y el total neto de
   * retención; la propina sugerida es informativa (no suma al TOTAL).
   */
  buildTicketData(state: CartState): TicketData {
    const customer = state.customer;
    const summary = state.summary;
    const withholding = Number(summary?.withholdingAmount ?? 0) || 0;
    const subtotal = Number(summary?.subtotal ?? 0) || 0;
    const taxAmount = Number(summary?.taxAmount ?? 0) || 0;
    const customerName =
      customer?.name?.trim() ||
      [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim() ||
      (customer as { legal_name?: string } | null)?.legal_name?.trim() ||
      customer?.email?.trim() ||
      '';
    const user = this.authFacade.user() as {
      first_name?: string;
      last_name?: string;
      name?: string;
    } | null;
    const cashier =
      [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.name || '';

    const items: TicketItem[] = state.items.map((item) => ({
      id: String(item.id),
      name:
        item.itemType === 'custom'
          ? (item.description ?? 'Ítem personalizado')
          : (item.product?.name ?? 'Ítem'),
      sku: item.variant_sku ?? item.product?.sku ?? '',
      quantity: Number(item.quantity) || 0,
      unitPrice: Number(item.finalPrice ?? 0) || 0,
      totalPrice: Number(item.totalPrice ?? 0) || 0,
      tax: Number(item.taxAmount ?? 0) || 0,
      // QUI-1080/QUI-1096 — la línea pesada o por unidad de venta se imprime
      // en su unidad ("300 g", "2 docena", "0,3 kg"), no como "1" ni "300".
      ...this.saleUnitFields(item),
      // QUI-1277 — adiciones debajo de su producto.
      addons: cartOptionLines(item).map((o) => (o.note ? `${o.label} · ${o.note}` : o.label)),
    }));

    return {
      id: '',
      date: new Date(),
      items,
      subtotal,
      tax: taxAmount,
      discount: Number(summary?.discountAmount ?? 0) || 0,
      total: Math.max(0, (Number(summary?.total ?? 0) || 0) - withholding),
      paymentMethod: '',
      cashier: cashier || undefined,
      customer: {
        name: customerName || 'Consumidor Final',
        taxId: customer?.document_number ?? undefined,
      },
      preBill: true,
      ...(withholding > 0 ? { withholding } : {}),
      ...this.suggestedTipField(
        state.linkedOrderId != null ? unsavedOrderTipBase(summary) : grossBeforeDiscount(summary),
      ),
    };
  }

  /** Unidad de venta de la línea, o nada para la línea por pieza. */
  private saleUnitFields(
    item: CartState['items'][number],
  ): Pick<TicketItem, 'saleUnitCode' | 'saleQuantity' | 'priceUnitCode'> {
    if (isLegacyWeightLine(item)) {
      const unit = item.weight_unit || 'kg';
      return { saleUnitCode: unit, saleQuantity: resolveSaleQuantity(item), priceUnitCode: unit };
    }
    if (isSaleUnitLine(item)) {
      return {
        saleUnitCode: item.sale_unit_code ?? null,
        saleQuantity: resolveSaleQuantity(item),
        priceUnitCode: item.price_unit_code ?? null,
      };
    }
    return {};
  }

  /**
   * Propina sugerida: base = productos brutos (subtotal + impuestos, antes de
   * descuento, sin envío), igual que el backend y que la pre-cuenta anterior.
   */
  private suggestedTipField(grossBase: number): Pick<TicketData, 'suggestedTip'> {
    const policy = this.storeSettings.tipPolicy();
    if (!policy.suggested || !(grossBase > 0)) return {};
    const amount = computeSuggestedTip(policy, grossBase);
    if (!(amount > 0)) return {};
    const label =
      policy.suggested.type === 'percentage'
        ? `Propina sugerida (${policy.suggested.value}%)`
        : 'Propina sugerida';
    return { suggestedTip: { label, amount } };
  }

  private buildDocBody(doc: PreCuentaDoc): string {
    const fmt = (n: number | null | undefined): string =>
      this.currencyService.format(Number(n ?? 0) || 0);
    const user = this.authFacade.user() as {
      store?: { name?: string };
      first_name?: string;
      last_name?: string;
      name?: string;
    } | null;
    const storeName = user?.store?.name ?? '';
    const cashier =
      [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
      user?.name ||
      '';
    const discount = doc.discount;
    const withholding = doc.withholding;
    const total = doc.total;
    // Locale explícito (patrón date.util.ts): el toLocaleString() pelado
    // varía según el entorno del navegador.
    const date = new Date().toLocaleString('es-CO', {
      dateStyle: 'short',
      timeStyle: 'short',
    });

    const lines = doc.lines
      .map((line) => {
        return (
          `<tr><td class="qty">${this.esc(String(line.qty))} x</td>` +
          `<td>${this.esc(line.name)}` +
          // QUI-1277 — adiciones debajo de su producto.
          `${(line.addons ?? []).map((a) => `<div class="meta">+ ${this.esc(a)}</div>`).join('')}</td>` +
          `<td class="amount">${this.esc(fmt(line.total))}</td></tr>`
        );
      })
      .join('');

    const customerName = doc.customerName?.trim() ?? '';
    const customerRow =
      customerName !== ''
        ? `<div class="meta">Cliente: ${this.esc(customerName)}${doc.customerDocument ? ` · ${this.esc(doc.customerDocument)}` : ''}</div>`
        : '';

    const discountRow =
      discount > 0
        ? `<tr><td colspan="2">Descuento aplicado</td><td class="amount">-${this.esc(fmt(discount))}</td></tr>`
        : '';
    // Propina sugerida: base = productos brutos (subtotal + impuestos, antes
    // de descuento, sin envío), igual que el backend.
    const policy = this.storeSettings.tipPolicy();
    const grossBase = doc.subtotal + doc.taxAmount;
    const includedTip = Number(doc.tip ?? 0) || 0;
    const suggestedTip =
      policy.suggested && grossBase > 0 && includedTip <= 0
        ? computeSuggestedTip(policy, grossBase)
        : 0;
    const hasTip = suggestedTip > 0;
    const tipLabel =
      policy.suggested?.type === 'percentage'
        ? `Propina sugerida (${policy.suggested.value}%)`
        : 'Propina sugerida';
    const tipRows = hasTip
      ? `<tr><td colspan="2">${this.esc(tipLabel)}</td><td class="amount">${this.esc(fmt(suggestedTip))}</td></tr>` +
        `<tr class="total-row"><td colspan="2">Total con propina</td><td class="amount">${this.esc(fmt(total + suggestedTip))}</td></tr>`
      : '';
    const includedTipRow =
      includedTip > 0
        ? `<tr><td colspan="2">Propina</td><td class="amount">${this.esc(fmt(includedTip))}</td></tr>`
        : '';
    const withholdingRow =
      withholding > 0
        ? `<tr><td colspan="2">Retención</td><td class="amount">-${this.esc(fmt(withholding))}</td></tr>`
        : '';

    return (
      `<div class="precuenta">` +
      `<h1>${this.esc(doc.title ?? 'PRE-CUENTA')}</h1>` +
      (storeName !== '' ? `<div class="store">${this.esc(storeName)}</div>` : '') +
      `<div class="meta">${this.esc(date)}${cashier !== '' ? ` · ${this.esc(cashier)}` : ''}</div>` +
      customerRow +
      `<div class="legend">PRE-CUENTA — documento no fiscal</div>` +
      `<table>${lines}</table>` +
      `<table class="totals">` +
      `<tr><td colspan="2">Subtotal</td><td class="amount">${this.esc(fmt(doc.subtotal))}</td></tr>` +
      discountRow +
      `<tr><td colspan="2">Impuestos</td><td class="amount">${this.esc(fmt(doc.taxAmount))}</td></tr>` +
      withholdingRow +
      includedTipRow +
      `<tr class="total-row"><td colspan="2">${hasTip ? 'Total sin propina' : 'TOTAL'}</td><td class="amount">${this.esc(fmt(total))}</td></tr>` +
      tipRows +
      `</table>` +
      this.buildPaymentsBlock(doc, fmt) +
      `<div class="foot">Cuenta abierta sujeta a cambios.<br>No constituye factura ni comprobante fiscal.</div>` +
      `</div>`
    );
  }

  /**
   * QUI-1169 — bloque de lo pagado y el saldo: una fila por anticipo/abono con
   * su método, y «SALDO POR PAGAR» o «PAGADO». Vacío sin pagos ni saldo.
   */
  private buildPaymentsBlock(doc: PreCuentaDoc, fmt: (n: number | null | undefined) => string): string {
    const payments = (doc.payments ?? []).filter((p) => (Number(p.amount) || 0) > 0);
    if (!payments.length && doc.due == null) return '';
    const paidCents = payments.reduce((sum, p) => sum + Math.round((Number(p.amount) || 0) * 100), 0);
    const due = doc.due ?? Math.max(0, Math.round(doc.total * 100) - paidCents) / 100;
    const rows = payments
      .map((p) => {
        const label = p.method?.trim() ? `${p.label} (${p.method.trim()})` : p.label;
        return `<tr><td colspan="2">${this.esc(label)}</td><td class="amount">-${this.esc(fmt(p.amount))}</td></tr>`;
      })
      .join('');
    const balanceRow =
      Math.round(due * 100) > 0
        ? `<tr class="total-row"><td colspan="2">SALDO POR PAGAR</td><td class="amount">${this.esc(fmt(due))}</td></tr>`
        : `<tr class="total-row"><td colspan="3">PAGADO</td></tr>`;
    return `<table class="totals">${rows}${balanceRow}</table>`;
  }

  private esc(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

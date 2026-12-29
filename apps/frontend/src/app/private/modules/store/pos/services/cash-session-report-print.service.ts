import { Injectable, inject } from '@angular/core';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../../shared/services/print';
import { PrintUnansweredError } from '../../../../../shared/services/vendix-print/direct-print.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDateTime } from '../../../../../shared/utils/date.util';
import {
  CASH_OUTFLOW_LABELS,
  cashMovementDetail,
  cashBreakdownLines,
  cashDiffLabel,
  cashMethodLabel,
  cashReportHasNew,
  cashReportReturns,
  cashReportSales,
  cashReportTaxes,
} from '../components/cash-session-report.component';
import {
  inBothGroupsNote,
  REVERSALS_FAILED_NOTE,
  unassignedNote,
  uncertainNote,
  type CashSessionCloseReport,
  type SessionReversalKind,
} from './pos-cash-register.service';

const CURRENCY_WAIT_TIMEOUT_MS = 1_000;
const CURRENCY_WAIT_STEP_MS = 50;

const REPORT_PRINT_STYLES = `
  .csr { font-family: monospace; width: 100%; margin: 0; padding: 0; box-sizing: border-box; overflow-wrap: anywhere; background: #fff; color: #000; font-size: 12px; line-height: 1.45; }
  .csr h1 { font-size: 15px; text-align: center; margin: 0 0 2px; letter-spacing: 1px; }
  .csr .store { text-align: center; font-weight: bold; font-size: 13px; }
  .csr .meta { text-align: center; font-size: 11px; margin: 2px 0; }
  .csr h2 { font-size: 12px; margin: 8px 0 2px; padding-top: 4px; border-top: 1px dashed #000; text-transform: uppercase; }
  .csr table { width: 100%; table-layout: fixed; border-collapse: collapse; }
  .csr td { vertical-align: top; padding: 1px 0; overflow-wrap: anywhere; }
  .csr .amount { width: 40%; text-align: right; white-space: nowrap; padding-left: 6px; }
  .csr .note { font-size: 11px; border: 1px solid #000; padding: 2px 4px; margin-top: 4px; }
  .csr .sub td:first-child { padding-left: 8px; }
  .csr .strong td { font-weight: bold; }
  .csr .empty { font-size: 11px; }
  .csr .notes { font-size: 11px; font-style: italic; margin-top: 4px; }
  .csr .sign { margin-top: 26px; }
  .csr .sign div { border-top: 1px solid #000; text-align: center; font-size: 11px; margin-top: 26px; padding-top: 2px; }
`;

/**
 * Imprime el reporte consolidado de una sesión de caja como ticket
 * (`pos_ticket`: hereda papel y copias de la impresora de la tienda). Mismas
 * secciones y cifras que `CashSessionReportComponent`; solo totales.
 */
@Injectable({ providedIn: 'root' })
export class CashSessionReportPrintService {
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly documentPrint = inject(DocumentPrintService);
  private readonly authFacade = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);

  /**
   * Imprime por el Print Gateway (formato configurable `cash_session_close`).
   * Si el gateway no está disponible o falla (resuelve null), cae al render
   * local; si ambos fallan, el error del render local se propaga y el caller
   * muestra el toast.
   *
   * Si Vendix Print no contestó, no cae al render local: el papel pudo salir y
   * saldría dos veces. El error se propaga.
   */
  async print(report: CashSessionCloseReport): Promise<void> {
    const viaGateway = await this.tryGateway(report.session.id);
    if (viaGateway) return;

    await this.ensureCurrencyLoaded();
    await this.documentPrint.print({
      document: 'pos_ticket',
      body: this.buildBody(report),
      title: `Cierre de caja #${report.session.id}`,
      styles: REPORT_PRINT_STYLES,
      trigger: 'explicit',
    });
  }

  private async tryGateway(sessionId: number): Promise<boolean> {
    try {
      const result = await this.documentPrint.printViaGateway({
        formatType: 'cash_session_close',
        documentId: sessionId,
        title: `Cierre de caja #${sessionId}`,
        trigger: 'explicit',
        throwIfUnanswered: true,
      });
      return result !== null;
    } catch (error) {
      if (error instanceof PrintUnansweredError) throw error;
      return false;
    }
  }

  buildBody(r: CashSessionCloseReport): string {
    const tz = this.settings.timezone();
    const fmt = (n: number | null | undefined): string =>
      this.esc(this.currencyService.format(Number(n ?? 0) || 0));
    const user = this.authFacade.user() as {
      store?: { name?: string };
      first_name?: string;
      last_name?: string;
      name?: string;
    } | null;
    const storeName = user?.store?.name ?? '';
    const printedBy =
      [user?.first_name, user?.last_name].filter(Boolean).join(' ') ||
      user?.name ||
      '';
    const printedAt = formatStoreDateTime(new Date(), tz);

    const row = (label: string, amount: string, cls = ''): string =>
      `<tr class="${cls}"><td>${this.esc(label)}</td><td class="amount">${amount}</td></tr>`;
    const empty = (text: string): string => `<div class="empty">${this.esc(text)}</div>`;
    const section = (title: string, inner: string): string =>
      `<h2>${this.esc(title)}</h2>${inner}`;
    const table = (rows: string): string => (rows ? `<table>${rows}</table>` : '');

    const methods =
      r.payment_methods.length > 0
        ? table(
            r.payment_methods
              .map((m) => row(`${cashMethodLabel(m.method)} (${m.count})`, fmt(m.total)))
              .join(''),
          )
        : empty('Sin pagos registrados');

    const diff = r.cash.difference;
    const diffLabel = diff == null ? '' : diff > 0 ? 'Sobrante' : diff < 0 ? 'Faltante' : 'Diferencia';
    const cash = table(
      row('Apertura', fmt(r.cash.opening)) +
        row('Ventas en efectivo', fmt(r.cash.cash_sales)) +
        row(`Entradas (${r.cash.cash_in.count})`, fmt(r.cash.cash_in.total)) +
        row(`Salidas (${r.cash.cash_out.count})`, fmt(r.cash.cash_out.total)) +
        row(`Reembolsos en efectivo (${r.cash.cash_refunds.count})`, fmt(r.cash.cash_refunds.total)) +
        row('Esperado', fmt(r.cash.expected), 'strong') +
        (r.cash.declared != null ? row('Declarado', fmt(r.cash.declared), 'strong') : '') +
        (diff != null ? row(diffLabel, fmt(Math.abs(diff)), 'strong') : ''),
    );

    const tx = cashReportTaxes(r);
    const sl = cashReportSales(r);
    const cancelled = r.sales_summary?.cancelled;
    const sales = table(
      row('Órdenes', String(sl.orders_count)) +
        row('Pagos', String(sl.payments_count)) +
        row('Subtotal', fmt(sl.subtotal)) +
        row('Descuentos', fmt(sl.discounts)) +
        row(tx.hasSplit ? 'Impuestos productos' : 'Impuestos', fmt(tx.product)) +
        (tx.shipping > 0 ? row('Impuesto domicilios', fmt(tx.shipping)) : '') +
        row('Envíos', fmt(sl.shipping)) +
        row('Propinas', fmt(sl.tips)) +
        row('Total cobrado', fmt(sl.grand_total), 'strong') +
        row('Ticket promedio', fmt(sl.average_ticket)) +
        (cancelled && cancelled.count > 0
          ? row(
              `${r.reversals ? 'Cobradas y luego anuladas' : 'Canceladas / reembolsadas'} (${cancelled.count})`,
              fmt(cancelled.total),
            )
          : ''),
    );

    const ret = cashReportReturns(r);
    const hasReturns =
      ret.refundsCount > 0 || ret.refundsTotal > 0 || ret.refundsTax > 0 ||
      ret.cancelledCount > 0 || ret.cancelledTotal > 0;
    const returnsSection = hasReturns
      ? section(
          'Devoluciones',
          table(
            row(`Reembolsos (${ret.refundsCount})`, fmt(ret.refundsTotal)) +
              r.refunds.by_method
                .map((m) => row(`${cashMethodLabel(m.method)} (${m.count})`, fmt(m.total), 'sub'))
                .join('') +
              row('Impuesto reembolsado', fmt(ret.refundsTax)) +
              row(`Pagos anulados (${ret.cancelledCount})`, fmt(ret.cancelledTotal)),
          ),
        )
      : '';

    const netSection = r.net
      ? section(
          'Neto',
          table(
            row('Ventas netas', fmt(r.net.net_sales), 'strong') +
              row('Impuesto neto', fmt(r.net.net_taxes)),
          ),
        )
      : '';

    const pc = r.pending_collection;
    const pendingSection =
      pc && pc.count > 0
        ? `<div class="notes"><b>${this.esc(
            `${pc.count} ${pc.count === 1 ? 'orden entregada o despachada con saldo por cobrar' : 'órdenes entregadas o despachadas con saldo por cobrar'}: `,
          )}${fmt(pc.total)}</b></div>`
        : '';

    const d = r.discounts;
    const discountsRows =
      row(`Total (${d.orders_with_discount} órdenes)`, fmt(d.total), 'strong') +
      d.promotions.map((p) => row(`Promoción: ${p.name} (${p.count})`, fmt(p.total), 'sub')).join('') +
      d.coupons.map((c) => row(`Cupón: ${c.code} (${c.count})`, fmt(c.total), 'sub')).join('') +
      (d.other.count > 0 ? row(`Otros descuentos (${d.other.count})`, fmt(d.other.total), 'sub') : '');
    const discounts =
      table(discountsRows) +
      (d.promotions.length === 0 ? empty('Sin promociones') : '') +
      (d.coupons.length === 0 ? empty('Sin cupones') : '');

    const s = r.session;
    const header =
      `<h1>CIERRE DE CAJA</h1>` +
      (storeName !== '' ? `<div class="store">${this.esc(storeName)}</div>` : '') +
      `<div class="meta">${this.esc(s.register?.name || 'Caja')} · Sesión #${s.id}</div>` +
      `<div class="meta">Abrió: ${this.esc(s.opened_by?.name || '—')} · ${this.esc(formatStoreDateTime(s.opened_at, tz))}</div>` +
      `<div class="meta">Cerró: ${this.esc(s.closed_by?.name || '—')} · ${s.closed_at ? this.esc(formatStoreDateTime(s.closed_at, tz)) : '—'}</div>` +
      (s.closing_notes ? `<div class="notes">${this.esc(s.closing_notes)}</div>` : '');

    const hasNew = cashReportHasNew(r);
    let top: string;
    if (hasNew) {
      const c = r.consolidated!;
      const b = r.cash_breakdown!;
      const consolidated =
        c.rows
          .map((m) => {
            const dif = m.difference;
            return (
              table(row(cashMethodLabel(m.method), fmt(m.expected), 'strong')) +
              `<div class="empty">Entró ${fmt(m.entered)} · Salió ${fmt(m.exited)}</div>` +
              (m.counted != null
                ? `<div class="empty">Contado ${fmt(m.counted)}${dif != null ? ` · ${this.esc(cashDiffLabel(dif))} ${fmt(dif)}` : ''}</div>`
                : '')
            );
          })
          .join('') +
        table(row('TOTAL', fmt(c.totals.expected), 'strong')) +
        `<div class="empty">Entró ${fmt(c.totals.entered)} · Salió ${fmt(c.totals.exited)}</div>`;
      const integrity =
        r.integrity && !r.integrity.sales_match
          ? `<div class="note">${(r.integrity.notes.length > 0
              ? r.integrity.notes
              : ['Las ventas no cuadran con los pagos de la sesión.']
            )
              .map((n) => this.esc(n))
              .join('<br>')}</div>`
          : '';
      const lines = cashBreakdownLines(r)
        .map((l) => row(`${l.sign} ${l.label}`, fmt(l.amount)))
        .join('');
      const breakdown = table(
        lines +
          row('= Debe tener', fmt(b.expected), 'strong') +
          (b.counted != null ? row('Contado', fmt(b.counted), 'strong') : '') +
          (b.difference != null ? row(cashDiffLabel(b.difference), fmt(b.difference), 'strong') : ''),
      );
      const outflows = r.outflows ?? [];
      const outflowsHtml =
        outflows.length > 0
          ? outflows
              .map((o) => {
                const ord = o.order_number ? ` #${o.order_number}` : o.order_id ? ` #${o.order_id}` : '';
                const detail = cashMovementDetail([o.reason, o.reference, o.notes, o.user_name]);
                return (
                  table(
                    row(
                      `${formatStoreDateTime(o.at, tz)} ${CASH_OUTFLOW_LABELS[o.kind] ?? o.kind}${ord}`,
                      fmt(o.amount),
                    ),
                  ) +
                  `<div class="empty">${this.esc(cashMethodLabel(o.payment_method))}${detail ? ` · ${this.esc(detail)}` : ''}</div>`
                );
              })
              .join('')
          : empty('Sin salidas');
      const inflows = r.inflows ?? [];
      const inflowsHtml =
        inflows.length > 0
          ? inflows
              .map((i) => {
                const detail = cashMovementDetail([i.reference, i.notes, i.user_name]);
                return (
                  table(row(`${formatStoreDateTime(i.at, tz)} Entrada`, fmt(i.amount))) +
                  `<div class="empty">${this.esc(cashMethodLabel(i.payment_method))}${detail ? ` · ${this.esc(detail)}` : ''}</div>`
                );
              })
              .join('')
          : empty('Sin entradas');
      top =
        section('Lo que debe haber', consolidated) +
        integrity +
        section('Cómo se llega al efectivo', breakdown) +
        section('Entradas de la sesión', inflowsHtml) +
        section('Salidas de la sesión', outflowsHtml) +
        // QUI-1463: informativo, no entra al arqueo.
        (r.transfers
          ? section(
              'Transferencias',
              table(
                row(`Verificadas (${r.transfers.confirmed.count})`, fmt(r.transfers.confirmed.total)) +
                  row(`Por verificar (${r.transfers.missing.count})`, fmt(r.transfers.missing.total)) +
                  (r.transfers.not_arrived?.count
                    ? row(`No llegó (${r.transfers.not_arrived.count})`, fmt(r.transfers.not_arrived.total))
                    : ''),
              ) + '<div class="notes">Así estaban al generar este reporte. Solo ventas de este turno.</div>',
            )
          : '') +
        section('Ventas', sales);
    } else {
      top =
        section('Métodos de pago', methods) +
        section('Efectivo', cash) +
        section('Ventas cobradas', sales) +
        returnsSection +
        netSection +
        pendingSection;
    }

    // QUI-1378 — mismo texto que `reversalsHtml` del compositor del backend
    // (print-layout-composer.service.ts); mantener los dos alineados.
    const rv = r.reversals;
    const reversalGroup = (
      label: string,
      kind: SessionReversalKind,
      group: { count: number; total: number; tax: number },
    ): string =>
      group.count > 0
        ? table(
            row(`${label} (${group.count})`, fmt(group.total), 'strong') +
              row('Impuesto', fmt(group.tax), 'sub'),
          ) +
          (rv!.show_detail
            ? rv!.rows
                .filter((o) => o.kind === kind)
                .map(
                  (o) =>
                    table(row(`${o.unexplained > 0 ? '(!) ' : ''}#${o.order_number}`, fmt(o.total))) +
                    empty(`${o.reason || 'Sin motivo'}${o.unexplained > 0 ? ' · Sin explicación' : ''}`),
                )
                .join('')
            : '')
        : rv!.uncertain?.includes(kind)
          ? empty(uncertainNote(kind, rv!.refunds_elsewhere))
          : table(row(`${label} (0)`, fmt(0), 'strong'));
    const reversalsSection = rv
      ? section(
          'Canceladas y devueltas',
          reversalGroup('Canceladas', 'cancellation', rv.cancellations) +
            reversalGroup('Devueltas', 'refund', rv.refunds) +
            (rv.show_detail && rv.more > 0 ? empty(`y ${rv.more} más`) : '') +
            (rv.in_both > 0 ? empty(inBothGroupsNote(rv.in_both)) : '') +
            (rv.unassigned > 0 ? empty(unassignedNote(rv.unassigned)) : '') +
            table(
              (rv.money.cash_out > 0 ? row('Salió de la caja en efectivo', fmt(rv.money.cash_out)) : '') +
                (rv.money.other_out > 0 ? row('Devuelto por otros medios', fmt(rv.money.other_out)) : '') +
                (rv.money.cash_due > 0 ? row('Efectivo por salir de caja', fmt(rv.money.cash_due)) : '') +
                (rv.money.to_return > 0 ? row('Pendiente por devolver', fmt(rv.money.to_return)) : '') +
                (rv.money.unrecorded_cash > 0
                  ? row('Efectivo devuelto sin salida de caja registrada', fmt(rv.money.unrecorded_cash))
                  : '') +
                (rv.money.never_entered > 0
                  ? row('Cancelado sin cobrar (nunca entró)', fmt(rv.money.never_entered))
                  : ''),
            ) +
            (rv.unexplained.count > 0
              ? `<div class="note">${this.esc(
                  `(!) ${rv.unexplained.count} ${rv.unexplained.count === 1 ? 'entregado' : 'entregados'} sin explicación: `,
                )}${fmt(rv.unexplained.total)}</div>`
              : ''),
        )
      : r.reversals_failed
        ? section('Canceladas y devueltas', empty(REVERSALS_FAILED_NOTE))
        : '';

    // QUI-1288 — solo con «Incluir productos vendidos en el cierre» activa.
    const ps = r.products_sold;
    const qty = (n: number, unit: string | null): string => {
      const t = (Number(n) || 0).toLocaleString('es-CO', { maximumFractionDigits: 3 });
      return unit ? `${t} ${unit}` : t;
    };
    const productsSection = ps
      ? section(
          'Productos vendidos',
          ps.rows.length > 0
            ? table(
                ps.rows
                  .map((p) => row(`${qty(p.net_quantity, p.unit)} ${p.name}`, fmt(p.net_amount)))
                  .join('') + row('Total productos', fmt(ps.totals.net_amount), 'strong'),
              )
            : empty('Sin productos vendidos'),
        )
      : '';

    return (
      `<div class="csr">` +
      header +
      top +
      reversalsSection +
      productsSection +
      section('Descuentos', discounts) +
      `<div class="meta" style="margin-top:8px">Impreso: ${this.esc(printedAt)}${printedBy !== '' ? ` · ${this.esc(printedBy)}` : ''}</div>` +
      `<div class="sign"><div>Firma cajero</div><div>Firma supervisor</div></div>` +
      `</div>`
    );
  }

  private async ensureCurrencyLoaded(): Promise<void> {
    if (this.currencyService.currentCurrency()) return;
    try {
      await this.currencyService.loadCurrency();
    } catch {
      // Se imprime con el símbolo de respaldo antes que abortar el ticket.
    }
    for (
      let waited = 0;
      waited < CURRENCY_WAIT_TIMEOUT_MS &&
      !this.currencyService.currentCurrency() &&
      this.currencyService.loading();
      waited += CURRENCY_WAIT_STEP_MS
    ) {
      await new Promise<void>((resolve) => setTimeout(resolve, CURRENCY_WAIT_STEP_MS));
    }
  }

  private esc(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
}

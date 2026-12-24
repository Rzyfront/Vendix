import type { CashSessionCloseReport } from './interfaces/cash-session-close-report.interface';
import { cashMethodLabel } from './sales-by-method.util';

/**
 * QUI-1171 — correo al dueño tras un «Cierre de caja ciego».
 *
 * El cuerpo HTML es el MISMO ticket de cierre (`cash_session_close`) que pinta
 * el Print Gateway; aquí solo se arma el asunto y la versión en texto (que
 * también sirve de cuerpo si el render del ticket falla). Las cifras salen
 * tal cual de `SessionsService.getCloseReport`: nada se recalcula.
 */
export interface BlindCloseEmailInput {
  report: CashSessionCloseReport;
  storeName: string | null;
  /** Fechas ya formateadas en la zona horaria de la tienda. */
  openedAt: string;
  closedAt: string | null;
}

export interface BlindCloseEmailContent {
  subject: string;
  lines: string[];
  text: string;
}

const singleLine = (value: string) => value.replace(/\s+/g, ' ').trim();

export function formatBlindCloseMoney(
  value: number | null | undefined,
  symbol = '$',
): string {
  const n = Number(value ?? 0) || 0;
  const abs = Math.abs(n).toLocaleString('es-CO', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? '-' : ''}${symbol}${abs}`;
}

/** QUI-1378 — cobrada y cancelada: su valor sale en «Canceladas» y en «Devueltas». */
export const inBothGroupsNote = (count: number): string =>
  count === 1
    ? '1 orden está en los dos grupos: no la sumes dos veces'
    : `${count} órdenes están en los dos grupos: no las sumes dos veces`;

/** QUI-1378 — mismas cifras y mismo listado corto que el tiquete. */
function reversalLines(
  { reversals: rv }: CashSessionCloseReport,
  money: (n: number) => string,
): string[] {
  if (!rv) return [];
  const group = (
    label: string,
    kind: 'cancellation' | 'refund',
    { count, total, tax }: { count: number; total: number; tax: number },
  ) =>
    count > 0
      ? [
          `${label} (${count}): ${money(total)} · Impuesto: ${money(tax)}`,
          ...(rv.show_detail
            ? rv.rows
                .filter((o) => o.kind === kind)
                .map(
                  (o) =>
                    `- #${o.order_number}: ${money(o.total)} · ${singleLine(o.reason ?? 'Sin motivo')}${o.unexplained > 0 ? ' · Sin explicación' : ''}`,
                )
            : []),
        ]
      : [];
  return [
    '',
    'CANCELADAS Y DEVUELTAS',
    ...group('Canceladas', 'cancellation', rv.cancellations),
    ...group('Devueltas', 'refund', rv.refunds),
    ...(rv.show_detail && rv.more > 0 ? [`y ${rv.more} más`] : []),
    ...(rv.in_both > 0 ? [inBothGroupsNote(rv.in_both)] : []),
    ...(rv.money.cash_out > 0
      ? [`Salió de la caja en efectivo: ${money(rv.money.cash_out)}`]
      : []),
    ...(rv.money.other_out > 0
      ? [`Devuelto por otros medios: ${money(rv.money.other_out)}`]
      : []),
    ...(rv.money.never_entered > 0
      ? [`Cancelado sin cobrar (nunca entró): ${money(rv.money.never_entered)}`]
      : []),
    ...(rv.unexplained.count > 0
      ? [`Entregados sin explicación (${rv.unexplained.count}): ${money(rv.unexplained.total)}`]
      : []),
  ];
}

export function buildBlindCloseEmail(
  input: BlindCloseEmailInput,
): BlindCloseEmailContent {
  const { report: r } = input;
  const money = (n: number | null | undefined) =>
    formatBlindCloseMoney(n, r.currency?.symbol || '$');
  const register = r.session.register?.name ?? 'Caja';
  const cashier =
    r.session.closed_by?.name ?? r.session.opened_by?.name ?? 'Sin registro';
  const store = input.storeName ? singleLine(input.storeName) : null;
  const diff = r.cash.difference;
  const diffLabel =
    diff == null ? 'Diferencia' : diff > 0 ? 'Sobrante' : diff < 0 ? 'Faltante' : 'Diferencia';

  const lines: string[] = [
    `Cierre de caja ciego · Sesión #${r.session.id}`,
    ...(store ? [`Tienda: ${store}`] : []),
    `Caja: ${register}`,
    `Cajero: ${cashier}`,
    `Apertura: ${input.openedAt}`,
    `Cierre: ${input.closedAt ?? 'Sin registro'}`,
    '',
    'EFECTIVO',
    `Efectivo contado: ${r.cash.declared == null ? 'Sin registro' : money(r.cash.declared)}`,
    `Efectivo esperado: ${money(r.cash.expected)}`,
    `${diffLabel}: ${diff == null ? 'Sin registro' : money(Math.abs(diff))}`,
    `Apertura: ${money(r.cash.opening)}`,
    `Ventas en efectivo: ${money(r.cash.cash_sales)}`,
    `Entradas de efectivo (${r.cash.cash_in.count}): ${money(r.cash.cash_in.total)}`,
    `Salidas de efectivo (${r.cash.cash_out.count}): ${money(r.cash.cash_out.total)}`,
    `Reembolsos en efectivo (${r.cash.cash_refunds.count}): ${money(r.cash.cash_refunds.total)}`,
    '',
    'MÉTODOS DE PAGO',
    ...(r.payment_methods.length > 0
      ? r.payment_methods.map(
          (m) => `${cashMethodLabel(m.method)} (${m.count}): ${money(m.total)}`,
        )
      : ['Sin pagos registrados']),
    '',
    'VENTAS',
    `Órdenes: ${r.sales.orders_count}`,
    `Subtotal: ${money(r.sales.subtotal)}`,
    `Descuentos: ${money(r.sales.discounts)}`,
    `Impuestos: ${money(r.sales.taxes)}`,
    `Total cobrado: ${money(r.sales.grand_total)}`,
    '',
    'DEVOLUCIONES Y CANCELACIONES',
    `Devoluciones (${r.returns.refunds_count}): ${money(r.returns.refunds_total)}`,
    `Impuesto reembolsado: ${money(r.returns.refunds_tax)}`,
    `Pagos anulados (${r.returns.payments_cancelled_count}): ${money(r.returns.payments_cancelled_total)}`,
    `${r.reversals ? 'Cobradas y luego anuladas' : 'Órdenes canceladas'} (${r.sales_summary?.cancelled?.count ?? 0}): ${money(r.sales_summary?.cancelled?.total)}`,
    ...reversalLines(r, money),
    '',
    'MOVIMIENTOS DE CAJA',
    ...(r.inflows.length + r.outflows.length > 0
      ? [
          ...r.inflows.map(
            (m) =>
              `Entrada ${money(m.amount)}${m.user_name ? ` · ${m.user_name}` : ''}${m.reference || m.notes ? ` · ${m.reference ?? m.notes}` : ''}`,
          ),
          ...r.outflows.map(
            (m) =>
              `${m.kind === 'refund' ? 'Reembolso' : m.kind === 'cancellation' ? 'Cancelación' : 'Retiro'} ${money(m.amount)} (${cashMethodLabel(m.payment_method)})${m.order_number ? ` · Orden ${m.order_number}` : ''}${m.user_name ? ` · ${m.user_name}` : ''}`,
          ),
        ]
      : ['Sin movimientos manuales']),
    ...(r.session.closing_notes
      ? ['', `Notas del cierre: ${singleLine(r.session.closing_notes)}`]
      : []),
    '',
    'El detalle completo también está en Cajas registradoras.',
  ];

  const subject = singleLine(
    `Cierre de caja ciego · ${register}${store ? ` · ${store}` : ''} · ${input.closedAt ?? input.openedAt}`,
  );

  return { subject, lines, text: lines.join('\n') };
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Respaldo HTML (texto escapado) cuando el render del ticket no está disponible. */
export function blindCloseFallbackHtml(lines: string[]): string {
  const body = lines
    .map((line) => (line ? `<div>${escapeHtml(line)}</div>` : '<br>'))
    .join('');
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"></head><body style="font-family:monospace;font-size:13px;color:#111;">${body}</body></html>`;
}

/**
 * El HTML del ticket trae el `<script>` del diseñador de plantillas (clic →
 * postMessage). En un correo no sirve y suma en filtros de spam: se quita
 * antes de enviar, junto con cualquier otro bloque de script.
 */
export function stripEmailScripts(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '');
}

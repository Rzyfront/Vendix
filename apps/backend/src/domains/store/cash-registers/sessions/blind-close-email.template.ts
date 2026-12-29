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
  /** QUI-1379: nombre del documento; por defecto, el del correo de cierre ciego. */
  title?: string;
}

export interface BlindCloseEmailContent {
  subject: string;
  lines: string[];
  text: string;
}

const singleLine = (value: string) => value.replace(/\s+/g, ' ').trim();

/** ` · a · b` sin vacíos ni repetidos: motivo, referencia y nota suelen coincidir. */
const detail = (...parts: (string | null | undefined)[]) =>
  [...new Set(parts.map((part) => singleLine(part ?? '')).filter(Boolean))]
    .map((part) => ` · ${part}`)
    .join('');

/** Un nombre con «: » partiría mal el renglón «dato: valor». */
const inLabel = (value: string) => singleLine(value).replace(/: /g, ':');

/** Productos vendidos: solo llega si la tienda activó esa opción del cierre. */
function productLines(r: CashSessionCloseReport, money: (n: number) => string): string[] {
  const sold = r.products_sold;
  if (!sold) return [];
  return [
    'PRODUCTOS VENDIDOS',
    ...(sold.rows.length > 0
      ? [
          ...sold.rows.map((p) => {
            const quantity = p.net_quantity.toLocaleString('es-CO', { maximumFractionDigits: 3 });
            return `${quantity}${p.unit ? ` ${p.unit}` : ''} ${inLabel(p.name)}: ${money(p.net_amount)}`;
          }),
          `Total productos: ${money(sold.totals.net_amount)}`,
        ]
      : ['Sin productos vendidos']),
    '',
  ];
}

/** En qué se fueron los descuentos, con los mismos renglones del ticket. */
function discountLines(r: CashSessionCloseReport, money: (n: number) => string): string[] {
  const { promotions = [], coupons = [], other } = r.discounts ?? {};
  const lines = [
    ...promotions.map((p) => `Promoción ${inLabel(p.name)} (${p.count}): ${money(p.total)}`),
    ...coupons.map((c) => `Cupón ${inLabel(c.code)} (${c.count}): ${money(c.total)}`),
    ...(other?.count ? [`Otros descuentos (${other.count}): ${money(other.total)}`] : []),
  ];
  return lines.length > 0 ? ['PROMOCIONES Y CUPONES', ...lines, ''] : [];
}

/** La misma nota del ticket cuando las ventas no cuadran con los pagos. */
function integrityLines(r: CashSessionCloseReport): string[] {
  if (r.integrity?.sales_match !== false) return [];
  const { notes } = r.integrity;
  return notes?.length ? notes.map(singleLine) : ['Las ventas no cuadran con los pagos de la sesión.'];
}

/**
 * Ventas del cierre: el bloque que muestran la pantalla y el ticket (lo cobrado
 * en ESTA caja, sin órdenes canceladas). `sales` es el respaldo heredado.
 */
export const closeSales = (report: CashSessionCloseReport) =>
  report.sales_summary ?? report.sales;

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

/** QUI-1378 — canceladas o devueltas en el turno que no se pudieron asignar a una caja. */
export const unassignedNote = (count: number): string =>
  count === 1
    ? '1 cancelación o devolución de este turno no tiene caja identificada: está en el reporte por período'
    : `${count} cancelaciones o devoluciones de este turno no tienen caja identificada: están en el reporte por período`;

/** QUI-1378 — un grupo vacío cuyo 0 no se puede asegurar. */
export const uncertainNote = (kind: 'cancellation' | 'refund', elsewhere = 0): string => {
  if (kind === 'refund' && elsewhere > 0) {
    return elsewhere === 1
      ? 'El reembolso que cuenta este cierre salió de otra caja o de otro turno'
      : `Los ${elsewhere} reembolsos que cuenta este cierre salieron de otra caja o de otro turno`;
  }
  return `No se pudo confirmar si hubo ${kind === 'refund' ? 'devueltas' : 'canceladas'}: revisa el reporte por período`;
};

export const REVERSALS_FAILED_NOTE = 'No se pudieron cargar las canceladas y devueltas';

/** QUI-1378 — mismas cifras y mismo listado corto que el tiquete. */
function reversalLines(
  { reversals: rv, reversals_failed }: CashSessionCloseReport,
  money: (n: number) => string,
): string[] {
  if (reversals_failed) return ['', REVERSALS_FAILED_NOTE];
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
      : rv.uncertain?.includes(kind)
        ? [uncertainNote(kind, rv.refunds_elsewhere)]
        : [`${label} (0): ${money(0)}`];
  return [
    '',
    'CANCELADAS Y DEVUELTAS',
    ...group('Canceladas', 'cancellation', rv.cancellations),
    ...group('Devueltas', 'refund', rv.refunds),
    ...(rv.show_detail && rv.more > 0 ? [`y ${rv.more} más`] : []),
    ...(rv.in_both > 0 ? [inBothGroupsNote(rv.in_both)] : []),
    ...(rv.unassigned > 0 ? [unassignedNote(rv.unassigned)] : []),
    ...(rv.money.cash_out > 0
      ? [`Salió de la caja en efectivo: ${money(rv.money.cash_out)}`]
      : []),
    ...(rv.money.other_out > 0
      ? [`Devuelto por otros medios: ${money(rv.money.other_out)}`]
      : []),
    ...(rv.money.cash_due > 0
      ? [`Efectivo por salir de caja: ${money(rv.money.cash_due)}`]
      : []),
    ...(rv.money.to_return > 0
      ? [`Pendiente por devolver: ${money(rv.money.to_return)}`]
      : []),
    ...(rv.money.unrecorded_cash > 0
      ? [`Efectivo devuelto sin salida de caja registrada: ${money(rv.money.unrecorded_cash)}`]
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
  const sales = closeSales(r);
  const money = (n: number | null | undefined) =>
    formatBlindCloseMoney(n, r.currency?.symbol || '$');
  const register = r.session.register?.name ?? 'Caja';
  const cashier =
    r.session.closed_by?.name ?? r.session.opened_by?.name ?? 'Sin registro';
  const store = input.storeName ? singleLine(input.storeName) : null;
  const diff = r.cash.difference;
  const diffLabel =
    diff == null ? 'Diferencia' : diff > 0 ? 'Sobrante' : diff < 0 ? 'Faltante' : 'Diferencia';

  // «Canceladas (0)» y «Devueltas (0)» ya lo dicen: aquí los ceros se repetirían.
  const nothing_reversed =
    !!r.reversals && !r.reversals.cancellations.count && !r.reversals.refunds.count;
  const voided_payments = r.returns.payments_cancelled_count;
  const voided_orders = r.sales_summary?.cancelled?.count ?? 0;
  const voided = [
    // «Devueltas» ya las trae, con su impuesto: dos cifras se contradirían.
    ...(r.reversals && !r.reversals.uncertain?.includes('refund')
      ? []
      : [
          `Devoluciones (${r.returns.refunds_count}): ${money(r.returns.refunds_total)}`,
          `Impuesto reembolsado: ${money(r.returns.refunds_tax)}`,
        ]),
    ...(nothing_reversed && !voided_payments
      ? []
      : [`Pagos anulados (${voided_payments}): ${money(r.returns.payments_cancelled_total)}`]),
    ...(nothing_reversed && !voided_orders
      ? []
      : [
          `${r.reversals ? 'Cobradas y luego anuladas' : 'Órdenes canceladas'} (${voided_orders}): ${money(r.sales_summary?.cancelled?.total)}`,
        ]),
  ];

  const title = input.title ?? 'Cierre de caja ciego';
  const lines: string[] = [
    `${title} · Sesión #${r.session.id}`,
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
    ...(r.consolidated?.rows?.length
      ? [
          'LO QUE DEBE HABER',
          ...r.consolidated.rows.map((row) => `${cashMethodLabel(row.method)}: ${money(row.expected)}`),
          `Total: ${money(r.consolidated.totals.expected)}`,
          '',
        ]
      : []),
    // QUI-1463: informativo, igual que en pantalla; no entra al arqueo.
    ...(r.transfers
      ? [
          'TRANSFERENCIAS',
          `Verificadas (${r.transfers.confirmed.count}): ${money(r.transfers.confirmed.total)}`,
          `Por verificar (${r.transfers.missing.count}): ${money(r.transfers.missing.total)}`,
          ...(r.transfers.not_arrived?.count
            ? [`No llegó (${r.transfers.not_arrived.count}): ${money(r.transfers.not_arrived.total)}`]
            : []),
          'Así estaban al generar este reporte. Solo ventas de este turno.',
          '',
        ]
      : []),
    'VENTAS',
    `Órdenes: ${sales.orders_count}`,
    `Subtotal: ${money(sales.subtotal)}`,
    `Descuentos: ${money(sales.discounts)}`,
    `Impuestos: ${money(sales.taxes)}`,
    `Envíos: ${money(sales.shipping)}`,
    `Propinas: ${money(sales.tips)}`,
    `Total cobrado: ${money(sales.grand_total)}`,
    ...integrityLines(r),
    '',
    ...productLines(r, money),
    ...discountLines(r, money),
    ...(voided.length > 0 ? ['DEVOLUCIONES Y CANCELACIONES', ...voided] : []),
    // Sin renglones arriba, su línea en blanco sobra.
    ...reversalLines(r, money).slice(voided.length > 0 ? 0 : 1),
    '',
    'MOVIMIENTOS DE CAJA',
    ...(r.inflows.length + r.outflows.length > 0
      ? [
          ...r.inflows.map(
            (m) =>
              `Entrada ${money(m.amount)}${detail(m.user_name, m.reference, m.notes)}`,
          ),
          ...r.outflows.map(
            (m) =>
              `${m.kind === 'refund' ? 'Reembolso' : m.kind === 'cancellation' ? 'Cancelación' : 'Retiro'} ${money(m.amount)} (${cashMethodLabel(m.payment_method)})${m.order_number ? ` · Orden ${m.order_number}` : ''}${detail(m.user_name, m.reason, m.reference, m.notes)}`,
          ),
        ]
      : ['Sin movimientos manuales']),
    ...(r.session.closing_notes
      ? ['', `Notas del cierre: ${singleLine(r.session.closing_notes)}`]
      : []),
    // Quien recibe el cierre fuera de la tienda no entra a esa pantalla.
    ...(input.title ? [] : ['', 'El detalle completo también está en Cajas registradoras.']),
  ];

  const subject = singleLine(
    `${title} · ${register}${store ? ` · ${store}` : ''} · ${input.closedAt ?? input.openedAt}`,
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

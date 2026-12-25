import type { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import type { ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';

type Args = Record<string, unknown>;
/** Lo que se lee de la tienda en contexto para saber de cuánto es el cambio. */
export type AmountReader = Pick<StorePrismaService, 'orders' | 'invoices' | 'expenses' | 'purchase_orders'>;
type AmountRule = (args: Args, preview: ToolPreview, db: AmountReader) => unknown;

/** El cambio no mueve dinero ni toca una factura: basta «Aprobar». */
const NO_AMOUNT = null;

const from_args =
  (field: string): AmountRule =>
  (args) =>
    args[field];
const from_preview =
  (field: string): AmountRule =>
  (_args, preview) =>
    preview.changes.find((change) => change.field === field)?.to;
const order_total: AmountRule = async ({ order_id }, _preview, db) =>
  (await db.orders.findFirst({ where: { id: Number(order_id) }, select: { grand_total: true } }))?.grand_total;
const invoice_total: AmountRule = async ({ invoice_id }, _preview, db) =>
  (await db.invoices.findFirst({ where: { id: Number(invoice_id) }, select: { total_amount: true } }))?.total_amount;

/**
 * Únicos cambios que se aprueban por WhatsApp (T3.3) y de dónde sale el valor
 * que la persona debe escribir. Lista cerrada a propósito: una herramienta
 * nueva no llega aquí sola.
 *
 * Fuera quedan nómina, empleados, clientes y CRM, usuarios y permisos,
 * certificados y configuración fiscal, contabilidad, suscripción de Vendix,
 * flujos, lotes, documentos adjuntos y todo lo que pide una sesión abierta
 * (`write_endpoint`, `call_endpoint`, tareas).
 */
export const APPROVABLE_CHANGES: Readonly<Record<string, AmountRule | null>> = {
  // Productos y precios.
  create_product: NO_AMOUNT,
  update_product: NO_AMOUNT,
  deactivate_product: NO_AMOUNT,
  update_product_price: NO_AMOUNT,
  set_prices: NO_AMOUNT,
  create_variant: NO_AMOUNT,
  update_variant: NO_AMOUNT,
  assign_products_to_category: NO_AMOUNT,
  assign_products_to_brand: NO_AMOUNT,
  create_promotion: NO_AMOUNT,
  activate_promotion: NO_AMOUNT,
  create_coupon: NO_AMOUNT,
  // Inventario.
  adjust_stock: NO_AMOUNT,
  approve_stock_adjustment: NO_AMOUNT,
  create_stock_transfer: NO_AMOUNT,
  // Pedidos.
  create_order: NO_AMOUNT,
  manage_order_items: NO_AMOUNT,
  ship_order: NO_AMOUNT,
  deliver_order_items: NO_AMOUNT,
  convert_quotation_to_order: NO_AMOUNT,
  // Cancelar devuelve lo cobrado.
  cancel_order: order_total,
  // Cobros y devoluciones.
  create_pos_payment: from_args('amount'),
  pay_order: (_args, preview) => {
    const balance = preview.changes.find((change) => change.field === 'saldo');
    return balance && Number(balance.from) - Number(balance.to);
  },
  refund_order: from_preview('monto'),
  collect_receivable: from_args('amount'),
  // Compras, gastos y proveedores.
  create_purchase_orders: NO_AMOUNT,
  approve_receive_purchase_order: async ({ purchase_order_id }, _preview, db) =>
    (await db.purchase_orders.findFirst({ where: { id: Number(purchase_order_id) }, select: { total_amount: true } }))
      ?.total_amount,
  record_po_payment: from_args('amount'),
  pay_payable: from_args('amount'),
  create_expense: from_args('amount'),
  approve_expense: async ({ expense_id }, _preview, db) =>
    (await db.expenses.findFirst({ where: { id: Number(expense_id) }, select: { amount: true } }))?.amount,
  // Caja.
  open_cash_session: from_args('opening_amount'),
  close_cash_session: from_args('actual_closing_amount'),
  record_cash_movement: from_args('amount'),
  // Facturas.
  create_invoice_from_order: order_total,
  validate_invoice: invoice_total,
  send_invoice_dian: invoice_total,
  accept_invoice: invoice_total,
};

/**
 * Lecturas que hacen falta para armar esos cambios y que la consulta no trae.
 * Solo se ofrecen con las aprobaciones encendidas.
 */
export const APPROVAL_READ_TOOL_NAMES: readonly string[] = [
  'list_payment_methods',
  'get_payment_status',
  'preview_refund',
  'list_expenses',
  'get_expense',
  'list_expense_categories',
  'list_purchase_orders',
  'get_purchase_order',
  'list_receivables',
  'get_receivable',
  'list_payables',
  'get_payable',
  'list_quotations',
  'get_quotation',
  'list_invoices',
  'get_invoice_status',
  'get_emit_readiness',
  'get_stock_adjustments',
  'find_transfer_products',
  'list_categories',
  'list_brands',
  'list_promotions',
  'find_supplier',
];

/** La lista, otra vez comprobada: solo cambios que muestran antes qué harán. */
export function approvableTools(registry: Pick<AIToolRegistry, 'get'>): string[] {
  return Object.keys(APPROVABLE_CHANGES).filter((name) => isApprovable(registry, name));
}

export function isApprovable(registry: Pick<AIToolRegistry, 'get'>, name: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(APPROVABLE_CHANGES, name)) return false;
  const tool = registry.get(name);
  return (
    tool?.requiresConfirmation === true &&
    typeof tool.preview === 'function' &&
    tool.clientSide !== true &&
    // Pasaría por HTTP con la sesión de la persona, que aquí no existe.
    tool.effectTransport !== 'http'
  );
}

export type ChangeAmount = { needed: false } | { needed: true; value: number | null };

/** `value: null`: es dinero y no se supo cuánto. Quien llama no debe seguir. */
export async function changeAmount(
  action: string,
  args: Args,
  preview: ToolPreview,
  db: AmountReader,
): Promise<ChangeAmount> {
  const rule = APPROVABLE_CHANGES[action];
  if (!rule) return { needed: false };
  const raw = await rule(args, preview, db);
  const value = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
  return { needed: true, value: Number.isFinite(value) && value >= 0 ? toCents(value) / 100 : null };
}

export const toCents = (value: number): number => Math.round(value * 100);

/**
 * «$150.000», «150000», «150,000.50». `null`: no es un valor, sino otra cosa
 * que la persona escribió.
 */
export function readAmount(text: string): number | null {
  const plain = text
    .trim()
    .replace(/^\$\s*/, '')
    .replace(/\s*(?:pesos|cop)\.?$/i, '')
    .trim();
  const grouped = /^(\d{1,3})((?:([.,' ])\d{3})(?:\3\d{3})*)(?:([.,])(\d{1,2}))?$/.exec(plain);
  if (grouped) {
    const [, head, groups, thousands, decimal, cents] = grouped;
    if (decimal && decimal === thousands) return null;
    return Number(`${head}${groups.replace(/\D/g, '')}.${cents ?? '0'}`);
  }
  const single = /^(\d{1,15})(?:[.,](\d{1,2}))?$/.exec(plain);
  return single ? Number(`${single[1]}.${single[2] ?? '0'}`) : null;
}

/** Estados internos que un resumen puede traer. */
const WORDS: Record<string, string> = {
  draft: 'borrador',
  created: 'creada',
  pending: 'pendiente',
  pending_payment: 'pendiente de pago',
  processing: 'en preparación',
  shipped: 'enviada',
  delivered: 'entregada',
  finished: 'finalizada',
  approved: 'aprobado',
  partial: 'parcial',
  received: 'recibida',
  cancelled: 'cancelada',
  rejected: 'rechazada',
  refunded: 'devuelta',
  validated: 'validada',
  sent: 'enviada',
  accepted: 'aceptada',
  voided: 'anulada',
  open: 'abierta',
  closed: 'cerrada',
  active: 'activo',
  inactive: 'inactivo',
  archived: 'archivado',
  cash: 'efectivo',
  bank_transfer: 'transferencia',
  check: 'cheque',
  direct: 'presencial',
  original_payment: 'mismo medio de pago',
  store_credit: 'saldo a favor',
};

/** Quita los nombres internos de herramientas que Vex usa entre sus pasos. */
function plainText(text: string, isTool: (name: string) => boolean): string {
  return text
    .replace(/\s*(?:\b(?:con|usa|en|de|a)\s+)?[`«]?\b([a-z]+(?:_[a-z]+)+)\b[`»]?/g, (match, name: string) => {
      if (isTool(name)) return '';
      return WORDS[name] ? match.replace(name, WORDS[name]) : match;
    })
    .trim();
}

function showValue(value: unknown, isTool: (name: string) => boolean): string | null {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (typeof value === 'number') return value.toLocaleString('es-CO', { maximumFractionDigits: 4 });
  if (typeof value === 'string') return WORDS[value] ?? plainText(value, isTool);
  if (Array.isArray(value) && value.every((item) => ['string', 'number'].includes(typeof item))) {
    return value.map((item) => showValue(item, isTool)).join(', ');
  }
  return null;
}

/**
 * Efecto y datos del cambio, escritos por Vendix y no por la IA (S21). `null`:
 * hay algo que no se puede mostrar completo, y entonces no se pide aprobar.
 */
export function describeChange(preview: ToolPreview, isTool: (name: string) => boolean): string | null {
  const lines = [plainText(preview.target, isTool)];
  for (const change of preview.changes) {
    const before = showValue(change.from, isTool);
    const after = showValue(change.to, isTool);
    if (before === null || after === null) return null;
    lines.push(`• ${change.label}: ${before ? `${before} → ` : ''}${after || 'vacío'}`);
  }
  if (preview.message) lines.push(plainText(preview.message, isTool));
  if (preview.fiscalResponsibility) {
    lines.push('Es un cambio fiscal o contable: quien lo aprueba responde por él.');
  }
  return lines[0] ? lines.join('\n') : null;
}

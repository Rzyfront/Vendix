import { APPROVED_STATE_ARG, type ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { RequestContextService } from '../../../common/context/request-context.service';
import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import type { OrdersService } from '../orders/orders.service';
import { retainedMoney } from '../orders/shared/emptied-order.util';
import type { LateWithholdingService } from '../withholding-tax/late-withholding.service';
import { normalizeText } from './assistant-commands';

type Args = Record<string, unknown>;
export type Money = (value: number) => string;
/** Lo que se lee de la tienda en contexto para mostrar nombres y totales. */
export type DetailReader = Pick<
  StorePrismaService,
  | 'orders'
  | 'accounts_receivable'
  | 'accounts_payable'
  | 'products'
  | 'product_variants'
  | 'purchase_orders'
  | 'quotations'
  | 'promotions'
  | 'brands'
  | 'categories'
  | 'inventory_locations'
  | 'shipping_methods'
  | 'shipping_rates'
  | 'store_payment_methods'
  | 'users'
>;
/** La cuenta de la orden la hace el mismo servicio que la guarda. */
export type OrderQuoter = Pick<OrdersService, 'quoteLines'>;
/** La retención la calcula el mismo servicio que la descuenta del pago. */
export type WithholdingQuoter = Pick<LateWithholdingService, 'previewOnPayment'>;
type Named = 'products' | 'product_variants' | 'brands' | 'categories' | 'inventory_locations' | 'shipping_methods';

/** El resumen de la herramienta siempre lo dice, aunque con otro nombre. */
export const TOLD = 'told';
/** Lo escribe el detalle propio de ese cambio (`DETAILS`). */
export const DETAIL = 'detail';
interface Shown {
  label: string;
  as: 'text' | 'money' | 'percent' | 'masked' | Named;
  /** Dato del resumen de la herramienta que ya lo muestra. */
  fields: string[];
}
export type ArgRule = typeof TOLD | typeof DETAIL | Shown;

const shown =
  (as: Shown['as']) =>
  (label: string, ...fields: string[]): Shown => ({ label, as, fields });
const text = shown('text');
const money = shown('money');
const percent = shown('percent');
/** Correo, celular o identificación: se reconoce sin escribirlo entero. */
const masked = shown('masked');

const ORDER_LINE: Record<string, ArgRule> = {
  'items[].product_id': DETAIL,
  'items[].product_variant_id': DETAIL,
  'items[].item_type': DETAIL,
  'items[].product_name': DETAIL,
  'items[].quantity': DETAIL,
  'items[].unit_price': DETAIL,
  'items[].total_price': DETAIL,
  'items[].tax_rate': DETAIL,
  'items[].description': DETAIL,
  'items[].notes': DETAIL,
  'items[].variant_sku': DETAIL,
  'items[].variant_attributes': DETAIL,
};
const SERVICE: Record<string, ArgRule> = {
  service_duration_minutes: text('Duración en minutos'),
  service_duration: text('Duración', 'service_duration_minutes'),
  service_duration_unit: text('Unidad de la duración', 'service_duration_minutes'),
  service_pricing_type: text('Cobro del servicio'),
  buffer_minutes: text('Minutos entre citas'),
  preparation_time_minutes: text('Minutos de preparación'),
};
const VARIANT: Record<string, ArgRule> = {
  sku: text('SKU'),
  name: text('Nombre'),
  barcode: text('Código de barras'),
  attributes: text('Atributos'),
  price_override: money('Precio propio, sin impuestos'),
  cost_price: money('Costo'),
  profit_margin: percent('Margen'),
  is_on_sale: text('En oferta'),
  sale_price: money('Precio de oferta, sin impuestos'),
  stock_quantity: text('Existencias'),
  track_inventory_override: text('Control de inventario propio'),
  ...SERVICE,
};

/**
 * Cada dato que recibe un cambio y dónde lo ve la persona. Lo que la
 * herramienta no trae en su resumen se agrega; un dato que no esté aquí impide
 * pedir la aprobación. Una prueba la compara con las herramientas reales.
 */
export const SHOWN_ARGS: Readonly<Record<string, Readonly<Record<string, ArgRule>>>> = {
  create_product: {
    name: text('Nombre'),
    base_price: money('Precio, sin impuestos'),
    cost_price: money('Costo'),
    sku: text('SKU'),
    barcode: text('Código de barras'),
    description: text('Descripción'),
    product_type: text('Tipo'),
    track_inventory: text('Control de inventario'),
    is_sellable: text('Se vende'),
    is_ingredient: text('Insumo para recetas'),
    stock_unit: text('Unidad de medida', 'stock_uom_id'),
    available_for_ecommerce: text('En la tienda en línea'),
    brand_id: shown('brands')('Marca'),
    category_ids: shown('categories')('Categorías'),
    initial_stock: text('Existencias iniciales', 'stock_quantity'),
  },
  update_product: {
    product_id: TOLD,
    name: text('Nombre'),
    description: text('Descripción'),
    sku: text('SKU'),
    barcode: text('Código de barras'),
    base_price: money('Precio, sin impuestos'),
    cost_price: money('Costo'),
    profit_margin: percent('Margen'),
    is_on_sale: text('En oferta'),
    sale_price: money('Precio de oferta, sin impuestos'),
    track_inventory: text('Control de inventario'),
    is_sellable: text('Se vende'),
    available_for_ecommerce: text('En la tienda en línea'),
    is_featured: text('Destacado'),
    allow_pos_price_override: text('Permite cambiar el precio en caja'),
    brand_id: DETAIL,
  },
  deactivate_product: { product_id: TOLD },
  update_product_price: {
    product_id: TOLD,
    product_variant_id: TOLD,
    new_price: money('Precio nuevo', 'base_price', 'price_override', 'sale_price'),
    percent_change: percent('Variación', 'base_price', 'price_override', 'sale_price'),
    apply_to: TOLD,
  },
  // El resumen trae una fila por producto con el precio que queda.
  set_prices: {
    'items[].product_id': TOLD,
    'items[].product_variant_id': TOLD,
    'items[].new_price': TOLD,
    category_id: TOLD,
    percent_change: TOLD,
    amount_change: TOLD,
    round_to: TOLD,
    apply_to: TOLD,
  },
  create_variant: { product_id: TOLD, ...VARIANT },
  update_variant: { product_variant_id: TOLD, ...VARIANT },
  assign_products_to_category: { category_id: TOLD, category_name: TOLD, mode: TOLD, product_ids: DETAIL },
  assign_products_to_brand: { brand_id: TOLD, brand_name: TOLD, mode: TOLD, product_ids: DETAIL },
  create_promotion: {
    name: text('Nombre'),
    type: text('Tipo'),
    value: text('Descuento'),
    start_date: text('Inicio'),
    description: text('Descripción'),
    code: text('Código'),
    scope: TOLD,
    product_ids: TOLD,
    category_ids: TOLD,
    end_date: text('Fin'),
    min_purchase_amount: money('Compra mínima'),
    max_discount_amount: money('Tope del descuento'),
    usage_limit: text('Usos totales'),
    per_customer_limit: text('Usos por cliente'),
    is_auto_apply: text('Se aplica sola'),
    activate: text('Activar', 'state'),
  },
  activate_promotion: { promotion_id: DETAIL },
  create_coupon: {
    code: text('Código'),
    name: text('Nombre'),
    discount_type: text('Tipo de descuento', 'discount'),
    discount_value: text('Descuento', 'discount'),
    valid_from: text('Desde', 'validity'),
    valid_until: text('Hasta', 'validity'),
    description: text('Descripción'),
    min_purchase_amount: money('Compra mínima'),
    max_discount_amount: money('Tope del descuento'),
    max_uses: text('Usos totales'),
    max_uses_per_customer: text('Usos por cliente'),
    is_active: text('Activo desde ya'),
  },
  adjust_stock: {
    'items[].product_id': TOLD,
    'items[].product_variant_id': TOLD,
    'items[].quantity_after': TOLD,
    'items[].quantity_change': TOLD,
    'items[].unit_cost': DETAIL,
    'items[].adjustment_type': DETAIL,
    'items[].location_id': TOLD,
    product_id: TOLD,
    quantity_after: TOLD,
    quantity_change: TOLD,
    location_id: TOLD,
    product_variant_id: TOLD,
    unit_cost: money('Costo por unidad'),
    adjustment_type: text('Tipo de ajuste'),
    reason: text('Motivo'),
    discrepancy_reviewed: TOLD,
    discrepancy_reason: text('Motivo de la diferencia'),
  },
  approve_stock_adjustment: { adjustment_ids: TOLD },
  create_stock_transfer: {
    mode: TOLD,
    from_location_id: TOLD,
    to_location_id: TOLD,
    'items[].product_id': TOLD,
    'items[].product_variant_id': TOLD,
    'items[].quantity': TOLD,
    'items[].batch_id': DETAIL,
    documents: TOLD,
    'external_destination.name': TOLD,
    'external_destination.tax_id': masked('Identificación del destino'),
    'external_destination.address': text('Dirección del destino'),
    'external_destination.support_document_type': text('Tipo de soporte', 'support'),
    'external_destination.support_document_id': text('Soporte', 'support'),
    'external_destination.exit_reason': text('Motivo de la salida'),
    expected_date: text('Entrega esperada'),
    notes: text('Nota'),
  },
  create_order: {
    customer_id: DETAIL,
    customer_alias: DETAIL,
    channel: text('Canal', 'canal'),
    delivery_type: text('Entrega'),
    notes: text('Nota de la orden'),
    ...ORDER_LINE,
  },
  manage_order_items: { order_id: TOLD, ...ORDER_LINE },
  ship_order: {
    order_id: TOLD,
    tracking_number: text('Guía', 'guia'),
    carrier: text('Transportadora'),
    notes: text('Nota'),
    shipping_method_id: shown('shipping_methods')('Método de envío'),
    shipping_rate_id: DETAIL,
  },
  deliver_order_items: {
    order_id: TOLD,
    action: TOLD,
    order_item_id: TOLD,
    delivered_to: text('Recibido por', 'recibido_por'),
    delivery_notes: text('Nota', 'notas'),
  },
  convert_quotation_to_order: { quotation_id: DETAIL },
  cancel_order: {
    order_id: DETAIL,
    reason: text('Motivo', 'motivo'),
    kitchenDisposition: text('Lo que ya salió de cocina'),
  },
  pay_order: {
    order_id: TOLD,
    store_payment_method_id: DETAIL,
    payment_type: DETAIL,
    amount: money('Cobro'),
    amount_received: money('Efectivo recibido'),
    payment_reference: text('Referencia'),
  },
  refund_order: {
    order_id: TOLD,
    'items[].order_item_id': DETAIL,
    'items[].quantity': DETAIL,
    'items[].inventory_action': DETAIL,
    'items[].location_id': DETAIL,
    'items[].reason': DETAIL,
    include_shipping: text('Devuelve el envío'),
    include_tip: text('Devuelve la propina', 'propina'),
    tip_mode: text('Propina', 'propina'),
    tip_amount: money('Propina devuelta', 'propina'),
    return_decision: TOLD,
    refund_method: text('Medio', 'metodo'),
    reason: text('Motivo', 'motivo'),
    notes: text('Nota'),
    confirm_voided_payment: text('Pago ya anulado', 'pago_ya_anulado'),
    techo_preview: money('Máximo que se puede devolver', 'cobertura'),
    // Sin respuesta no hay cambio que aprobar; con ella, el resumen dice qué pasa con cada valor.
    interest_owed: TOLD,
    interest_paid: TOLD,
    'interest_seen.owed': TOLD,
    'interest_seen.paid': TOLD,
  },
  // Una fila por producto con lo decidido, lo que pasa con él y sus seriales.
  resolve_return: {
    order_id: TOLD,
    action: TOLD,
    'items[].order_item_id': TOLD,
    'items[].quantity': TOLD,
    'items[].decision': TOLD,
    'items[].inventory_action': TOLD,
    'items[].replace_later': TOLD,
    'items[].returned_serial_ids': TOLD,
    'items[].replacement_serial_ids': TOLD,
    reason: text('Motivo', 'motivo'),
    decision_id: TOLD,
    replacement_serial_ids: TOLD,
  },
  collect_receivable: {
    receivable_id: TOLD,
    amount: money('Abono'),
    payment_method: text('Medio de pago'),
    reference: text('Referencia'),
    notes: text('Nota'),
  },
  // Una fila por producto con cantidad, costo, impuestos y total.
  create_purchase_orders: {
    from_low_stock: TOLD,
    'items[].product_id': TOLD,
    'items[].product_variant_id': TOLD,
    'items[].quantity': TOLD,
    'items[].unit_price': TOLD,
    'items[].supplier_id': TOLD,
    'items[].tax_rate': TOLD,
    supplier_id: TOLD,
    tax_rate: TOLD,
    category_id: TOLD,
    location_id: TOLD,
    expected_date: TOLD,
    notes: text('Nota'),
  },
  approve_receive_purchase_order: {
    purchase_order_id: DETAIL,
    action: DETAIL,
    'items[].id': DETAIL,
    'items[].quantity_received': DETAIL,
    'items[].serial_numbers': DETAIL,
    'items[].new_base_price': DETAIL,
    'items[].new_profit_margin': DETAIL,
    notes: text('Nota'),
    supplier_invoice_number: text('Factura del proveedor'),
    supplier_invoice_date: text('Fecha de la factura'),
    no_tax_confirmed: TOLD,
  },
  record_po_payment: {
    purchase_order_id: TOLD,
    amount: money('Pago'),
    payment_date: text('Fecha', 'payment'),
    payment_method: text('Medio de pago'),
    reference: text('Referencia'),
    notes: text('Nota'),
    payment_schedule_id: text('Cuota del plan, número interno'),
  },
  pay_payable: {
    payable_id: TOLD,
    amount: money('Pago'),
    payment_method: text('Medio de pago'),
    reference: text('Referencia'),
    notes: text('Nota'),
  },
  create_expense: {
    amount: money('Monto'),
    expense_date: text('Fecha'),
    description: text('Descripción'),
    category_id: text('Categoría'),
    currency: text('Moneda'),
    notes: text('Nota'),
  },
  approve_expense: { expense_id: TOLD, opening_cutoff: text('No está en tus saldos iniciales con corte', 'opening_cutoff') },
  open_cash_session: { cash_register_id: text('Caja'), opening_amount: money('Base inicial') },
  close_cash_session: {
    session_id: TOLD,
    actual_closing_amount: money('Efectivo contado'),
    closing_notes: text('Nota del cierre'),
    pending_decision: text('Órdenes pendientes'),
    // Huella interna de esas órdenes: no le dice nada a la persona.
    pending_fingerprint: TOLD,
    override_reason: text('Motivo de excepción'),
    discrepancy_reviewed: TOLD,
    discrepancy_reason: text('Motivo de la diferencia'),
  },
  record_cash_movement: {
    session_id: TOLD,
    type: text('Tipo'),
    amount: money('Monto'),
    reference: text('Referencia'),
    notes: text('Motivo'),
  },
  create_invoice_from_order: { order_id: DETAIL },
  validate_invoice: { invoice_id: TOLD },
  send_invoice_dian: { invoice_id: TOLD },
  accept_invoice: { invoice_id: TOLD, action: TOLD, note: text('Nota', 'nota') },
};

const given = (value: unknown): boolean =>
  value !== null &&
  value !== undefined &&
  !(typeof value === 'string' && !value.trim()) &&
  !(Array.isArray(value) && value.length === 0);
const isObject = (value: unknown): value is Args =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const number = (value: unknown): number | null => {
  const parsed = given(value) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
const rows = (value: unknown): Args[] => (Array.isArray(value) ? value.filter(isObject) : []);
const ids = (value: unknown): number[] => [
  ...new Set((Array.isArray(value) ? value : [value]).filter(given).map(Number)),
];

/** `[ruta, valor]` de cada dato que de verdad llegó. */
export function givenArgs(args: Args, rules: Readonly<Record<string, ArgRule>>): [string, unknown][] {
  const found: [string, unknown][] = [];
  const walk = (value: Args, prefix: string) => {
    for (const [key, item] of Object.entries(value)) {
      const path = `${prefix}${key}`;
      if (path === APPROVED_STATE_ARG || !given(item)) continue;
      if (rules[path]) found.push([path, item]);
      else if (Array.isArray(item) && item.every(isObject)) item.forEach((row) => walk(row, `${path}[].`));
      else if (isObject(item)) walk(item, `${path}.`);
      else found.push([path, item]);
    }
  };
  walk(args, '');
  return found;
}

/** En `hides`: el aviso final de la herramienta, que otra línea reemplaza. */
export const MESSAGE = 'message';
export interface ChangeDetails {
  /** Datos del resumen de la herramienta que estas líneas reemplazan. */
  hides: string[];
  lines: string[];
}

/** Algo que se va a ejecutar no se puede mostrar. */
class NotShown extends Error {}

/** El cambio no haría lo que se pidió. El mensaje es para la persona. */
export class NotApprovable extends Error {}

/**
 * Lo que se va a ejecutar y el resumen de la herramienta no dice. `null`: hay
 * un dato que no se puede mostrar, y entonces no se pide aprobar. Lanza
 * `NotApprovable` si el cambio no haría lo que la persona pidió.
 */
export async function changeDetails(
  action: string,
  args: Args,
  preview: ToolPreview,
  db: DetailReader,
  show_money: Money,
  orders: OrderQuoter,
  withholding: WithholdingQuoter,
  rules: Readonly<Record<string, ArgRule>> | undefined = SHOWN_ARGS[action],
  also_hides: readonly string[] = [],
): Promise<ChangeDetails | null> {
  if (!rules) return null;
  try {
    const own = (await DETAILS[action]?.(args, { preview, db, money: show_money, orders, withholding })) ?? {};
    const hides = [...(own.hides ?? []), ...also_hides];
    const present = new Set(preview.changes.map(({ field }) => field).filter((field) => !hides.includes(field)));
    const lines = [...(own.lines ?? [])];
    for (const [path, value] of givenArgs(args, rules)) {
      const rule = rules[path];
      if (!rule) return null;
      if (rule === TOLD || rule === DETAIL) continue;
      if ([path, ...rule.fields].some((field) => present.has(field))) continue;
      lines.push(`${rule.label}: ${await showArg(rule.as, value, db, show_money)}`);
    }
    return { hides, lines };
  } catch (error) {
    if (error instanceof NotShown) return null;
    throw error;
  }
}

async function showArg(as: Shown['as'], value: unknown, db: DetailReader, show_money: Money): Promise<string> {
  if (as === 'money') return show_money(must(number(value)));
  if (as === 'percent') return `${plain(must(number(value)))} %`;
  if (as === 'masked') return mask(String(value));
  if (as === 'text') return plain(value);
  const names = await namesOf(db, as, ids(value));
  return [...names.values()].join(', ');
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new NotShown();
  return value;
}

/** Valores internos que la persona no reconoce. */
const VALUES: Record<string, string> = {
  cash: 'efectivo',
  bank_transfer: 'transferencia',
  check: 'cheque',
  card: 'tarjeta',
  direct: 'presencial',
  online: 'en línea',
  pickup: 'recoge en tienda',
  delivery: 'a domicilio',
  direct_delivery: 'entrega directa',
  dine_in: 'en mesa',
  full: 'completa',
  amount: 'un valor exacto',
  none: 'no se devuelve',
  reuse: 'se reutiliza',
  waste: 'se desecha',
  restock: 'vuelve al inventario',
  write_off: 'se da de baja',
  no_return: 'no se recibe',
  damage: 'daño',
  loss: 'pérdida',
  theft: 'robo',
  expiration: 'vencimiento',
  count_variance: 'conteo',
  manual_correction: 'corrección',
  initial_load: 'carga inicial',
  per_session: 'por sesión',
  package: 'paquete',
  subscription: 'suscripción',
  minute: 'minutos',
  hour: 'horas',
  day: 'días',
  sales_order: 'orden de venta',
  invoice: 'factura',
  purchase_order: 'orden de compra',
  return: 'devolución',
  other: 'otro',
};

function plain(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'sí' : 'no';
  if (typeof value === 'number') return value.toLocaleString('es-CO', { maximumFractionDigits: 4 });
  if (typeof value === 'string') return VALUES[value] ?? value.trim();
  if (Array.isArray(value)) return value.map(plain).join(', ');
  if (isObject(value)) return Object.entries(value).map(([key, item]) => `${key} ${plain(item)}`).join(', ');
  throw new NotShown();
}

/** «ana@gmail.com» → «an…@gmail.com»; «3001234567» → «termina en 4567». */
export function mask(value: string): string {
  const clean = value.trim();
  const at = clean.lastIndexOf('@');
  if (at > 0) return `${clean.slice(0, Math.min(2, at))}…${clean.slice(at)}`;
  const digits = clean.replace(/\W/g, '');
  if (digits.length < 5) throw new NotShown();
  return `termina en ${digits.slice(-4)}`;
}

/** Nombres de la tienda en contexto. Uno que no aparece no se puede aprobar. */
async function namesOf(db: DetailReader, table: Named, wanted: number[]): Promise<Map<number, string>> {
  if (wanted.length === 0) return new Map();
  const where = { id: { in: wanted } };
  const select = { id: true, name: true };
  const found: { id: number; name: string | null }[] =
    table === 'product_variants'
      ? (await db.product_variants.findMany({ where, select: { ...select, sku: true } })).map(({ id, name, sku }) => ({
          id,
          name: name || sku,
        }))
      : await (db[table] as DetailReader['products']).findMany({ where, select });
  const names = new Map(found.map(({ id, name }) => [id, name ?? '']));
  return new Map(wanted.map((id) => [id, must(names.get(id) || null)]));
}

// ── Detalle propio de algunos cambios ───────────────────────────────────────

interface DetailContext {
  preview: ToolPreview;
  db: DetailReader;
  money: Money;
  orders: OrderQuoter;
  withholding: WithholdingQuoter;
}
type Detail = (args: Args, context: DetailContext) => Promise<Partial<ChangeDetails>>;

/**
 * «2 × Café (Talla M) a $5.000: $11.900, con $1.900 de impuestos». El nombre es
 * el del catálogo; el valor y los impuestos, los que quedarán en la orden.
 */
async function orderLines(args: Args, { db, money, orders }: DetailContext): Promise<string[]> {
  const items = rows(args.items);
  const [products, variants] = await Promise.all([
    namesOf(db, 'products', ids(items.map(({ product_id }) => product_id))),
    namesOf(db, 'product_variants', ids(items.map(({ product_variant_id }) => product_variant_id))),
  ]);
  const wanted = items.map((item) => {
    const quantity = must(number(item.quantity));
    const unit_price = must(number(item.unit_price));
    return {
      product_id: number(item.product_id),
      product_variant_id: number(item.product_variant_id),
      quantity,
      unit_price,
      // Igual que la herramienta cuando la IA no lo manda.
      total_price: number(item.total_price) ?? Math.round(quantity * unit_price * 100) / 100,
      tax_rate: number(item.tax_rate),
    };
  });
  const editing = given(args.order_id);
  const quote = must(await orders.quoteLines(wanted, editing ? must(number(args.order_id)) : undefined));
  const lines = items.map((item, index) => {
    const { product_id, product_variant_id, quantity, unit_price, tax_rate } = wanted[index];
    const { total, tax, price_unit_quantity } = quote.lines[index];
    // Sin producto del catálogo Vendix no tiene de dónde sacar el impuesto y la orden quedaría sin él.
    if (product_id === null && (tax_rate ?? 0) > 0 && tax === 0) {
      throw new NotApprovable(
        `«${plain(item.product_name)}» no es un producto del catálogo y por WhatsApp no se le puede cobrar impuesto. Crea el producto con su impuesto o haz la orden en Vendix.`,
      );
    }
    const name =
      product_id === null ? `${plain(item.product_name)} (sin producto del catálogo)` : products.get(product_id);
    const per = price_unit_quantity > 1 ? ` por cada ${plain(price_unit_quantity)}` : '';
    return [
      `${plain(quantity)} × ${name}${product_variant_id === null ? '' : ` (${variants.get(product_variant_id)})`} a ${money(unit_price)}${per}: ${money(total)}, ${tax > 0 ? `con ${money(tax)} de impuestos` : 'sin impuestos'}`,
      ...[item.variant_attributes, item.variant_sku, item.description, item.notes].filter(given).map(plain),
    ].join(' · ');
  });
  return [
    ...lines,
    `${editing ? 'Total nuevo' : 'Total de la orden'}: ${money(quote.total)}${quote.shipping > 0 ? `, con ${money(quote.shipping)} de envío` : ''}`,
  ];
}

async function paymentMethod(id: unknown, db: DetailReader): Promise<string> {
  const method = must(
    await db.store_payment_methods.findFirst({
      where: { id: must(number(id)) },
      select: { display_name: true, system_payment_method: { select: { display_name: true, type: true } } },
    }),
  );
  const { display_name, type } = method.system_payment_method;
  const name = method.display_name || display_name;
  // Un medio renombrado («Contado») no deja saber si el dinero entra a la caja.
  return type === 'cash' && !/efectivo/i.test(name) ? `${name} (efectivo)` : name;
}

/**
 * Lo pagado que sigue en la tienda, con la misma regla que al cancelar: los
 * pagos recibidos y los abonos de cartera, menos lo ya devuelto. No se lee
 * `orders.total_paid`, que un cobro del POS o de Vex puede dejar en 0. `null`:
 * la orden no es de esta tienda.
 */
export async function paidInOrder(
  id: number,
  db: Pick<StorePrismaService, 'orders' | 'accounts_receivable'>,
): Promise<number | null> {
  const order = await db.orders.findFirst({
    where: { id },
    select: {
      payments: { select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true } },
      refunds: {
        select: {
          state: true, amount: true, interest_refund: true, payment_id: true, ar_payment_id: true, notes: true,
        },
      },
    },
  });
  if (!order) return null;
  const receivables = await db.accounts_receivable.findMany({
    where: { source_id: id, source_type: { in: ['credit_sale', 'order'] } },
    select: { ar_payments: { select: { payment_id: true, amount: true, refunds: { select: { state: true } } } } },
  });
  const own = new Set(order.payments.map((payment) => payment.id));
  const cartera_abonos = receivables
    .flatMap(({ ar_payments }) => ar_payments)
    .filter(({ payment_id }) => payment_id === null || !own.has(payment_id))
    // Un abono devuelto ya no está pagado; por eso su devolución no se resta otra vez.
    .filter(({ refunds }) => !refunds || ['failed', 'cancelled'].includes(refunds.state))
    .reduce((sum, { amount }) => sum + Number(amount), 0);
  return retainedMoney({
    payments: order.payments,
    refunds: order.refunds.filter(({ ar_payment_id }) => ar_payment_id === null),
    cartera_abonos,
  }).toNumber();
}

async function orderTotals(id: unknown, { db, money }: DetailContext): Promise<string[]> {
  const order = must(
    await db.orders.findFirst({
      where: { id: must(number(id)) },
      select: { order_number: true, grand_total: true },
    }),
  );
  return [
    `Total de la orden ${order.order_number}: ${money(Number(order.grand_total))}`,
    `Ya pagado: ${money(must(await paidInOrder(Number(id), db)))}`,
  ];
}

/**
 * Cambiar los renglones los reemplaza todos sin su peso ni su tarifa, y deja la
 * orden sin descuento ni propina: el cliente quedaría cobrado por otro valor.
 */
async function assertSimpleOrder(id: unknown, db: DetailReader): Promise<void> {
  const order = must(
    await db.orders.findFirst({
      where: { id: must(number(id)) },
      select: {
        discount_amount: true,
        tip_amount: true,
        order_items: {
          where: { cancelled_at: null },
          select: {
            discount_amount: true,
            weight: true,
            applied_price_tier_id: true,
            // Queda aunque después borren la tarifa.
            applied_price_tier_name_snapshot: true,
          },
        },
      },
    }),
  );
  const items: Args[] = order.order_items;
  const has = (value: unknown) => Number(value ?? 0) > 0;
  const lost = [
    ...(has(order.discount_amount) || items.some((item) => has(item.discount_amount)) ? ['descuento'] : []),
    ...(has(order.tip_amount) ? ['propina'] : []),
    ...(items.some(({ weight }) => has(weight)) ? ['productos por peso'] : []),
    ...(items.some((item) => given(item.applied_price_tier_id) || given(item.applied_price_tier_name_snapshot))
      ? ['productos con tarifa, por ejemplo por caja']
      : []),
  ];
  if (lost.length > 0) {
    throw new NotApprovable(
      `Esa orden tiene ${lost.join(' y ')}, y cambiarla por WhatsApp dañaría el valor que se cobra. Cámbiala en Vendix.`,
    );
  }
}

/** El envío que se pide debe aplicarse tal cual y sin mover el total de la orden. */
async function assertSameTotal({ order_id, shipping_method_id, shipping_rate_id }: Args, db: DetailReader): Promise<void> {
  if (!given(shipping_method_id) && !given(shipping_rate_id)) return;
  const order = must(
    await db.orders.findFirst({
      where: { id: must(number(order_id)) },
      select: { shipping_method_id: true, shipping_rate_id: true, shipping_cost: true, payments: { select: { state: true } } },
    }),
  );
  // Al despachar no se cambia un envío ya elegido, ni se usa una tarifa sin su método.
  const ignored = order.shipping_method_id
    ? (given(shipping_method_id) && number(shipping_method_id) !== order.shipping_method_id) ||
      (given(shipping_rate_id) && number(shipping_rate_id) !== order.shipping_rate_id)
    : !given(shipping_method_id);
  if (ignored) {
    throw new NotApprovable('Al despachar por WhatsApp no se puede cambiar el envío de esa orden. Cámbialo en Vendix.');
  }
  if (order.shipping_method_id) return;
  // Con un cobro, Vendix rechaza cualquier tarifa que no valga lo mismo.
  const charged = order.payments.some(({ state }) => !!state && state !== 'failed' && state !== 'cancelled');
  if (!charged && (given(shipping_rate_id) || Number(order.shipping_cost ?? 0) > 0)) {
    throw new NotApprovable('Con ese envío cambiaría el total de la orden. Elige el envío en Vendix y después despáchala.');
  }
}

/** «Retención: $25.000. Sale de caja o banco: $975.000». Vacío: sale el pago completo. */
export function withheldNote(amount: number, withheld: number, money: Money): string {
  if (!(withheld > 0)) return '';
  return `Retención: ${money(withheld)}. Sale de caja o banco: ${money(toMoney(amount - withheld))}`;
}
const toMoney = (value: number): number => Math.round(value * 100) / 100;

async function withheldLines(
  purchase: { id: unknown; organization_id: number; supplier_id: number | null },
  amount: unknown,
  { preview, money, withholding }: DetailContext,
): Promise<string[]> {
  // Si el pago solo se pide a un flujo de aprobación, todavía no sale plata.
  if (!preview.changes.some(({ field }) => field === 'balance')) return [];
  const paid = must(number(amount));
  const withheld = await withholding.previewOnPayment({
    organization_id: purchase.organization_id,
    purchase_order_id: must(number(purchase.id)),
    supplier_id: purchase.supplier_id,
    payment_amount: paid,
  });
  return [withheldNote(paid, withheld, money)].filter(Boolean);
}

const DETAILS: Record<string, Detail> = {
  // El resumen de la herramienta solo dice cuántos: aquí van uno por uno.
  assign_products_to_category: async ({ product_ids }, { db }) => ({
    lines: [...(await namesOf(db, 'products', ids(product_ids))).values()].map((name) => `Producto: ${name}`),
  }),

  // Un producto tiene una sola marca: la que tiene hoy es la que pierde.
  assign_products_to_brand: async ({ product_ids }, { db }) => {
    const wanted = ids(product_ids);
    const found: { id: number; name: string; brands: { name: string } | null }[] = await db.products.findMany({
      where: { id: { in: wanted } },
      select: { id: true, name: true, brands: { select: { name: true } } },
    });
    const known = new Map(found.map((product) => [product.id, product]));
    return {
      lines: wanted.map((id) => {
        const { name, brands } = must(known.get(id));
        return `Producto: ${name}, ${brands ? `hoy de la marca ${brands.name}` : 'hoy sin marca'}`;
      }),
    };
  },

  update_product: async ({ brand_id }, { db }) =>
    given(brand_id)
      ? {
          hides: ['brand_id'],
          lines: [`Marca nueva: ${[...(await namesOf(db, 'brands', ids(brand_id))).values()].join()}`],
        }
      : {},

  activate_promotion: async ({ promotion_id }, { db, money }) => {
    const promotion = must(
      await db.promotions.findFirst({
        where: { id: must(number(promotion_id)) },
        select: { type: true, value: true, min_purchase_amount: true, max_discount_amount: true, is_auto_apply: true },
      }),
    );
    const value = Number(promotion.value);
    return {
      lines: [
        `Descuento: ${promotion.type === 'percentage' ? `${plain(value)} %` : money(value)}`,
        ...(promotion.min_purchase_amount ? [`Compra mínima: ${money(Number(promotion.min_purchase_amount))}`] : []),
        ...(promotion.max_discount_amount
          ? [`Tope del descuento: ${money(Number(promotion.max_discount_amount))}`]
          : []),
        `Se aplica sola: ${plain(promotion.is_auto_apply)}`,
      ],
    };
  },

  adjust_stock: async ({ items }, { db, money }) => {
    const told = rows(items).filter(({ unit_cost, adjustment_type }) => given(unit_cost) || given(adjustment_type));
    const names = await namesOf(db, 'products', ids(told.map(({ product_id }) => product_id)));
    return {
      lines: told.map(({ product_id, unit_cost, adjustment_type }) =>
        [
          `${names.get(Number(product_id))}: ${given(adjustment_type) ? plain(adjustment_type) : 'ajuste'}`,
          ...(given(unit_cost) ? [`costo por unidad ${money(must(number(unit_cost)))}`] : []),
        ].join(', '),
      ),
    };
  },

  create_stock_transfer: async ({ items }) => ({
    lines: rows(items).flatMap(({ batch_id }) => (given(batch_id) ? [`Lote, número interno: ${plain(batch_id)}`] : [])),
  }),

  create_order: async (args, context) => ({
    hides: ['items', 'subtotal', 'cliente'],
    lines: [`Cliente: ${await customerOf(args, context.db)}`, ...(await orderLines(args, context))],
  }),

  manage_order_items: async (args, context) => {
    await assertSimpleOrder(args.order_id, context.db);
    const now = context.preview.changes.find(({ field }) => field === 'items')?.from;
    return {
      hides: ['items'],
      lines: [
        ...(given(now) ? [`Hoy tiene: ${plain(now)}`] : []),
        ...(await orderTotals(args.order_id, context)),
        'Queda así:',
        ...(await orderLines(args, context)),
      ],
    };
  },

  ship_order: async (args, { db, money }) => {
    await assertSameTotal(args, db);
    const { shipping_rate_id } = args;
    if (!given(shipping_rate_id)) return {};
    const rate = must(
      await db.shipping_rates.findFirst({
        where: { id: must(number(shipping_rate_id)) },
        select: { name: true, base_cost: true },
      }),
    );
    return { lines: [`Tarifa de envío: ${rate.name || 'sin nombre'}, desde ${money(Number(rate.base_cost))}`] };
  },

  convert_quotation_to_order: async ({ quotation_id }, { db, money }) => {
    const quotation = must(
      await db.quotations.findFirst({ where: { id: must(number(quotation_id)) }, select: { grand_total: true } }),
    );
    return {
      lines: [
        `Total de la cotización: ${money(Number(quotation.grand_total))}`,
        'La orden calcula otra vez los impuestos: al crearla te digo su total',
      ],
    };
  },

  pay_payable: async ({ payable_id, amount }, context) => {
    const payable = must(
      await context.db.accounts_payable.findFirst({
        where: { id: must(number(payable_id)) },
        select: { organization_id: true, supplier_id: true, source_type: true, source_id: true },
      }),
    );
    // Solo la cuenta de una compra puede traer una retención pendiente.
    if (payable.source_type !== 'purchase_order' || payable.source_id === null) return {};
    return { lines: await withheldLines({ ...payable, id: payable.source_id }, amount, context) };
  },

  record_po_payment: async ({ purchase_order_id, amount }, context) => {
    const purchase = must(
      await context.db.purchase_orders.findFirst({
        where: { id: must(number(purchase_order_id)) },
        select: { id: true, organization_id: true, supplier_id: true },
      }),
    );
    return { lines: await withheldLines(purchase, amount, context) };
  },

  cancel_order: async ({ order_id }, context) => ({
    // Su aviso repite lo pagado, leído de un saldo que puede estar sin actualizar.
    hides: [MESSAGE],
    lines: [
      ...(await orderTotals(order_id, context)),
      ...((await paidInOrder(Number(order_id), context.db)) ? ['Al cancelar se devuelve lo pagado'] : []),
    ],
  }),

  create_invoice_from_order: async ({ order_id }, context) => ({ lines: await orderTotals(order_id, context) }),

  pay_order: async ({ store_payment_method_id, payment_type }, { db }) => ({
    hides: ['metodo'],
    lines: [
      `Medio de pago: ${await paymentMethod(store_payment_method_id, db)}, ${plain(payment_type ?? 'direct')}`,
    ],
  }),

  refund_order: async ({ order_id, items }, { db }) => {
    const order = must(
      await db.orders.findFirst({
        where: { id: must(number(order_id)) },
        select: { order_items: { select: { id: true, product_name: true } } },
      }),
    );
    const names = new Map(order.order_items.map(({ id, product_name }) => [id, product_name]));
    const returned = rows(items);
    const places = await namesOf(db, 'inventory_locations', ids(returned.map(({ location_id }) => location_id)));
    return {
      lines: returned.map(({ order_item_id, quantity, inventory_action, location_id, reason }) =>
        [
          `${plain(quantity)} × ${must(names.get(Number(order_item_id)))}: ${plain(inventory_action)}`,
          ...(given(location_id) ? [`en ${places.get(Number(location_id))}`] : []),
          ...(given(reason) ? [plain(reason)] : []),
        ].join(', '),
      ),
    };
  },

  approve_receive_purchase_order: async ({ purchase_order_id, action, items }, { preview, db, money }) => {
    const order = must(await findPurchaseOrder(purchase_order_id, db));
    const lines = [`Total de la orden: ${money(Number(order.total_amount))}`];
    // Solo aprobar, o solo pedir la aprobación, no recibe nada.
    if (action === 'approve' || !receives(preview)) return { lines };
    const known = new Map(order.purchase_order_items.map((line) => [line.id, line]));
    for (const { id, serial_numbers, new_base_price, new_profit_margin } of rows(items)) {
      const line = must(known.get(Number(id)));
      const variant = line.product_variants;
      const name = `${line.products.name}${variant ? ` (${variant.name || variant.sku})` : ''}`;
      const today = Number(variant?.price_override ?? line.products.base_price ?? 0);
      const price = number(new_base_price);
      const margin = number(new_profit_margin);
      if (price !== null) lines.push(`⚠ Precio de venta de ${name}: ${money(today)} → ${money(price)}`);
      if (margin !== null) {
        lines.push(
          `⚠ Margen de ${name}: ${plain(margin)} %${price === null ? `, y cambia su precio de venta de ${money(today)}` : ''}`,
        );
      }
      if (given(serial_numbers)) lines.push(`Seriales de ${name}: ${plain(serial_numbers)}`);
    }
    return { lines };
  },
};

async function customerOf({ customer_id, customer_alias }: Args, db: DetailReader): Promise<string> {
  const alias = given(customer_alias) ? plain(customer_alias) : '';
  if (!given(customer_id)) return alias || 'mostrador, sin cliente';
  const customer = must(
    await db.users.findFirst({
      // `users` no se filtra solo: debe ser cliente de esta tienda.
      where: {
        id: must(number(customer_id)),
        store_users: { some: { store_id: must(RequestContextService.getStoreId()) } },
      },
      select: { first_name: true, last_name: true },
    }),
  );
  const name = `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim();
  return [must(name || null), ...(alias ? [alias] : [])].join(' · ');
}

interface PurchaseOrder {
  total_amount: unknown;
  purchase_order_items: {
    id: number;
    quantity_ordered: number;
    unit_cost: unknown;
    tax_amount: unknown;
    tax_rate: unknown;
    products: { name: string; base_price: unknown };
    product_variants: { name: string | null; sku: string; price_override: unknown } | null;
  }[];
}

const findPurchaseOrder = (
  id: unknown,
  db: Pick<DetailReader, 'purchase_orders'>,
): Promise<PurchaseOrder | null> =>
  db.purchase_orders.findFirst({
    where: { id: Number(id) },
    select: {
      total_amount: true,
      purchase_order_items: {
        select: {
          id: true,
          quantity_ordered: true,
          unit_cost: true,
          tax_amount: true,
          tax_rate: true,
          products: { select: { name: true, base_price: true } },
          product_variants: { select: { name: true, sku: true, price_override: true } },
        },
      },
    },
  });

const receives = (preview: ToolPreview): boolean => preview.changes.some(({ field }) => field === 'reception');

/**
 * Lo que cuesta la mercancía que se recibe ahora, con impuestos y sin flete: la
 * misma cuenta que hace la recepción. `null`: no se recibe nada; `NaN`: no se
 * sabe cuánto.
 */
export async function receivedValue(
  { purchase_order_id, items }: Args,
  preview: ToolPreview,
  db: Pick<DetailReader, 'purchase_orders'>,
): Promise<number | null> {
  if (!receives(preview)) return null;
  const order = await findPurchaseOrder(purchase_order_id, db);
  const known = new Map(order?.purchase_order_items.map((line) => [line.id, line]));
  const total = rows(items).reduce((sum, { id, quantity_received }) => {
    const line = known.get(Number(id));
    if (!line) return NaN;
    const cost = Number(line.unit_cost ?? 0);
    const tax =
      line.tax_amount !== null && line.quantity_ordered > 0
        ? Number(line.tax_amount) / line.quantity_ordered
        : (cost * Number(line.tax_rate ?? 0)) / 100;
    return sum + Math.max(0, number(quantity_received) ?? NaN) * (cost + tax);
  }, 0);
  return Math.round(total * 100) / 100;
}

// ── Medio de pago de abonos y pagos a proveedores ───────────────────────────

/** Cambios que reciben el medio como texto libre. */
const FREE_METHOD = ['collect_receivable', 'pay_payable', 'record_po_payment'];
const METHODS: [RegExp, string][] = [
  [/^(?:en |de )?(?:cash|efectivo|contado|(?:dinero|plata) en efectivo)$/, 'cash'],
  [/^(?:por |con )?(?:bank transfer|transferencia(?: bancaria)?|transfer|consignacion(?: bancaria)?)$/, 'bank_transfer'],
  [/^(?:en |con )?(?:check|cheque)$/, 'check'],
];
/** «caja», «plata»: puede ser efectivo, y así escrito no entraría a la caja. */
const MAYBE_CASH = /\b(?:efectivo|cash|contado|caja(?! social)|plata|dinero|billetes?)\b/;
/** Medios que no son efectivo y quedan como la persona los dijo. */
const OTHER_METHODS =
  /\b(?:transferencia|transfer|consignacion|cheque|check|tarjeta|card|datafono|voucher|nequi|daviplata|bre b|llave|pse|qr|wompi|paypal|stripe|efecty|giro|banco|bancolombia|davivienda|bbva|colpatria|itau|falabella|caja social|av villas|nubank|nu|lulo)\b/;

/**
 * El medio con el nombre que Vendix reconoce: solo `cash` entra a la caja.
 * `null`: falta, no se reconoce o puede ser efectivo, y hay que preguntarlo.
 */
export function withKnownMethod(action: string, args: Args): Args | null {
  if (!FREE_METHOD.includes(action)) return args;
  const said = normalizeText(typeof args.payment_method === 'string' ? args.payment_method : '');
  if (!said) return null;
  const known = METHODS.find(([pattern]) => pattern.test(said));
  if (known) return { ...args, payment_method: known[1] };
  return OTHER_METHODS.test(said) && !MAYBE_CASH.test(said) ? args : null;
}

/**
 * Cartera solo tiene efectivo, transferencia y cheque: lo ya reconocido que no
 * es ninguno (Nequi, tarjeta, un banco) entró al banco y va como transferencia.
 */
export function withScreenMethod(args: Args): Args {
  const said = String(args.payment_method);
  if (['cash', 'bank_transfer', 'check'].includes(said)) return args;
  return {
    ...args,
    payment_method: /\b(?:cheque|check)\b/i.test(said) ? 'check' : 'bank_transfer',
  };
}

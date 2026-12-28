import type {
  FilterConfig,
  FilterValues,
} from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import type {
  OrderChannel,
  OrderInvoiceFilter,
  OrderQuery,
  OrderState,
  PaymentStatus,
} from '../interfaces/order.interface';
import type { BulkOrderOption, BulkOrderOptions } from './orders-bulk.interface';

/** Tope por lista del servidor (`MAX_ORDER_FILTER_VALUES`). */
export const MAX_FILTER_VALUES = 50;

/** Filtros cuya lista trae la tienda: sin nada que elegir, no se muestran. */
const ID_FILTERS = [
  'payment_method_ids',
  'staff_ids',
  'table_ids',
  'category_ids',
  'route_ids',
  'shipping_zone_ids',
  'customer_segment_ids',
  'customer_tag_ids',
] as const satisfies ReadonlyArray<keyof OrderQuery>;

const byId = (options: readonly BulkOrderOption[]) =>
  options.map((option) => ({ value: String(option.id), label: option.name }));

/** Filtros de la edición masiva de órdenes, con las listas de la tienda. */
export function bulkOrderFilterConfigs(options: BulkOrderOptions): FilterConfig[] {
  const list = (
    key: string,
    label: string,
    placeholder: string,
    values: FilterConfig['options'] = [],
  ): FilterConfig[] =>
    values.length
      ? [{ key, label, placeholder, type: 'multi-select', options: values }]
      : [];

  return [
    ...list('status', 'Estado', 'Todos los estados', [
      { value: 'draft', label: 'Borrador' },
      { value: 'created', label: 'Creada' },
      { value: 'pending_payment', label: 'Pago pendiente' },
      { value: 'processing', label: 'Procesando' },
      { value: 'shipped', label: 'Enviada' },
      { value: 'delivered', label: 'Entregada' },
      { value: 'cancelled', label: 'Cancelada' },
      { value: 'refunded', label: 'Reembolsada' },
      { value: 'finished', label: 'Finalizada' },
    ]),
    ...list('channel', 'Canal', 'Todos los canales', [
      { value: 'pos', label: 'POS' },
      { value: 'ecommerce', label: 'Online' },
      { value: 'agent', label: 'IA' },
      { value: 'whatsapp', label: 'WhatsApp' },
      { value: 'marketplace', label: 'Marketplace' },
    ]),
    ...list('delivery_type', 'Tipo de entrega', 'Todos', [
      { value: 'home_delivery', label: 'Domicilio' },
      { value: 'pickup', label: 'Recoge en tienda' },
      { value: 'direct_delivery', label: 'Entrega en mostrador' },
      { value: 'dine_in', label: 'En mesa' },
      { value: 'other', label: 'Otro' },
    ]),
    ...list('payment_status', 'Estado de pago', 'Todos', [
      { value: 'pending', label: 'Pendiente' },
      { value: 'succeeded', label: 'Pagado' },
      { value: 'authorized', label: 'Autorizado' },
      { value: 'captured', label: 'Capturado' },
      { value: 'failed', label: 'Fallido' },
      { value: 'partially_refunded', label: 'Reembolso parcial' },
      { value: 'refunded', label: 'Reembolsado' },
      { value: 'cancelled', label: 'Cancelado' },
    ]),
    ...list(
      'payment_method_ids',
      'Método de pago',
      'Todos',
      byId(options.payment_methods),
    ),
    ...list('invoice_status', 'Factura', 'Todas', [
      { value: 'none', label: 'Sin factura' },
      { value: 'invoiced', label: 'Facturada' },
      { value: 'rejected', label: 'Rechazada' },
    ]),
    {
      key: 'credit_balance',
      label: 'Crédito',
      type: 'select',
      placeholder: 'Todas',
      options: [{ value: 'true', label: 'A crédito con saldo' }],
    },
    {
      key: 'min_total',
      label: 'Valor desde',
      type: 'amount',
      placeholder: 'Mínimo',
    },
    {
      key: 'max_total',
      label: 'Valor hasta',
      type: 'amount',
      placeholder: 'Máximo',
    },
    {
      key: 'product',
      label: 'Producto que contiene',
      type: 'text',
      placeholder: 'Nombre o SKU',
    },
    ...list(
      'category_ids',
      'Categoría que contiene',
      'Todas',
      byId(options.categories),
    ),
    ...list(
      'staff_ids',
      'Vendedor o cajero',
      'Todos',
      options.staff.map((person) => ({
        value: String(person.id),
        label: person.active ? person.name : `${person.name} (inactivo)`,
      })),
    ),
    ...list('table_ids', 'Mesa', 'Todas', byId(options.tables)),
    ...list(
      'table_zones',
      'Zona de mesas',
      'Todas',
      options.table_zones.map((zone) => ({ value: zone, label: zone })),
    ),
    ...list('route_ids', 'Ruta', 'Todas', byId(options.routes)),
    ...list(
      'shipping_zone_ids',
      'Zona de envío',
      'Todas',
      byId(options.shipping_zones),
    ),
    {
      key: 'has_customer',
      label: 'Cliente',
      type: 'select',
      placeholder: 'Todos',
      options: [
        { value: 'true', label: 'Con cliente' },
        { value: 'false', label: 'Sin cliente (Consumidor final)' },
      ],
    },
    ...list(
      'customer_segment_ids',
      'Segmento del cliente',
      'Todos',
      byId(options.customer_segments),
    ),
    ...list(
      'customer_tag_ids',
      'Etiqueta del cliente',
      'Todas',
      byId(options.customer_tags),
    ),
    {
      key: 'date',
      label: 'Fecha',
      type: 'date-range',
      calendar: true,
      withTime: true,
      emptyWhenUnset: true,
      startKey: 'date_from',
      endKey: 'date_to',
    },
  ];
}

const many = (values: FilterValues, key: string): string[] => {
  const value = values[key];
  return Array.isArray(value) ? value : value ? [value] : [];
};

const one = (values: FilterValues, key: string): string => {
  const value = values[key];
  return typeof value === 'string' ? value.trim() : '';
};

/** Valores del panel → consulta del listado (y de la selección completa). */
export function bulkOrderFilterQuery(values: FilterValues): OrderQuery {
  const query: OrderQuery = {};

  const status = many(values, 'status');
  if (status.length) query.status = status as OrderState[];
  const channel = many(values, 'channel');
  if (channel.length) query.channel = channel as OrderChannel[];
  const paymentStatus = many(values, 'payment_status');
  if (paymentStatus.length) {
    query.payment_status = paymentStatus as PaymentStatus[];
  }
  const invoice = many(values, 'invoice_status');
  if (invoice.length) query.invoice_status = invoice as OrderInvoiceFilter[];
  const delivery = many(values, 'delivery_type');
  if (delivery.length) query.delivery_type = delivery;
  const zones = many(values, 'table_zones');
  if (zones.length) query.table_zones = zones;
  for (const key of ID_FILTERS) {
    const ids = many(values, key).map(Number);
    if (ids.length) query[key] = ids;
  }

  const product = one(values, 'product');
  if (product) query.product = product;
  for (const key of ['min_total', 'max_total'] as const) {
    const raw = one(values, key);
    const amount = Number(raw);
    if (raw && Number.isFinite(amount) && amount >= 0) query[key] = amount;
  }
  if (one(values, 'credit_balance') === 'true') query.credit_balance = true;
  const hasCustomer = one(values, 'has_customer');
  if (hasCustomer) query.has_customer = hasCustomer === 'true';
  const from = one(values, 'date_from');
  if (from) query.date_from = from;
  const to = one(values, 'date_to');
  if (to) query.date_to = to;
  return query;
}

/** Nombre del filtro que pasa del tope del servidor, o `null`. */
export function overfilledFilter(
  values: FilterValues,
  configs: readonly FilterConfig[],
): string | null {
  return (
    configs.find((config) => many(values, config.key).length > MAX_FILTER_VALUES)
      ?.label ?? null
  );
}

/** «Valor desde» mayor que «Valor hasta»: ninguna orden puede cumplirlo. */
export function hasInvertedTotals(values: FilterValues): boolean {
  const { min_total, max_total } = bulkOrderFilterQuery(values);
  return (
    min_total !== undefined && max_total !== undefined && min_total > max_total
  );
}

// ─── Filtros guardados ───────────────────────────────────────────────────────

export interface SavedOrderFilter {
  name: string;
  values: FilterValues;
}

export const MAX_SAVED_FILTERS = 12;

/** Solo lo que filtra: sin claves vacías, para comparar y guardar limpio. */
export function activeFilterValues(values: FilterValues): FilterValues {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : !!value,
    ),
  );
}

/** Lee lo guardado en el navegador; lo ilegible se ignora. */
export function parseSavedFilters(raw: string | null): SavedOrderFilter[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedOrderFilter =>
        typeof item?.name === 'string' &&
        !!item.values &&
        typeof item.values === 'object' &&
        !Array.isArray(item.values),
    );
  } catch {
    return [];
  }
}

/** Guarda con ese nombre; uno repetido se reemplaza en su lugar. */
export function withSavedFilter(
  saved: readonly SavedOrderFilter[],
  name: string,
  values: FilterValues,
): SavedOrderFilter[] {
  const entry = { name: name.trim(), values: activeFilterValues(values) };
  const same = (item: SavedOrderFilter) =>
    item.name.toLocaleLowerCase() === entry.name.toLocaleLowerCase();
  return saved.some(same)
    ? saved.map((item) => (same(item) ? entry : item))
    : [...saved, entry];
}

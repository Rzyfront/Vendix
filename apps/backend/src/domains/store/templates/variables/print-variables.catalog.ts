/**
 * QUI-1199 (S7, D11, D12) · Variables of the print templates.
 *
 * A print variable is the real path of `StandardPrintDataModel`
 * (`interfaces/standard-print-data.model.ts`), the object every provider
 * fills and `PrintTemplateCompilerService` reads: `{{customer.name}}`,
 * `{{totals.grand_total_formatted}}`. Row fields of `items` and `taxes` are
 * written bare inside their `{{#each}}` block. The catalog of a format is this
 * model catalog plus the variables its provider declares
 * (`getAvailableTokens`), whose label and example win for that format.
 *
 * Pure module (no Nest dependencies) so `PrintFormatsService` validates the
 * save with the same rule the API publishes.
 */
import type { PrintTokenDefinition } from '../../print-formats/interfaces/print-format.interface';
import type {
  TemplateVariable,
  TemplateVariableCatalog,
  TemplateVariableGroup,
  TemplateVariableGroupKey,
} from './template-variables.types';

/** Free bag each provider fills with its own data (`custom_variables.*`). */
export const PRINT_FORMAT_DATA_PREFIX = 'custom_variables.';

const PRINT_VARIABLE_GROUP_LABEL: Partial<Record<TemplateVariableGroupKey, string>> = {
  store: 'Tienda',
  customer: 'Cliente',
  supplier: 'Proveedor',
  order: 'Orden',
  products: 'Productos',
  payment: 'Pago',
  invoice: 'Factura',
  format: 'Datos del formato',
};

const PRINT_GROUP_ORDER: TemplateVariableGroupKey[] = [
  'store',
  'customer',
  'supplier',
  'order',
  'products',
  'payment',
  'invoice',
  'format',
];

type Entry = Omit<TemplateVariable, 'description' | 'kind'> &
  Partial<Pick<TemplateVariable, 'description' | 'kind'>>;

function entry(
  group: TemplateVariableGroupKey,
  key: string,
  label: string,
  sample: string,
  description?: string,
  extra: Partial<TemplateVariable> = {},
): Entry {
  return { group, key, label, sample, description, ...extra };
}

interface PartySamples {
  name: string;
  legal_name: string;
  tax_id: string;
  phone: string;
  email: string;
  address: string;
  city: string;
}

/** The fields of `StandardPrintParty` for one prefix (`store`, `customer`…). */
function party(
  group: TemplateVariableGroupKey,
  prefix: string,
  noun: string,
  samples: PartySamples,
  withLogo = false,
): Entry[] {
  const list: Entry[] = [
    entry(group, `${prefix}.name`, `Nombre ${noun}`, samples.name),
    entry(group, `${prefix}.legal_name`, `Razón social ${noun}`, samples.legal_name),
    entry(group, `${prefix}.tax_id`, `NIT o documento ${noun}`, samples.tax_id),
    entry(group, `${prefix}.phone`, `Teléfono ${noun}`, samples.phone),
    entry(group, `${prefix}.email`, `Correo ${noun}`, samples.email),
    entry(group, `${prefix}.address`, `Dirección ${noun}`, samples.address, 'Dirección completa en una línea'),
    entry(group, `${prefix}.address_line1`, `Dirección ${noun} (línea 1)`, samples.address),
    entry(group, `${prefix}.address_line2`, `Dirección ${noun} (línea 2)`, 'Oficina 301'),
    entry(group, `${prefix}.city`, `Ciudad ${noun}`, samples.city),
    entry(group, `${prefix}.state_province`, `Departamento ${noun}`, 'Cundinamarca'),
    entry(group, `${prefix}.country`, `País ${noun}`, 'Colombia'),
    entry(group, `${prefix}.tax_regime`, `Régimen tributario ${noun}`, 'Responsable de IVA'),
    entry(group, `${prefix}.fiscal_qualities`, `Calidades fiscales ${noun}`, 'Gran contribuyente'),
    entry(group, `${prefix}.fiscal_responsibilities`, `Responsabilidades fiscales ${noun}`, 'O-13, O-15'),
  ];
  if (withLogo) {
    list.push(entry(group, `${prefix}.logo_url`, `Logo ${noun} (URL)`, 'https://tiendademo.vendix.com/logo.png'));
  }
  return list;
}

const ITEM = (key: string, label: string, sample: string, description?: string) =>
  entry('products', key, label, sample, description, { collection: 'items' });

const TAX = (key: string, label: string, sample: string) =>
  entry('invoice', key, label, sample, undefined, { collection: 'taxes' });

/** Every path of `StandardPrintDataModel`; each format offers the ones its print fills (`FORMAT_FILLED_FIELDS`). */
const MODEL_ENTRIES: Entry[] = [
  ...party('store', 'store', 'de la tienda', {
    name: 'Tienda Demo',
    legal_name: 'Tienda Demo S.A.S.',
    tax_id: '900.123.456-7',
    phone: '601 555 0000',
    email: 'hola@tiendademo.com',
    address: 'Calle 10 # 5-20',
    city: 'Bogotá D.C.',
  }, true),
  entry('store', 'store.rnt', 'RNT de la tienda', '12345', 'Registro Nacional de Turismo; vacío si la tienda no lo registró'),
  ...party('customer', 'customer', 'del cliente', {
    name: 'María García',
    legal_name: 'María García',
    tax_id: '1.020.304.050',
    phone: '300 123 4567',
    email: 'maria@correo.com',
    address: 'Carrera 15 # 88-64',
    city: 'Bogotá D.C.',
  }),

  entry('order', 'document.number', 'Número del documento', 'POS-1002'),
  entry('order', 'document.prefix', 'Prefijo del documento', 'POS'),
  entry('order', 'document.date', 'Fecha (técnica)', '2026-12-08T14:25:00.000Z', 'Fecha sin formato; úsala con {{date document.date}}'),
  entry('order', 'document.date_formatted', 'Fecha del documento', '08/12/2026 14:25'),
  entry('order', 'document.time', 'Hora', '14:25'),
  entry('order', 'document.state', 'Estado (técnico)', 'completed'),
  entry('order', 'document.state_label', 'Estado', 'Completada'),
  entry('order', 'document.channel', 'Canal (técnico)', 'pos'),
  entry('order', 'document.channel_label', 'Canal de venta', 'Punto de venta'),
  entry('order', 'document.notes', 'Notas', 'Entregar en portería'),
  entry('order', 'document.internal_notes', 'Notas internas', 'Cliente frecuente'),
  entry('order', 'document.cashier_name', 'Cajero', 'Ana Torres'),
  entry('order', 'document.seller_name', 'Vendedor', 'Laura Gómez'),
  entry('order', 'document.pos_terminal', 'Caja o terminal', 'Caja 1'),
  entry('order', 'document.non_fiscal_disclaimer', 'Leyenda no fiscal', 'Este documento no es factura electrónica de venta.'),
  entry('order', 'document.cancellation_policy_text', 'Política de cancelación', 'Cancelación gratuita hasta 24 horas antes.'),
  entry('order', 'document.valid_until', 'Válida hasta (técnica)', '2026-12-31'),
  entry('order', 'document.valid_until_formatted', 'Válida hasta', '31/12/2026'),
  entry('order', 'document.terms_and_conditions', 'Términos y condiciones', 'Pago 50 % anticipado'),
  entry('order', 'document.reference_document_number', 'Documento referenciado', 'ORD-1002'),
  entry('order', 'document.shipping_carrier', 'Transportadora', 'Coordinadora'),
  entry('order', 'document.shipping_tracking_number', 'Número de guía', '77221144'),
  entry('order', 'document.order_reference', 'Orden de origen de la factura', 'Orden POS: #ORD2612080001'),
  entry('order', 'document.shipping_name', 'Envío: entregar a (alias)', 'Carlos'),
  entry('order', 'document.shipping_address', 'Envío: dirección completa', 'Carrera 15 # 88-64, Apto 301, Bogotá D.C.'),
  entry('order', 'document.shipping_address_line1', 'Envío: dirección', 'Carrera 15 # 88-64'),
  entry('order', 'document.shipping_address_line2', 'Envío: complemento', 'Apto 301'),
  entry('order', 'document.shipping_city', 'Envío: ciudad', 'Bogotá D.C.'),
  entry('order', 'document.shipping_phone', 'Envío: teléfono', '3001234567'),
  entry('order', 'document.origin_location', 'Bodega de origen', 'Bodega Central'),
  entry('order', 'document.destination_location', 'Bodega de destino', 'Tienda Norte'),
  entry('order', 'document.table_number', 'Número de mesa', 'Mesa 04'),
  entry('order', 'document.waiter_name', 'Mesero', 'Mateo Sánchez'),
  entry('order', 'document.guests_count', 'Comensales', '4'),
  entry('order', 'document.customer_alias', 'Alias del cliente', 'Mesa de la ventana'),
  entry('order', 'document.table_note', 'Nota de la mesa', 'Celebración de cumpleaños'),
  entry('order', 'document.order_number', 'Número de la orden', 'ORD-1002'),
  entry('order', 'document.daily_number', 'Turno del día', '27'),
  entry('order', 'document.customer_name', 'Nombre para llamar', 'Carlos'),
  entry('order', 'document.service_type_label', 'Tipo de servicio', 'Para llevar'),
  entry('order', 'totals.subtotal', 'Subtotal (número)', '80000'),
  entry('order', 'totals.subtotal_formatted', 'Subtotal', '$80.000'),
  entry('order', 'totals.discount_total', 'Descuentos (número)', '5000'),
  entry('order', 'totals.discount_total_formatted', 'Descuentos', '$5.000'),
  entry('order', 'totals.shipping_total', 'Envío (número)', '0'),
  entry('order', 'totals.shipping_total_formatted', 'Envío', '$0'),
  entry('order', 'totals.tax_total', 'Impuestos (número)', '12500'),
  entry('order', 'totals.tax_total_formatted', 'Impuestos', '$12.500'),
  entry('order', 'totals.withholding_total', 'Retenciones (número)', '0'),
  entry('order', 'totals.withholding_total_formatted', 'Retenciones', '$0'),
  entry('order', 'totals.grand_total', 'Total (número)', '87500', 'Valor sin formato; úsalo con {{money totals.grand_total}}'),
  entry('order', 'totals.grand_total_formatted', 'Total a pagar', '$87.500'),
  entry('order', 'totals.grand_total_in_words', 'Total en letras', 'Ochenta y siete mil quinientos pesos'),

  entry('products', 'items', 'Productos', '', 'Lista de productos; repite su contenido con {{#each items}}…{{/each}}', { kind: 'list' }),
  ITEM('index', 'Número de línea', '1'),
  ITEM('product_name', 'Producto', 'Camiseta básica'),
  ITEM('variant_sku', 'SKU', 'CAM-001'),
  ITEM('variant_attributes', 'Variante', 'Talla M · Azul'),
  ITEM('quantity', 'Cantidad (número)', '2'),
  ITEM('quantity_formatted', 'Cantidad', '2'),
  ITEM('unit_price', 'Precio unitario (número)', '40000'),
  ITEM('unit_price_formatted', 'Precio unitario', '$40.000'),
  ITEM('discount_amount', 'Descuento (número)', '0'),
  ITEM('discount_formatted', 'Descuento', '$0'),
  ITEM('tax_rate', 'Tarifa de impuesto', '19'),
  ITEM('tax_amount', 'Impuesto (número)', '12769'),
  ITEM('tax_name', 'Impuesto', 'IVA 19 %'),
  ITEM('tax_type', 'Tipo de impuesto', 'IVA'),
  ITEM('total_price', 'Total de la línea (número)', '80000'),
  ITEM('total_price_formatted', 'Total de la línea', '$80.000'),
  ITEM('notes', 'Nota de la línea', 'Sin cebolla'),
  ITEM('booking_summary', 'Reserva del servicio', '15/12/2026 10:00 · Ana López'),
  ITEM('modifiers', 'Modificadores', 'Extra queso', 'Lista de la línea; no se puede recorrer con un {{#each}} dentro del {{#each}} de las líneas'),
  ITEM('addons', 'Adiciones', 'Papas', 'Lista de la línea; no se puede recorrer con un {{#each}} dentro del {{#each}} de las líneas'),
  ITEM('packaging_label', 'Empaque', 'Bolsa'),
  ITEM('package_label', 'Cajas y su contenido', '2 cajas ×6 (12 unidades)'),
  ITEM('dispatched_qty', 'Cantidad despachada', '2'),
  ITEM('dispatched_qty_formatted', 'Cantidad despachada con su unidad', '2'),

  entry('payment', 'document.payment_method', 'Método de pago', 'Efectivo'),
  entry('payment', 'document.amount_paid', 'Pagado (número)', '87500'),
  entry('payment', 'document.amount_paid_formatted', 'Pagado', '$87.500'),
  entry('payment', 'document.amount_received', 'Recibido (número)', '100000'),
  entry('payment', 'document.amount_received_formatted', 'Recibido', '$100.000'),
  entry('payment', 'document.change_due', 'Cambio (número)', '12500'),
  entry('payment', 'document.change_due_formatted', 'Cambio', '$12.500'),
  entry('payment', 'totals.total_paid', 'Total pagado (número)', '87500'),
  entry('payment', 'totals.total_paid_formatted', 'Total pagado', '$87.500'),
  entry('payment', 'totals.tip_amount', 'Propina (número)', '0'),
  entry('payment', 'totals.tip_amount_formatted', 'Propina', '$0'),
  entry('payment', 'totals.tip_outside_total', 'Propina fuera del total', 'false'),
  entry('payment', 'totals.suggested_tip_amount', 'Propina sugerida (número)', '8750'),
  entry('payment', 'totals.suggested_tip_amount_formatted', 'Propina sugerida', '$8.750'),
  entry('payment', 'totals.suggested_tip_label', 'Texto de la propina sugerida', 'Propina sugerida (10 %)'),
  entry('payment', 'totals.total_with_suggested_tip', 'Total con propina (número)', '96250'),
  entry('payment', 'totals.total_with_suggested_tip_formatted', 'Total con propina', '$96.250'),

  entry('invoice', 'fiscal.cufe', 'CUFE', 'a1b2c3d4e5f6'),
  entry('invoice', 'fiscal.cude', 'CUDE', 'c1d2e3f4a5b6'),
  entry('invoice', 'fiscal.qr_code_content', 'Contenido del QR DIAN', 'NumFac:SETP990001'),
  entry('invoice', 'fiscal.qr_code_png_base64', 'Imagen del QR DIAN (Base64)', 'iVBORw0KGgo'),
  entry('invoice', 'fiscal.resolution_number', 'Resolución DIAN', '18764000001234'),
  entry('invoice', 'fiscal.resolution_prefix', 'Prefijo de la resolución', 'SETP'),
  entry('invoice', 'fiscal.resolution_range_from', 'Rango autorizado desde', '1'),
  entry('invoice', 'fiscal.resolution_range_to', 'Rango autorizado hasta', '100000'),
  entry('invoice', 'fiscal.resolution_date', 'Fecha de la resolución', '2026-01-01'),
  entry('invoice', 'fiscal.resolution_valid_from', 'Vigencia desde', '2026-01-01'),
  entry('invoice', 'fiscal.resolution_valid_to', 'Vigencia hasta', '2027-01-01'),
  entry('invoice', 'fiscal.technical_key', 'Clave técnica', 'fc8eac422eba16e2'),
  entry('invoice', 'fiscal.environment', 'Ambiente DIAN', 'production'),
  entry('invoice', 'money_basis', 'Base de los valores', 'gross'),
  entry('invoice', 'prints_vat_breakdown', 'Discrimina el IVA', 'true'),
  entry('invoice', 'taxes', 'Impuestos', '', 'Lista de impuestos; repite su contenido con {{#each taxes}}…{{/each}}', { kind: 'list' }),
  TAX('name', 'Impuesto', 'IVA 19 %'),
  TAX('rate', 'Tarifa', '19'),
  TAX('base_amount', 'Base (número)', '67227'),
  TAX('base_formatted', 'Base', '$67.227'),
  TAX('tax_amount', 'Valor (número)', '12773'),
  TAX('tax_formatted', 'Valor', '$12.773'),
  TAX('tax_type', 'Tipo', 'IVA'),
];

/** Only the purchase order fills `supplier`. */
const SUPPLIER_ENTRIES: Entry[] = party('supplier', 'supplier', 'del proveedor', {
  name: 'Textiles S.A.',
  legal_name: 'Textiles S.A.',
  tax_id: '890.100.200-5',
  phone: '604 444 0000',
  email: 'ventas@textiles.com',
  address: 'Zona Industrial Belén',
  city: 'Medellín',
});

/** Lists inside `custom_variables` a provider declares rows of. */
const FORMAT_LISTS: Record<string, Entry[]> = {
  dispatch_route: [
    entry('format', 'custom_variables.stops', 'Paradas de la ruta', '', 'Lista de paradas; repite su contenido con {{#each custom_variables.stops}}…{{/each}}', { kind: 'list' }),
  ],
};

/**
 * QUI-1199 (D96) · Blocks of the data model that only some providers
 * fill. A variable of a block a format's provider never fills would print
 * empty, so the catalog of that format does not offer it (and the save rejects
 * it). `organization.*` is not filled by any provider (only the preview's
 * made-up sample was enriched with it), so it is not offered at all.
 */
type DataBlock = 'customer' | 'supplier' | 'fiscal';

const FORMAT_DATA_BLOCKS: Record<string, readonly DataBlock[]> = {
  pos_sale_ticket: ['customer'],
  pos_electronic_invoice: ['customer', 'fiscal'],
  sales_order_invoice: ['customer'],
  dispatch_note: ['customer'],
  quotation: ['customer'],
  credit_note: ['customer', 'fiscal'],
  purchase_order: ['supplier'],
  transfer_note: [],
  fiscal_electronic_invoice: ['customer', 'fiscal'],
  fiscal_credit_note: ['customer', 'fiscal'],
  kitchen_ticket: [],
  dispatch_ticket: ['customer'],
  dispatch_route: [],
  withholding_practiced: ['customer'],
  withholding_suffered: ['customer'],
  withholding_employee_certificate: ['customer'],
  cash_session_close: [],
};

/** A format that is not in the table keeps every block (never narrows what it does not know). */
const ALL_BLOCKS: readonly DataBlock[] = ['customer', 'supplier', 'fiscal'];

function blockOf(key: string): DataBlock | null {
  if (key.startsWith('customer.')) return 'customer';
  if (key.startsWith('supplier.')) return 'supplier';
  if (key.startsWith('fiscal.')) return 'fiscal';
  return null;
}

/**
 * QUI-1199 (D139) · What the REAL print of each format fills of the
 * shared model, read from its provider's `fetchDocumentData` (and the fiscal
 * mapper it calls). The preview's made-up sample fills more (and gets the
 * store's identity), so a variable offered from the model alone could show in
 * the preview and print empty: the catalog of a format offers only these
 * `store.*`, `document.*`, `totals.*` and row fields, and the preview shows the
 * store data the paper prints (`projectPrintStoreIdentity`). A format missing
 * here keeps the whole model (never narrows what it does not know).
 */
interface FilledFields {
  store: readonly string[];
  document: readonly string[];
  totals: readonly string[];
  /** Row fields of `items`; empty = the format prints no product rows. */
  items: readonly string[];
  /** Row fields of `taxes`; empty = the format prints no tax rows. */
  taxes: readonly string[];
}

const STORE_IDENTITY = ['name', 'legal_name', 'tax_id', 'phone', 'email', 'address', 'city'] as const;
const STORE_WITH_LOGO = [...STORE_IDENTITY, 'logo_url'] as const;
/** Sale tickets, orders, invoices and notes also print the RNT (QUI-1441, `print-rnt.ts`). */
const STORE_WITH_RNT = [...STORE_WITH_LOGO, 'rnt'] as const;
const STORE_FISCAL_ISSUER = [...STORE_WITH_RNT, 'fiscal_qualities', 'fiscal_responsibilities'] as const;
const withFormatted = (...keys: string[]) => keys.flatMap((key) => [key, `${key}_formatted`]);
const STANDARD_TOTALS = withFormatted('subtotal', 'discount_total', 'shipping_total', 'tax_total', 'grand_total');
const DOCUMENT_BASE = ['number', 'date', 'date_formatted', 'state', 'state_label', 'notes'] as const;
const PRICED_ROW = [
  'index',
  'product_name',
  'variant_sku',
  'quantity',
  'unit_price',
  'unit_price_formatted',
  'discount_amount',
  'discount_formatted',
  'total_price',
  'total_price_formatted',
] as const;

const TAX_ROW = ['name', 'rate', 'base_amount', 'base_formatted', 'tax_amount', 'tax_formatted'] as const;
/** Only the POS ticket and the contract quotation say the tax type of each row. */
const TYPED_TAX_ROW = [...TAX_ROW, 'tax_type'] as const;

/** QUI-1526 — envío del pedido (`print-formats/lib/order-shipping-address.ts`). */
const ORDER_SHIPPING = [
  'shipping_name',
  'shipping_address',
  'shipping_address_line1',
  'shipping_address_line2',
  'shipping_city',
  'shipping_phone',
] as const;

/** `fiscal-document-print.mapper.ts` (`mapFiscalDocumentToPrintData`). */
const FISCAL_MAPPER: FilledFields = {
  store: STORE_FISCAL_ISSUER,
  document: [...DOCUMENT_BASE, 'valid_until', 'valid_until_formatted', 'payment_method'],
  totals: [...STANDARD_TOTALS, ...withFormatted('withholding_total'), 'grand_total_in_words'],
  items: [...PRICED_ROW, 'tax_rate', 'tax_amount'],
  taxes: TAX_ROW,
};

const WITHHOLDING_CERTIFICATE: FilledFields = {
  store: [],
  document: DOCUMENT_BASE,
  totals: withFormatted('subtotal', 'tax_total', 'grand_total'),
  items: [],
  taxes: TAX_ROW,
};

const FORMAT_FILLED_FIELDS: Record<string, FilledFields> = {
  pos_sale_ticket: {
    store: STORE_WITH_RNT,
    document: [
      ...DOCUMENT_BASE,
      'time',
      'channel',
      'internal_notes',
      'table_number',
      'waiter_name',
      'non_fiscal_disclaimer',
      'payment_method',
      ...withFormatted('amount_paid', 'amount_received', 'change_due'),
      'cancellation_policy_text',
      'customer_alias',
      // `cashier_name` se llena solo con la función de vendedor encendida: no se
      // ofrece como variable para no cambiar la muestra de los tiquetes guardados.
      'seller_name',
      ...ORDER_SHIPPING,
    ],
    totals: [
      ...STANDARD_TOTALS,
      ...withFormatted('withholding_total', 'tip_amount', 'suggested_tip_amount', 'total_with_suggested_tip', 'total_paid'),
      'suggested_tip_label',
      'tip_outside_total',
    ],
    items: [
      ...PRICED_ROW,
      'variant_attributes',
      'quantity_formatted',
      'tax_rate',
      'tax_name',
      'tax_type',
      'tax_amount',
      'notes',
      'booking_summary',
      'addons',
    ],
    taxes: TYPED_TAX_ROW,
  },
  pos_electronic_invoice: {
    ...FISCAL_MAPPER,
    document: [...FISCAL_MAPPER.document, 'cashier_name', 'seller_name', 'table_number', 'order_reference', ...ORDER_SHIPPING],
    totals: [...FISCAL_MAPPER.totals, ...withFormatted('tip_amount', 'total_paid'), 'tip_outside_total'],
  },
  fiscal_electronic_invoice: { ...FISCAL_MAPPER, document: [...FISCAL_MAPPER.document, 'order_reference', ...ORDER_SHIPPING] },
  credit_note: { ...FISCAL_MAPPER, document: [...FISCAL_MAPPER.document, 'reference_document_number'] },
  fiscal_credit_note: { ...FISCAL_MAPPER, document: [...FISCAL_MAPPER.document, 'reference_document_number'] },
  sales_order_invoice: {
    store: STORE_WITH_RNT,
    document: [...DOCUMENT_BASE, 'channel', 'internal_notes', ...ORDER_SHIPPING],
    totals: [...STANDARD_TOTALS, ...withFormatted('tip_amount')],
    items: PRICED_ROW,
    taxes: TAX_ROW,
  },
  dispatch_note: {
    store: STORE_IDENTITY,
    document: [...DOCUMENT_BASE, 'customer_alias', 'shipping_carrier', 'shipping_tracking_number'],
    totals: STANDARD_TOTALS,
    items: ['index', 'product_name', 'variant_sku', 'quantity', 'dispatched_qty', 'unit_price', 'total_price', 'discount_amount', 'tax_amount'],
    taxes: [],
  },
  quotation: {
    store: STORE_WITH_LOGO,
    document: [...DOCUMENT_BASE, 'valid_until', 'valid_until_formatted', 'channel', 'terms_and_conditions'],
    totals: STANDARD_TOTALS,
    items: [...PRICED_ROW, 'tax_rate', 'tax_amount', 'tax_name', 'tax_type', 'notes'],
    taxes: TYPED_TAX_ROW,
  },
  purchase_order: {
    store: STORE_IDENTITY,
    document: DOCUMENT_BASE,
    totals: STANDARD_TOTALS,
    items: ['index', 'product_name', 'variant_sku', 'quantity', 'unit_price', 'unit_price_formatted', 'total_price', 'total_price_formatted'],
    taxes: [],
  },
  transfer_note: {
    store: ['name'],
    document: [...DOCUMENT_BASE, 'origin_location', 'destination_location'],
    totals: [],
    items: ['index', 'product_name', 'variant_sku', 'quantity', 'notes'],
    taxes: [],
  },
  kitchen_ticket: {
    store: [],
    document: [
      ...DOCUMENT_BASE,
      'time',
      'table_number',
      'waiter_name',
      'table_note',
      'order_number',
      'daily_number',
      'customer_name',
      'service_type_label',
    ],
    totals: [],
    items: ['index', 'product_name', 'variant_sku', 'variant_attributes', 'quantity', 'notes', 'modifiers', 'packaging_label'],
    taxes: [],
  },
  dispatch_ticket: {
    store: [...STORE_WITH_LOGO, 'address_line1', 'address_line2'],
    document: [...DOCUMENT_BASE, 'time', 'customer_alias'],
    totals: [],
    items: [
      'index',
      'product_name',
      'variant_sku',
      'variant_attributes',
      'package_label',
      'addons',
      'notes',
      'quantity',
      'quantity_formatted',
      'dispatched_qty',
      'dispatched_qty_formatted',
    ],
    taxes: [],
  },
  dispatch_route: { store: [], document: DOCUMENT_BASE, totals: withFormatted('grand_total'), items: [], taxes: [] },
  withholding_practiced: WITHHOLDING_CERTIFICATE,
  withholding_suffered: WITHHOLDING_CERTIFICATE,
  withholding_employee_certificate: WITHHOLDING_CERTIFICATE,
  cash_session_close: {
    store: STORE_WITH_LOGO,
    document: [...DOCUMENT_BASE, 'time', 'pos_terminal'],
    totals: withFormatted('grand_total'),
    items: [],
    taxes: [],
  },
};

const FILLED_PREFIXES = ['store', 'document', 'totals'] as const;

/** `document.*` fields of the model (the ones a format may not fill). */
const MODEL_DOCUMENT_FIELDS: ReadonlySet<string> = new Set(
  MODEL_ENTRIES.filter((item) => !item.collection && item.key.startsWith('document.')).map((item) =>
    item.key.slice('document.'.length),
  ),
);

/** Whether the real print of a format fills this model variable. */
function isFilledByFormat(fields: FilledFields | undefined, item: Pick<Entry, 'key' | 'collection'>): boolean {
  if (!fields) return true;
  if (item.collection === 'items') return fields.items.includes(item.key);
  if (item.collection === 'taxes') return fields.taxes.includes(item.key);
  if (item.key === 'items') return fields.items.length > 0;
  if (item.key === 'taxes') return fields.taxes.length > 0;
  const [prefix, ...rest] = item.key.split('.');
  const bucket = FILLED_PREFIXES.find((candidate) => candidate === prefix);
  return bucket ? (fields[bucket] as readonly string[]).includes(rest.join('.')) : true;
}

/**
 * The made-up sample of a format shaped like its real print: the store
 * keeps only the identity fields the provider fills (a kitchen ticket prints
 * no store name) and the document drops the model fields the real print never
 * sets (the POS ticket has no cashier). Keys outside the catalog (`id`, flags
 * the composer reads) and every other block stay as they are.
 */
export function projectPrintSampleToFormat<T extends { store?: object; document?: object }>(
  formatType: string,
  data: T,
): T {
  const fields = FORMAT_FILLED_FIELDS[formatType];
  if (!fields) return data;
  const store: Record<string, unknown> = { name: '', tax_id: '' };
  for (const key of fields.store) {
    const value = (data.store as Record<string, unknown> | undefined)?.[key];
    if (value !== undefined) store[key] = value;
  }
  const document = Object.fromEntries(
    Object.entries(data.document ?? {}).filter(
      ([key]) => !MODEL_DOCUMENT_FIELDS.has(key) || fields.document.includes(key),
    ),
  );
  return { ...data, store, document } as T;
}

const cv = (key: string, label: string, sample: string, description?: string): Entry =>
  entry('format', `${PRINT_FORMAT_DATA_PREFIX}${key}`, label, sample, description);

/** A list of a provider's bag (`custom_variables.<path>`), repeated with `{{#each}}`. */
const cvList = (key: string, label: string, description: string): Entry =>
  entry('format', `${PRINT_FORMAT_DATA_PREFIX}${key}`, label, '', `${description}; repite su contenido con {{#each ${PRINT_FORMAT_DATA_PREFIX}${key}}}…{{/each}}`, { kind: 'list' });

/** A row field of a list of the bag, written bare inside its `{{#each}}`. */
const cvRow = (list: string, key: string, label: string, sample: string): Entry =>
  entry('format', key, label, sample, `${label}; va dentro de {{#each ${PRINT_FORMAT_DATA_PREFIX}${list}}}…{{/each}}`, {
    collection: `${PRINT_FORMAT_DATA_PREFIX}${list}`,
  });

/**
 * QUI-1199 (D140) · The real paths of the nested bags, so the panel
 * lists them and the save checks the whole path (a typo below a known root is
 * marked too). Read from the providers that fill them.
 */
/** `custom_variables.refunds` of the POS ticket and the sales order (`pos-sale-ticket.provider.ts`, `sales-order-invoice.provider.ts`). */
const REFUNDS_BAG: Entry[] = [
  cvList('refunds.lines', 'Productos devueltos', 'Líneas con devolución'),
  cvRow('refunds.lines', 'product_name', 'Producto devuelto', 'Camiseta básica'),
  cvRow('refunds.lines', 'refunded_qty', 'Cantidad devuelta', '1'),
  cvRow('refunds.lines', 'refunded_amount', 'Valor devuelto (número)', '20000'),
  cvRow('refunds.lines', 'refunded_amount_formatted', 'Valor devuelto', '$20.000'),
  cvRow('refunds.lines', 'nc_covered_qty', 'Cantidad en nota crédito', '1'),
  cvRow('refunds.lines', 'nc_covered_amount', 'Valor en nota crédito (número)', '20000'),
  cv('refunds.totals.refunded_amount', 'Total devuelto (número)', '20000'),
  cv('refunds.totals.refunded_amount_formatted', 'Total devuelto', '$20.000'),
  cv('refunds.totals.nc_covered_amount', 'Total en notas crédito (número)', '20000'),
  cv('refunds.totals.nc_covered_amount_formatted', 'Total en notas crédito', '$20.000'),
  cvList('refunds.refunds', 'Reembolsos', 'Reembolsos de la venta'),
  cvRow('refunds.refunds', 'id', 'Número del reembolso', '15'),
  cvRow('refunds.refunds', 'state', 'Estado del reembolso', 'completed'),
  cvRow('refunds.refunds', 'amount', 'Valor reembolsado (número)', '20000'),
  cvRow('refunds.refunds', 'amount_formatted', 'Valor reembolsado', '$20.000'),
  cvRow('refunds.refunds', 'refund_method', 'Medio del reembolso', 'cash'),
  cvRow('refunds.refunds', 'reason', 'Motivo del reembolso', 'Talla equivocada'),
  cvRow('refunds.refunds', 'requested_at', 'Fecha de solicitud (técnica)', '2026-12-08T15:00:00.000Z'),
  cvRow('refunds.refunds', 'processed_at', 'Fecha de proceso (técnica)', '2026-12-08T15:05:00.000Z'),
];

/** `custom_variables.credit` of the POS ticket (`pos-sale-ticket.provider.ts`). */
const CREDIT_BAG: Entry[] = [
  cv('credit.is_installments', 'Venta a cuotas', 'true'),
  cv('credit.total', 'Total de la venta a crédito (número)', '87500'),
  cv('credit.total_formatted', 'Total de la venta a crédito', '$87.500'),
  cv('credit.paid_total', 'Abonado (número)', '30000'),
  cv('credit.paid_total_formatted', 'Abonado', '$30.000'),
  cv('credit.balance', 'Saldo pendiente (número)', '57500'),
  cv('credit.balance_formatted', 'Saldo pendiente', '$57.500'),
  cv('credit.installments_total', 'Número de cuotas', '3'),
  cv('credit.installments_paid', 'Cuotas pagadas', '1'),
  cv('credit.last_payment.amount', 'Último abono (número)', '30000'),
  cv('credit.last_payment.amount_formatted', 'Último abono', '$30.000'),
  cv('credit.last_payment.date', 'Fecha del último abono (técnica)', '2026-12-08T14:25:00.000Z'),
  cv('credit.last_payment.date_formatted', 'Fecha del último abono', '08/12/2026'),
  cvList('credit.payments', 'Abonos', 'Historial de abonos'),
  cvRow('credit.payments', 'date', 'Fecha del abono (técnica)', '2026-12-08T14:25:00.000Z'),
  cvRow('credit.payments', 'date_formatted', 'Fecha del abono', '08/12/2026'),
  cvRow('credit.payments', 'amount', 'Valor del abono (número)', '30000'),
  cvRow('credit.payments', 'amount_formatted', 'Valor del abono', '$30.000'),
  cvRow('credit.payments', 'method', 'Medio del abono', 'Efectivo'),
  cvRow('credit.payments', 'is_initial', 'Es la cuota inicial', 'true'),
  cvList('credit.pending_installments', 'Cuotas pendientes', 'Cuotas por pagar'),
  cvRow('credit.pending_installments', 'number', 'Número de la cuota', '2'),
  cvRow('credit.pending_installments', 'state', 'Estado de la cuota', 'pending'),
  cvRow('credit.pending_installments', 'due_date', 'Vencimiento (técnico)', '2027-01-08T00:00:00.000Z'),
  cvRow('credit.pending_installments', 'due_date_formatted', 'Vencimiento', '08/01/2027'),
  cvRow('credit.pending_installments', 'amount', 'Valor de la cuota (número)', '28750'),
  cvRow('credit.pending_installments', 'amount_formatted', 'Valor de la cuota', '$28.750'),
  cvRow('credit.pending_installments', 'balance', 'Saldo de la cuota (número)', '28750'),
  cvRow('credit.pending_installments', 'balance_formatted', 'Saldo de la cuota', '$28.750'),
];

const money = (prefix: string, key: string, label: string, sample: string, row?: string): Entry[] =>
  row
    ? [cvRow(row, key, `${label} (número)`, sample.replace(/\D/g, '')), cvRow(row, `${key}_formatted`, label, sample)]
    : [cv(`${prefix}${key}`, `${label} (número)`, sample.replace(/\D/g, '')), cv(`${prefix}${key}_formatted`, label, sample)];

/** `custom_variables.contract_presentation` of a contract quotation (`quotation-contract-presentation.ts`). */
const CONTRACT_BAG: Entry[] = [
  cv('contract_presentation.contract_object', 'Objeto del contrato', 'Obra civil bodega norte'),
  cv('contract_presentation.accounting_model', 'Modelo contable', 'sumada'),
  cv('contract_presentation.invoice_profile_name', 'Perfil de facturación', 'Contratos AIU'),
  cv('contract_presentation.invoice_profile_version', 'Versión del perfil', '2'),
  cv('contract_presentation.due_date', 'Vencimiento (técnico)', '2027-01-31'),
  cv('contract_presentation.due_date_formatted', 'Vencimiento', '31/01/2027'),
  cv('contract_presentation.agreed_notes', 'Notas pactadas', 'Pago a 30 días'),
  cv('contract_presentation.terms_and_conditions', 'Términos del contrato', 'Anticipo del 30 %'),
  ...money('contract_presentation.', 'gross_subtotal', 'Subtotal bruto pactado', '$80.000'),
  ...money('contract_presentation.', 'discount_total', 'Descuentos pactados', '$5.000'),
  ...money('contract_presentation.', 'net_subtotal', 'Subtotal neto pactado', '$75.000'),
  ...money('contract_presentation.', 'tax_total', 'Impuestos pactados', '$12.500'),
  ...money('contract_presentation.', 'grand_total', 'Total pactado en el contrato', '$87.500'),
  cvList('contract_presentation.lines', 'Líneas del contrato', 'Líneas pactadas'),
  cvRow('contract_presentation.lines', 'description', 'Descripción de la línea', 'Administración'),
  cvRow('contract_presentation.lines', 'bucket', 'Grupo de la línea', 'aiu'),
  cvRow('contract_presentation.lines', 'aiu_component', 'Componente AIU', 'A'),
  cvRow('contract_presentation.lines', 'quantity', 'Cantidad', '1'),
  ...money('', 'unit_price', 'Precio unitario', '$40.000', 'contract_presentation.lines'),
  ...money('', 'discount_amount', 'Descuento', '$0', 'contract_presentation.lines'),
  ...money('', 'net_base', 'Base neta', '$40.000', 'contract_presentation.lines'),
  ...money('', 'total_amount', 'Total de la línea', '$47.600', 'contract_presentation.lines'),
  cvList('contract_presentation.source_cost_details', 'Costos de origen', 'Detalle de costos del contrato'),
  cvRow('contract_presentation.source_cost_details', 'description', 'Costo', 'Cemento'),
  cvRow('contract_presentation.source_cost_details', 'quantity', 'Cantidad del costo', '10'),
  ...money('', 'unit_price', 'Precio unitario del costo', '$4.000', 'contract_presentation.source_cost_details'),
  ...money('', 'discount_amount', 'Descuento del costo', '$0', 'contract_presentation.source_cost_details'),
  ...money('', 'net_base', 'Base neta del costo', '$40.000', 'contract_presentation.source_cost_details'),
  cvList('contract_presentation.tax_summary', 'Resumen de impuestos del contrato', 'Impuestos pactados por tarifa'),
  cvRow('contract_presentation.tax_summary', 'dian_tax_code', 'Código DIAN del impuesto', '01'),
  cvRow('contract_presentation.tax_summary', 'tax_name', 'Impuesto', 'IVA'),
  cvRow('contract_presentation.tax_summary', 'tax_type', 'Tipo de impuesto', 'IVA'),
  cvRow('contract_presentation.tax_summary', 'tax_rate', 'Tarifa (número)', '19'),
  cvRow('contract_presentation.tax_summary', 'tax_rate_formatted', 'Tarifa', '19 %'),
  ...money('', 'taxable_amount', 'Base gravable', '$40.000', 'contract_presentation.tax_summary'),
  ...money('', 'tax_amount', 'Valor del impuesto', '$7.600', 'contract_presentation.tax_summary'),
];

/** Rows of `custom_variables.stops` of the dispatch route (`dispatch-route.provider.ts`). */
const STOPS_ROWS: Entry[] = [
  cvRow('stops', 'sequence', 'Orden de la parada', '1'),
  cvRow('stops', 'dispatch_number', 'Remisión de la parada', 'REM-2026-00452'),
  cvRow('stops', 'customer', 'Cliente por parada', 'Cliente Demo 1'),
  cvRow('stops', 'phone', 'Teléfono del cliente', '300 123 4567'),
  cvRow('stops', 'address', 'Dirección de entrega', 'Calle 100 # 15-20'),
  cvRow('stops', 'status', 'Estado de la parada', 'pending'),
  cvRow('stops', 'result', 'Resultado de la parada', 'delivered'),
  cvRow('stops', 'collected_amount', 'Recaudado en la parada', '0'),
  cvRow('stops', 'withholding_amount', 'Retenido en la parada', '0'),
  cvRow('stops', 'is_prepaid', 'Parada prepagada', 'false'),
];

const WITHHOLDING_COMMON: Entry[] = [
  cv('role', 'Papel de la retención', 'practiced'),
  cv('concept_name', 'Concepto de la retención', 'Retención en la fuente'),
  cv('withholding_type', 'Tipo de retención', 'retefuente'),
  cv('uvt_value_used', 'Valor de la UVT usado', '47065'),
  cv('year', 'Año gravable', '2026'),
];

/**
 * `custom_variables.*` is the free bag each provider fills with its own data;
 * the catalog of a format lists the roots its provider really sets (the ones
 * its `getAvailableTokens` does not already declare). The validator accepts a
 * `custom_variables.<root>…` path only when its root is in the catalog.
 */
const FORMAT_CUSTOM_VARIABLES: Record<string, Entry[]> = {
  pos_sale_ticket: [...REFUNDS_BAG, ...CREDIT_BAG],
  sales_order_invoice: REFUNDS_BAG,
  quotation: CONTRACT_BAG,
  kitchen_ticket: [
    cv('kds_name', 'Pantalla de cocina', 'Cocina caliente'),
    cv('kds_station_type', 'Código de la estación', 'hot'),
    cv('daily_number', 'Turno del día', '27'),
    cv('business_date', 'Fecha de negocio', '2026-12-08'),
    cv('ready_at', 'Hora en que quedó listo', '2026-12-08T14:40:00.000Z'),
    cv('table_zone', 'Zona de la mesa', 'Terraza'),
    cv('order_number', 'Número de la orden', 'ORD-1002'),
    cv('guests_count', 'Comensales', '4'),
  ],
  transfer_note: [
    cv('origin_location_id', 'Id de la bodega de origen', '12'),
    cv('destination_location_id', 'Id de la bodega de destino', '14'),
    cv('origin_location_code', 'Código de la bodega de origen', 'BOD-01'),
    cv('destination_location_code', 'Código de la bodega de destino', 'BOD-02'),
    cv('completed_date', 'Fecha en que se completó', '2026-12-08T14:40:00.000Z'),
    cv('approval_status', 'Estado de aprobación', 'Aprobado'),
  ],
  dispatch_route: [
    ...STOPS_ROWS,
    cv('vehicle_description', 'Vehículo', 'Camión Furgón'),
    cv('driver_document', 'Documento del conductor', '1020304050'),
    cv('origin_location', 'Bodega de origen', 'Bodega Central'),
    cv('planned_date', 'Fecha planeada (técnica)', '2026-12-08T08:00:00.000Z'),
    cv('total_collected', 'Total recaudado', '0'),
    cv('total_prepaid', 'Total prepagado', '0'),
    cv('total_changes', 'Total de cambios', '0'),
    cv('total_withholdings', 'Total de retenciones', '0'),
    cv('total_credit', 'Total a crédito', '0'),
  ],
  withholding_practiced: [
    ...WITHHOLDING_COMMON,
    cv('related_invoice_number', 'Factura relacionada', 'FV-1002'),
    cv('related_invoice_date', 'Fecha de la factura relacionada (técnica)', '2026-12-01T00:00:00.000Z'),
    cv('counterparty_tax_id', 'NIT del tercero', '900.555.444-1'),
  ],
  withholding_suffered: [
    ...WITHHOLDING_COMMON.map((e) => ({ ...e, sample: e.key.endsWith('.role') ? 'suffered' : e.sample })),
    cv('related_invoice_number', 'Factura relacionada', 'FV-1002'),
    cv('related_invoice_date', 'Fecha de la factura relacionada (técnica)', '2026-12-01T00:00:00.000Z'),
    cv('counterparty_tax_id', 'NIT del tercero', '900.555.444-1'),
  ],
  withholding_employee_certificate: [
    ...WITHHOLDING_COMMON,
    cv('concept_code', 'Código del concepto', 'RETEFTE-LAB'),
    cv('counterparty', 'Tipo de tercero', 'employee'),
  ],
};

const ARRAY_PATH = /^(.+?)\[\]\.(.+)$/;

/** Converts a provider token into a catalog entry (D12: the key is its real path). */
function fromProviderToken(token: PrintTokenDefinition): Entry {
  const rowPath = ARRAY_PATH.exec(token.path);
  if (rowPath) {
    const [, list, field] = rowPath;
    return entry(list === 'items' ? 'products' : 'format', field, token.description, token.example, token.description, {
      collection: list,
    });
  }
  return entry('format', token.path, token.description, token.example, token.description);
}

const identity = (e: Pick<TemplateVariable, 'key' | 'collection'>) =>
  `${e.collection ?? ''}|${e.key}`;

/**
 * Catalog of one print format: the model variables plus the ones its provider
 * declares. A provider variable that is already in the model keeps the model
 * group and takes the provider's label, description and example.
 */
export function buildPrintVariableCatalog(
  formatType: string,
  providerTokens: readonly PrintTokenDefinition[] = [],
): TemplateVariableCatalog {
  const byId = new Map<string, Entry>();
  const blocks = FORMAT_DATA_BLOCKS[formatType] ?? ALL_BLOCKS;
  const filled = FORMAT_FILLED_FIELDS[formatType];
  const base = [
    ...MODEL_ENTRIES.filter((item) => {
      const block = blockOf(item.key);
      return (item.collection || !block || blocks.includes(block)) && isFilledByFormat(filled, item);
    }),
    ...(blocks.includes('supplier') ? SUPPLIER_ENTRIES : []),
    ...(FORMAT_LISTS[formatType] ?? []),
    ...(FORMAT_CUSTOM_VARIABLES[formatType] ?? []),
  ];
  for (const item of base) byId.set(identity(item), { ...item });
  for (const token of providerTokens) {
    const fromProvider = fromProviderToken(token);
    if (!isFilledByFormat(filled, fromProvider)) continue;
    const current = byId.get(identity(fromProvider));
    byId.set(
      identity(fromProvider),
      current
        ? { ...current, label: fromProvider.label, description: fromProvider.description, sample: fromProvider.sample }
        : fromProvider,
    );
  }

  const groups: TemplateVariableGroup[] = [];
  for (const key of PRINT_GROUP_ORDER) {
    const variables = [...byId.values()]
      .filter((item) => item.group === key)
      .map(
        (item): TemplateVariable => ({
          ...item,
          kind: item.kind ?? 'value',
          description: item.description ?? item.label,
        }),
      );
    if (variables.length) {
      groups.push({ key, label: PRINT_VARIABLE_GROUP_LABEL[key] ?? key, variables });
    }
  }
  return { channel: 'print', format_type: formatType, groups };
}

function setPath(target: Record<string, unknown>, path: string, value: unknown) {
  const parts = path.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (!next || typeof next !== 'object' || Array.isArray(next)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]] = value;
}

/**
 * Example data built from the catalog itself: every value variable gets its
 * example and every list rows made of its fields' examples (two, or as many
 * as the example of its `<list>.length` variable says, so both agree). Used
 * by the catalog spec to render each variable.
 */
export function buildPrintSampleData(catalog: TemplateVariableCatalog): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  const variables = catalog.groups.flatMap((group) => group.variables);
  const lists = new Set(variables.filter((variable) => variable.kind === 'list').map((list) => list.key));
  const lengthOf = (list: string) => {
    const declared = Number(variables.find((variable) => variable.key === `${list}.length`)?.sample);
    return Number.isInteger(declared) && declared > 0 ? declared : 2;
  };
  for (const variable of variables) {
    if (variable.collection || variable.kind === 'list') continue;
    // `<list>.length` is read from the list itself.
    if (variable.key.endsWith('.length') && lists.has(variable.key.slice(0, -'.length'.length))) continue;
    setPath(data, variable.key, variable.sample);
  }
  for (const list of lists) {
    const fields = variables.filter((variable) => variable.collection === list);
    const row = (index: number) =>
      Object.fromEntries(fields.map((field) => [field.key, field.key === 'index' ? String(index) : field.sample]));
    setPath(data, list, Array.from({ length: lengthOf(list) }, (_, i) => row(i + 1)));
  }
  return data;
}

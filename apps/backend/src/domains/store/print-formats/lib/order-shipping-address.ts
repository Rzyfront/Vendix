/**
 * QUI-1526 — datos de envío de una orden para los impresos.
 *
 * Una sola regla para el tiquete de despacho, el tiquete POS y las facturas:
 * así los tres papeles del mismo pedido nunca muestran direcciones distintas.
 */

export interface OrderAddressParts {
  line1?: string;
  line2?: string;
  city?: string;
  combined?: string;
  phone?: string;
}

/** Campos `document.shipping_*`: solo existen las claves que traen dato. */
export interface OrderShippingFields {
  /** Alias del pedido (a nombre de quién se entrega). */
  shipping_name?: string;
  shipping_address?: string;
  shipping_address_line1?: string;
  shipping_address_line2?: string;
  shipping_city?: string;
  shipping_phone?: string;
}

/** Formatos que publican `document.shipping_*`: los demás no ofrecen esos campos. */
export const ORDER_SHIPPING_PRINT_FORMATS: ReadonlySet<string> = new Set([
  'pos_sale_ticket',
  'pos_electronic_invoice',
  'fiscal_electronic_invoice',
  'sales_order_invoice',
]);

/** Ids de esos campos en el editor por secciones (`section-field-catalog.ts`). */
export const isOrderShippingField = (id: string): boolean => id.startsWith('f_shipping_');

/** Columnas de la orden que lee `orderShippingFields`. */
export const ORDER_SHIPPING_SELECT = {
  delivery_type: true,
  customer_alias: true,
  shipping_address_snapshot: true,
  billing_address_snapshot: true,
  addresses_orders_shipping_address_idToaddresses: {
    select: {
      address_line1: true,
      address_line2: true,
      city: true,
      state_province: true,
      phone_number: true,
    },
  },
  users: { select: { phone: true } },
};

/** Documentos de venta que muestran el envío; las notas y soportes, no. */
const INVOICE_TYPES_WITH_SHIPPING: readonly string[] = [
  'sales_invoice',
  'pos_equivalent_document',
];

/**
 * Relleno que guarda la caja como dirección al elegir «Recoger en tienda»
 * (`buildShippingAddress` en `pos-shipping-step.component.ts`): no es un envío.
 */
const PICKUP_PLACEHOLDER = 'Recogida en tienda';

const clean = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

/** Acepta la fila de `addresses`, un snapshot JSON, o texto plano. */
export function addressParts(src: any): OrderAddressParts {
  if (!src) return {};
  let a: any = src;
  if (typeof src === 'string') {
    const trimmed = src.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      a = parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      a = null;
    }
    if (!a) return { line1: trimmed, combined: trimmed };
  }
  if (typeof a !== 'object') return {};
  const line1 = clean(a.address_line1);
  if (!line1) return {};
  const line2 = clean(a.address_line2);
  const city = clean(a.city);
  return {
    line1,
    line2,
    city,
    combined: [line1, line2, city, clean(a.state_province)]
      .filter(Boolean)
      .join(', '),
    phone: clean(a.phone_number) ?? clean(a.phone),
  };
}

const firstWithLine1 = (candidates: any[]): OrderAddressParts => {
  for (const candidate of candidates) {
    const parts = addressParts(candidate);
    if (parts.line1) return parts;
  }
  return {};
};

/**
 * Prioridad: relación vigente `shipping_address_id` (refleja ediciones desde
 * el detalle de la orden) > snapshot de envío > snapshot de facturación.
 * Un candidato solo cuenta si produce `line1` no vacío.
 */
export function resolveOrderShippingAddress(order: any): OrderAddressParts {
  return firstWithLine1([
    order.addresses_orders_shipping_address_idToaddresses,
    order.shipping_address_snapshot,
    order.billing_address_snapshot,
  ]);
}

/**
 * Datos de envío que imprimen el tiquete POS y las facturas. `{}` cuando la
 * venta no tiene envío: consumo en mesa, recogida en tienda, o venta directa
 * de mostrador, donde la dirección de facturación no es una de entrega.
 */
export function orderShippingFields(order: any): OrderShippingFields {
  if (!order || order.delivery_type === 'dine_in') return {};
  const parts =
    order.delivery_type === 'direct_delivery'
      ? resolveOrderShippingAddress({ ...order, billing_address_snapshot: null })
      : resolveOrderShippingAddress(order);
  if (!parts.line1 || parts.line1 === PICKUP_PLACEHOLDER) return {};
  const name = clean(order.customer_alias);
  const phone = parts.phone ?? clean(order.users?.phone);
  return {
    ...(name ? { shipping_name: name } : {}),
    shipping_address: parts.combined,
    shipping_address_line1: parts.line1,
    ...(parts.line2 ? { shipping_address_line2: parts.line2 } : {}),
    ...(parts.city ? { shipping_city: parts.city } : {}),
    ...(phone ? { shipping_phone: phone } : {}),
  };
}

/** Facturas de venta: las notas y los documentos soporte no lo son. */
export const isSaleInvoiceType = (invoice_type: unknown): boolean =>
  INVOICE_TYPES_WITH_SHIPPING.includes(String(invoice_type));

/** Lo mismo desde una factura con `order` cargada (`ORDER_SHIPPING_SELECT`). */
export function invoiceShippingFields(invoice: any): OrderShippingFields {
  return isSaleInvoiceType(invoice?.invoice_type)
    ? orderShippingFields(invoice.order)
    : {};
}

/**
 * Datos de envío que la plantilla ya imprime en una sección (como campo o en su
 * contenido propio): el bloque automático no los repite. La dirección completa
 * incluye línea 1, complemento y ciudad.
 */
export function shippingKeysInSections(
  rendered: ReadonlyArray<{ section?: { custom_content?: string }; html: string }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const { section, html } of rendered) {
    for (const [, key] of html.matchAll(/data-token="document\.(shipping_\w+)"/g)) keys.add(key);
    for (const [, key] of (section?.custom_content ?? '').matchAll(/\bdocument\.(shipping_\w+)/g)) keys.add(key);
  }
  if (keys.has('shipping_address')) {
    for (const key of ['shipping_address_line1', 'shipping_address_line2', 'shipping_city']) keys.add(key);
  }
  return keys;
}

/**
 * `true` si el bloque del cliente ya dice la dirección de envío (cliente
 * registrado que recibe en su dirección): repetirla solo gasta papel. Con
 * alias nunca se omite, porque el cliente del documento no es quien recibe.
 * Se compara la dirección entera: «Calle 1» no se da por impresa por estar
 * dentro de «Calle 10 # 5-20» o de «Calle 1 # 5-20».
 */
export function shippingAddressAlreadyPrinted(
  shipping: OrderShippingFields,
  printed: string,
): boolean {
  if (shipping.shipping_name) return false;
  const address = [
    shipping.shipping_address_line1,
    shipping.shipping_address_line2,
    shipping.shipping_city,
  ]
    .filter(Boolean)
    .join(', ');
  if (!address) return false;
  const literal = address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?! *[#-]? *[\\p{L}\\p{N}])`, 'u').test(printed);
}

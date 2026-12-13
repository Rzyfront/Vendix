/**
 * QUI-1131 · Business variables for store email templates.
 *
 * A template references a variable as `{{group.field}}` and may carry its own
 * fallback: `{{customer.first_name|Hola}}`. When rendering, the value comes
 * from the data map; a missing or empty value falls back to the inline
 * default, then to the catalog default. The technical name of a variable
 * never reaches the recipient: an unknown variable renders as an empty string.
 *
 * Every text variable has a readable catalog default. Only links, images,
 * the last name (it follows the first name) and the values always known at
 * send time (`extra.*`) default to empty: a made-up URL would be worse.
 */

import { removeEmptyLinks, sanitizeEmailHtml } from './email-html-sanitizer';

export interface EmailTemplateVariable {
  /** Dotted key used in the template, e.g. `customer.first_name`. */
  key: string;
  label: string;
  /** Shown when the recipient has no value for the variable. */
  fallback: string;
  /** Value used by the preview. */
  sample: string;
}

export interface EmailTemplateVariableGroup {
  key: string;
  label: string;
  variables: EmailTemplateVariable[];
}

export const EMAIL_TEMPLATE_VARIABLE_GROUPS: readonly EmailTemplateVariableGroup[] =
  [
    {
      key: 'customer',
      label: 'Cliente',
      variables: [
        { key: 'customer.first_name', label: 'Nombre', fallback: 'cliente', sample: 'María' },
        { key: 'customer.last_name', label: 'Apellido', fallback: '', sample: 'García' },
        { key: 'customer.full_name', label: 'Nombre completo', fallback: 'cliente', sample: 'María García' },
        { key: 'customer.email', label: 'Correo', fallback: 'tu correo', sample: 'maria@correo.com' },
        { key: 'customer.phone', label: 'Teléfono', fallback: 'tu teléfono', sample: '300 123 4567' },
        { key: 'customer.document_number', label: 'Documento', fallback: 'tu documento', sample: '1.020.304.050' },
        { key: 'customer.segment', label: 'Segmento', fallback: 'nuestros clientes', sample: 'Clientes frecuentes' },
        { key: 'customer.balance', label: 'Saldo a favor', fallback: 'tu saldo', sample: '$ 25.000' },
      ],
    },
    {
      key: 'order',
      label: 'Orden',
      variables: [
        { key: 'order.number', label: 'Número', fallback: 'tu pedido', sample: 'ORD-001245' },
        { key: 'order.total', label: 'Total', fallback: 'el total de tu compra', sample: '$ 185.900' },
        { key: 'order.status', label: 'Estado', fallback: 'en proceso', sample: 'Entregada' },
        { key: 'order.date', label: 'Fecha', fallback: 'la fecha de tu compra', sample: '6 de diciembre de 2026' },
        { key: 'order.items_count', label: 'Cantidad de ítems', fallback: 'varios', sample: '3' },
        { key: 'order.items_summary', label: 'Resumen de ítems', fallback: 'tus productos', sample: '2 × Camiseta básica, 1 × Gorra' },
        { key: 'order.url', label: 'Enlace a la orden', fallback: '', sample: 'https://mitienda.vendix.com/orden/ORD-001245' },
        { key: 'order.payment_method', label: 'Método de pago', fallback: '', sample: 'Tarjeta de crédito' },
        { key: 'order.balance_due', label: 'Saldo pendiente', fallback: '', sample: '$ 35.900' },
        { key: 'order.shipping_address', label: 'Dirección de envío', fallback: '', sample: 'Carrera 7 # 12-40, Riohacha' },
        { key: 'order.shipping_method', label: 'Método de envío', fallback: '', sample: 'Envío nacional' },
        { key: 'order.carrier', label: 'Transportadora', fallback: '', sample: 'Servientrega' },
        { key: 'order.scheduled_date', label: 'Fecha de entrega programada', fallback: '', sample: '24 de diciembre de 2026' },
        { key: 'order.scheduled_slot', label: 'Franja de entrega', fallback: '', sample: '10:00 – 12:00' },
      ],
    },
    {
      key: 'booking',
      label: 'Reserva',
      variables: [
        { key: 'booking.service', label: 'Servicio', fallback: 'tu servicio', sample: 'Limpieza facial premium' },
        { key: 'booking.date', label: 'Fecha', fallback: 'la fecha acordada', sample: '15 de diciembre de 2026' },
        { key: 'booking.time', label: 'Hora', fallback: 'la hora acordada', sample: '10:00 a. m.' },
        { key: 'booking.provider', label: 'Profesional', fallback: 'nuestro equipo', sample: 'Ana López' },
        { key: 'booking.number', label: 'Número', fallback: 'tu reserva', sample: 'BK-001234' },
        { key: 'booking.duration', label: 'Duración', fallback: '', sample: '90 minutos' },
        { key: 'booking.location', label: 'Lugar del servicio', fallback: '', sample: 'Calle 10 # 5-20, Riohacha' },
        { key: 'booking.status', label: 'Estado', fallback: '', sample: 'Confirmada' },
        { key: 'booking.price', label: 'Precio', fallback: '', sample: '$ 120.000' },
        { key: 'booking.deposit_paid', label: 'Anticipo pagado', fallback: '', sample: '$ 40.000' },
        { key: 'booking.balance_due', label: 'Saldo pendiente', fallback: '', sample: '$ 80.000' },
        { key: 'booking.notes', label: 'Notas del cliente', fallback: '', sample: 'Prefiero productos sin fragancia' },
        { key: 'booking.manage_url', label: 'Enlace para reprogramar o cancelar', fallback: '', sample: 'https://tiendademo.vendix.com/account/reservations' },
      ],
    },
    {
      key: 'stay',
      label: 'Estadía (hotel)',
      variables: [
        { key: 'stay.number', label: 'Número de reserva', fallback: '', sample: 'H-000123' },
        { key: 'stay.room_type', label: 'Tipo de habitación', fallback: '', sample: 'Habitación doble' },
        { key: 'stay.room', label: 'Habitación', fallback: '', sample: '201' },
        { key: 'stay.arrival_date', label: 'Fecha de entrada', fallback: '', sample: '20 de diciembre de 2026' },
        { key: 'stay.departure_date', label: 'Fecha de salida', fallback: '', sample: '23 de diciembre de 2026' },
        { key: 'stay.nights', label: 'Noches', fallback: '', sample: '3' },
        { key: 'stay.guests', label: 'Huéspedes', fallback: '', sample: '2' },
        { key: 'stay.precheckin_url', label: 'Enlace de check-in en línea', fallback: '', sample: 'https://tiendademo.vendix.com/pre-registro/abc123' },
        { key: 'stay.review_url', label: 'Enlace para calificar la estadía', fallback: '', sample: 'https://tiendademo.vendix.com/calificar-estadia/abc123' },
      ],
    },
    {
      key: 'product',
      label: 'Producto',
      variables: [
        { key: 'product.name', label: 'Nombre', fallback: 'nuestros productos', sample: 'Camiseta básica' },
        { key: 'product.price', label: 'Precio', fallback: 'precio especial', sample: '$ 59.900' },
        // No fallback: before this key was in the catalog an existing template
        // rendered `{{product.quantity}}` as '' without an order, and it must
        // keep doing so (an invented «1» would tell a customer a quantity).
        { key: 'product.quantity', label: 'Cantidad comprada', fallback: '', sample: '2' },
        { key: 'product.image_url', label: 'Imagen (URL)', fallback: '', sample: 'https://placehold.co/600x400/png?text=Producto' },
        { key: 'product.url', label: 'Enlace', fallback: '', sample: 'https://mitienda.vendix.com/producto/camiseta-basica' },
        { key: 'product.duration', label: 'Duración (servicio)', fallback: '', sample: '90 minutos' },
        { key: 'product.short_description', label: 'Descripción corta', fallback: '', sample: 'Limpieza profunda con extracción e hidratación.' },
      ],
    },
    {
      key: 'promotion',
      label: 'Promoción',
      variables: [
        { key: 'promotion.name', label: 'Nombre', fallback: 'nuestra promoción', sample: 'Temporada navideña' },
        { key: 'promotion.discount', label: 'Descuento', fallback: 'un descuento especial', sample: '20 %' },
        { key: 'promotion.code', label: 'Código', fallback: 'disponible en la tienda', sample: 'NAVIDAD20' },
        { key: 'promotion.valid_until', label: 'Vigencia', fallback: 'agotar existencias', sample: '31 de diciembre de 2026' },
        { key: 'promotion.url', label: 'Enlace del cupón', fallback: '', sample: 'https://tiendademo.vendix.com/?cupon=NAVIDAD20' },
      ],
    },
    {
      key: 'store',
      label: 'Tienda',
      variables: [
        { key: 'store.name', label: 'Nombre', fallback: 'nuestra tienda', sample: 'Tienda Demo' },
        { key: 'store.logo_url', label: 'Logo (URL)', fallback: '', sample: 'https://placehold.co/240x80/png?text=Logo' },
        { key: 'store.address', label: 'Dirección', fallback: 'nuestra tienda', sample: 'Calle 10 # 5-20, Riohacha' },
        { key: 'store.phone', label: 'Teléfono', fallback: 'nuestros canales de atención', sample: '605 727 0000' },
        { key: 'store.email', label: 'Correo', fallback: 'nuestros canales de atención', sample: 'hola@tiendademo.com' },
        { key: 'store.url', label: 'Tienda en línea', fallback: '', sample: 'https://tiendademo.vendix.com' },
        { key: 'store.website', label: 'Sitio web', fallback: '', sample: 'https://tiendademo.com' },
        { key: 'store.instagram', label: 'Instagram', fallback: '', sample: 'https://instagram.com/tiendademo' },
        { key: 'store.facebook', label: 'Facebook', fallback: '', sample: 'https://facebook.com/tiendademo' },
        { key: 'store.whatsapp', label: 'WhatsApp', fallback: '', sample: 'https://wa.me/573001234567' },
      ],
    },
    {
      key: 'extra',
      label: 'Otros',
      variables: [
        { key: 'extra.current_date', label: 'Fecha de envío', fallback: '', sample: '6 de diciembre de 2026' },
        { key: 'extra.current_year', label: 'Año en curso', fallback: '', sample: '2026' },
      ],
    },
  ];

const VARIABLE_INDEX: ReadonlyMap<string, EmailTemplateVariable> = new Map(
  EMAIL_TEMPLATE_VARIABLE_GROUPS.flatMap((group) =>
    group.variables.map((variable) => [variable.key, variable] as const),
  ),
);

/**
 * `{{ key }}` or `{{ key | fallback }}`. Keys are lowercase snake_case
 * segments joined by dots; flat legacy keys (`{{customer_name}}`) also match.
 */
export const VARIABLE_PATTERN =
  /\{\{\s*([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*)\s*(?:\|([^{}]*))?\}\}/gi;

export type EmailTemplateData = Record<string, unknown>;

function lookup(data: EmailTemplateData, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
  let current: unknown = data;
  for (const segment of key.split('.')) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function toText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return '';
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Replaces every variable of `text`. With `escape` the values are HTML
 * escaped (use it for `body_html`; subjects and plain text stay raw).
 */
export function renderEmailTemplateText(
  text: string,
  data: EmailTemplateData,
  options: { escape?: boolean } = {},
): string {
  if (!text) return text ?? '';
  return text.replace(
    VARIABLE_PATTERN,
    (_match, rawKey: string, inlineFallback?: string) => {
      const key = rawKey.toLowerCase();
      let value = toText(lookup(data, key)).trim();
      if (!value && inlineFallback !== undefined) value = inlineFallback.trim();
      if (!value) value = VARIABLE_INDEX.get(key)?.fallback ?? '';
      return options.escape ? escapeHtml(value) : value;
    },
  );
}

export interface RenderableEmailTemplate {
  subject: string;
  body_html: string;
  body_text?: string | null;
}

export function renderEmailTemplate(
  template: RenderableEmailTemplate,
  data: EmailTemplateData,
): { subject: string; body_html: string; body_text?: string } {
  return {
    subject: renderEmailTemplateText(template.subject, data),
    // Sanitized again after rendering: a variable value (real customer data or
    // an inline fallback) must never turn an URL into `javascript:`/`data:`.
    // A button whose link came out empty is removed (never a dead button).
    body_html: removeEmptyLinks(
      sanitizeEmailHtml(
        renderEmailTemplateText(template.body_html, data, { escape: true }),
      ),
    ),
    body_text: template.body_text
      ? renderEmailTemplateText(template.body_text, data)
      : undefined,
  };
}

/** Sample data (nested by group) used by the editor preview. */
export function buildSampleEmailTemplateData(): EmailTemplateData {
  const data: Record<string, Record<string, string>> = {};
  for (const group of EMAIL_TEMPLATE_VARIABLE_GROUPS) {
    data[group.key] = {};
    for (const variable of group.variables) {
      const field = variable.key.slice(group.key.length + 1);
      data[group.key][field] = variable.sample;
    }
  }
  return data;
}

/** Variable keys used by `text` (deduplicated, in order of appearance). */
export function extractEmailTemplateVariables(text: string): string[] {
  const keys = new Set<string>();
  for (const match of (text ?? '').matchAll(VARIABLE_PATTERN)) {
    keys.add(match[1].toLowerCase());
  }
  return [...keys];
}

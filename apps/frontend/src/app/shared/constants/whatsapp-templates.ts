/**
 * WHATSAPP TEMPLATES — the design shape of a WhatsApp message template, Meta's
 * limits, and the conversion to/from the Graph API `components` array
 * (odd/tasks/whatsapp-templates.md, QUI-1132, S2-S3).
 *
 * Canonical source. Same pattern as `ai-attachments.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/domains/store/customers/crm/templates/whatsapp-templates.ts
 *   - apps/frontend/src/app/shared/constants/whatsapp-templates.ts
 *
 * `apps/backend/src/domains/store/customers/crm/templates/whatsapp-templates.spec.ts`
 * fails if any copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Pure data + pure functions: no imports, no runtime dependencies.
 */

export type WaTemplateCategory = 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';

/**
 * Local lifecycle. `DRAFT` only exists in Vendix; the rest mirror Meta
 * (`PENDING` = submitted and under review).
 */
export type WaTemplateStatus =
  | 'DRAFT'
  | 'PENDING'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAUSED'
  | 'DISABLED';

export const WA_TEMPLATE_STATUS_LABEL: Record<WaTemplateStatus, string> = {
  DRAFT: 'Borrador',
  PENDING: 'En revisión',
  APPROVED: 'Aprobada',
  REJECTED: 'Rechazada',
  PAUSED: 'Pausada',
  DISABLED: 'Deshabilitada',
};

export const WA_TEMPLATE_CATEGORY_LABEL: Record<WaTemplateCategory, string> = {
  MARKETING: 'Marketing',
  UTILITY: 'Utilidad',
  AUTHENTICATION: 'Autenticación',
};

/** Categories the editor can design (authentication uses Meta's one-time-code preset). */
export const WA_TEMPLATE_EDITABLE_CATEGORIES: WaTemplateCategory[] = [
  'MARKETING',
  'UTILITY',
  'AUTHENTICATION',
];

/** Statuses whose content can still be edited (Meta allows editing rejected/paused ones). */
export const WA_TEMPLATE_EDITABLE_STATUSES: WaTemplateStatus[] = [
  'DRAFT',
  'REJECTED',
  'PAUSED',
];

/** Maps any Meta status string to the local lifecycle. */
export function normalizeWaTemplateStatus(value: unknown): WaTemplateStatus {
  const status = String(value ?? '').toUpperCase();
  switch (status) {
    case 'DRAFT':
    case 'APPROVED':
    case 'REJECTED':
    case 'PAUSED':
    case 'DISABLED':
      return status;
    // REINSTATED: Meta approved it again. FLAGGED: low quality, still sendable.
    case 'REINSTATED':
    case 'FLAGGED':
      return 'APPROVED';
    case 'PENDING_DELETION':
    case 'DELETED':
    case 'ARCHIVED':
    case 'LIMIT_EXCEEDED':
      return 'DISABLED';
    default:
      // PENDING, IN_APPEAL... are still under Meta review.
      return 'PENDING';
  }
}

/**
 * Where a message is sent from decides which business data exists:
 * a campaign knows the customer, the store and its coupon; an order event
 * also the order and its booking; "product acquired" also the product; a
 * Flujos node whatever its trigger passes, a hotel stay (`stay.*`) included.
 */
export type WaTemplateTokenGroup =
  | 'customer'
  | 'order'
  | 'booking'
  | 'stay'
  | 'product'
  | 'promotion'
  | 'store'
  | 'extra';

export interface WaTemplateToken {
  /** Dotted key, same catalog as email templates: `customer.first_name`. */
  token: string;
  label: string;
  group: WaTemplateTokenGroup;
  /** Value used by the preview and as Meta's example. */
  sample: string;
  /** Sent when the recipient has no value (Meta rejects empty parameters). */
  fallback: string;
}

export const WA_TEMPLATE_TOKEN_GROUP_LABEL: Record<WaTemplateTokenGroup, string> = {
  customer: 'Cliente',
  order: 'Orden',
  booking: 'Reserva',
  stay: 'Estadía (hotel)',
  product: 'Producto',
  promotion: 'Promoción',
  store: 'Tienda',
  extra: 'Otros',
};

/**
 * Closed catalog of business data a variable can be bound to. Same keys as the
 * shared `TemplateTokenResolver` and the email variables (QUI-1131); the
 * fallbacks are never empty because Meta rejects empty parameters.
 */
export const WA_TEMPLATE_TOKENS: readonly WaTemplateToken[] = [
  { token: 'customer.first_name', label: 'Nombre', group: 'customer', sample: 'María', fallback: 'cliente' },
  { token: 'customer.last_name', label: 'Apellido', group: 'customer', sample: 'García', fallback: '-' },
  { token: 'customer.full_name', label: 'Nombre completo', group: 'customer', sample: 'María García', fallback: 'cliente' },
  { token: 'customer.email', label: 'Correo', group: 'customer', sample: 'maria@correo.com', fallback: 'tu correo' },
  { token: 'customer.phone', label: 'Teléfono', group: 'customer', sample: '300 123 4567', fallback: 'tu teléfono' },
  { token: 'customer.document_number', label: 'Documento', group: 'customer', sample: '1020304050', fallback: 'tu documento' },
  { token: 'customer.segment', label: 'Segmento', group: 'customer', sample: 'Clientes frecuentes', fallback: 'nuestros clientes' },
  { token: 'customer.balance', label: 'Saldo a favor', group: 'customer', sample: '$ 25.000', fallback: 'tu saldo' },
  { token: 'order.number', label: 'Número', group: 'order', sample: 'ORD-001245', fallback: 'tu pedido' },
  { token: 'order.total', label: 'Total', group: 'order', sample: '$ 185.900', fallback: 'el total de tu compra' },
  { token: 'order.status', label: 'Estado', group: 'order', sample: 'Entregada', fallback: 'en proceso' },
  { token: 'order.date', label: 'Fecha', group: 'order', sample: '6 de diciembre de 2026', fallback: 'la fecha de tu compra' },
  { token: 'order.items_count', label: 'Cantidad de ítems', group: 'order', sample: '3', fallback: 'varios' },
  { token: 'order.items_summary', label: 'Resumen de ítems', group: 'order', sample: '2 × Camiseta, 1 × Gorra', fallback: 'tus productos' },
  { token: 'order.url', label: 'Enlace a la orden', group: 'order', sample: 'https://tiendademo.vendix.com/orden/ORD-001245', fallback: 'tu cuenta en nuestra tienda' },
  { token: 'order.payment_method', label: 'Método de pago', group: 'order', sample: 'Tarjeta de crédito', fallback: 'el método elegido' },
  { token: 'order.balance_due', label: 'Saldo pendiente', group: 'order', sample: '$ 35.900', fallback: '$ 0' },
  { token: 'order.shipping_address', label: 'Dirección de envío', group: 'order', sample: 'Carrera 7 # 12-40, Riohacha', fallback: 'la dirección acordada' },
  { token: 'order.shipping_method', label: 'Método de envío', group: 'order', sample: 'Envío nacional', fallback: 'el envío elegido' },
  { token: 'order.carrier', label: 'Transportadora', group: 'order', sample: 'Servientrega', fallback: 'nuestra transportadora' },
  { token: 'order.scheduled_date', label: 'Fecha de entrega programada', group: 'order', sample: '24 de diciembre de 2026', fallback: 'la fecha acordada' },
  { token: 'order.scheduled_slot', label: 'Franja de entrega', group: 'order', sample: '10:00 – 12:00', fallback: 'la franja acordada' },
  { token: 'booking.service', label: 'Servicio', group: 'booking', sample: 'Limpieza facial', fallback: 'tu servicio' },
  { token: 'booking.date', label: 'Fecha', group: 'booking', sample: '15 de diciembre de 2026', fallback: 'la fecha acordada' },
  { token: 'booking.time', label: 'Hora', group: 'booking', sample: '10:00 a. m.', fallback: 'la hora acordada' },
  { token: 'booking.provider', label: 'Profesional', group: 'booking', sample: 'Ana López', fallback: 'nuestro equipo' },
  { token: 'booking.number', label: 'Número', group: 'booking', sample: 'BK-001234', fallback: 'tu reserva' },
  { token: 'booking.duration', label: 'Duración', group: 'booking', sample: '90 minutos', fallback: 'la duración acordada' },
  { token: 'booking.location', label: 'Lugar del servicio', group: 'booking', sample: 'Calle 10 # 5-20, Riohacha', fallback: 'el lugar acordado' },
  { token: 'booking.status', label: 'Estado', group: 'booking', sample: 'Confirmada', fallback: 'en proceso' },
  { token: 'booking.price', label: 'Precio', group: 'booking', sample: '$ 120.000', fallback: 'el valor acordado' },
  { token: 'booking.deposit_paid', label: 'Anticipo pagado', group: 'booking', sample: '$ 40.000', fallback: '$ 0' },
  { token: 'booking.balance_due', label: 'Saldo pendiente', group: 'booking', sample: '$ 80.000', fallback: '$ 0' },
  { token: 'booking.notes', label: 'Notas del cliente', group: 'booking', sample: 'Prefiero productos sin fragancia', fallback: 'sin notas' },
  { token: 'booking.manage_url', label: 'Enlace para reprogramar o cancelar', group: 'booking', sample: 'https://tiendademo.vendix.com/account/reservations', fallback: 'tu cuenta en nuestra tienda' },
  { token: 'stay.number', label: 'Número de reserva', group: 'stay', sample: 'H-000123', fallback: 'tu reserva' },
  { token: 'stay.room_type', label: 'Tipo de habitación', group: 'stay', sample: 'Habitación doble', fallback: 'tu habitación' },
  { token: 'stay.room', label: 'Habitación', group: 'stay', sample: '201', fallback: 'por asignar' },
  { token: 'stay.arrival_date', label: 'Fecha de entrada', group: 'stay', sample: '20 de diciembre de 2026', fallback: 'la fecha de entrada' },
  { token: 'stay.departure_date', label: 'Fecha de salida', group: 'stay', sample: '23 de diciembre de 2026', fallback: 'la fecha de salida' },
  { token: 'stay.nights', label: 'Noches', group: 'stay', sample: '3', fallback: 'las noches reservadas' },
  { token: 'stay.guests', label: 'Huéspedes', group: 'stay', sample: '2', fallback: 'los huéspedes' },
  { token: 'stay.precheckin_url', label: 'Enlace de check-in en línea', group: 'stay', sample: 'https://tiendademo.vendix.com/pre-registro/abc123', fallback: 'en recepción' },
  { token: 'stay.review_url', label: 'Enlace para calificar la estadía', group: 'stay', sample: 'https://tiendademo.vendix.com/calificar-estadia/abc123', fallback: 'nuestros canales' },
  { token: 'product.name', label: 'Nombre', group: 'product', sample: 'Camiseta básica', fallback: 'tu producto' },
  { token: 'product.price', label: 'Precio', group: 'product', sample: '$ 59.900', fallback: 'precio especial' },
  { token: 'product.quantity', label: 'Cantidad comprada', group: 'product', sample: '2', fallback: '1' },
  { token: 'product.image_url', label: 'Imagen (URL)', group: 'product', sample: 'https://tiendademo.vendix.com/img/camiseta.png', fallback: 'nuestra tienda en línea' },
  { token: 'product.url', label: 'Enlace', group: 'product', sample: 'https://tiendademo.vendix.com/producto/camiseta-basica', fallback: 'nuestra tienda en línea' },
  { token: 'product.duration', label: 'Duración (servicio)', group: 'product', sample: '90 minutos', fallback: 'la duración del servicio' },
  { token: 'product.short_description', label: 'Descripción corta', group: 'product', sample: 'Limpieza profunda con extracción e hidratación.', fallback: 'tu producto' },
  { token: 'promotion.name', label: 'Nombre', group: 'promotion', sample: 'Temporada navideña', fallback: 'nuestra promoción' },
  { token: 'promotion.discount', label: 'Descuento', group: 'promotion', sample: '20 %', fallback: 'un descuento especial' },
  { token: 'promotion.code', label: 'Código', group: 'promotion', sample: 'NAVIDAD20', fallback: 'TIENDA' },
  { token: 'promotion.valid_until', label: 'Vigencia', group: 'promotion', sample: '31 de diciembre de 2026', fallback: 'agotar existencias' },
  { token: 'promotion.url', label: 'Enlace del cupón', group: 'promotion', sample: 'https://tiendademo.vendix.com/?cupon=NAVIDAD20', fallback: 'nuestra tienda en línea' },
  { token: 'store.name', label: 'Nombre', group: 'store', sample: 'Tienda Demo', fallback: 'nuestra tienda' },
  { token: 'store.phone', label: 'Teléfono', group: 'store', sample: '605 727 0000', fallback: 'nuestros canales' },
  { token: 'store.email', label: 'Correo', group: 'store', sample: 'hola@tiendademo.com', fallback: 'nuestros canales' },
  { token: 'store.address', label: 'Dirección', group: 'store', sample: 'Calle 10 # 5-20', fallback: 'nuestra tienda' },
  { token: 'store.url', label: 'Tienda en línea', group: 'store', sample: 'https://tiendademo.vendix.com', fallback: 'nuestra tienda en línea' },
  { token: 'store.website', label: 'Sitio web', group: 'store', sample: 'tiendademo.vendix.com', fallback: 'nuestra tienda en línea' },
  { token: 'store.logo_url', label: 'Logo (URL)', group: 'store', sample: 'https://tiendademo.vendix.com/logo.png', fallback: 'nuestra tienda' },
  { token: 'store.instagram', label: 'Instagram', group: 'store', sample: 'https://instagram.com/tiendademo', fallback: 'nuestras redes' },
  { token: 'store.facebook', label: 'Facebook', group: 'store', sample: 'https://facebook.com/tiendademo', fallback: 'nuestras redes' },
  { token: 'store.whatsapp', label: 'WhatsApp', group: 'store', sample: 'https://wa.me/573001234567', fallback: 'este chat' },
  { token: 'extra.current_date', label: 'Fecha de envío', group: 'extra', sample: '6 de diciembre de 2026', fallback: 'hoy' },
  { token: 'extra.current_year', label: 'Año en curso', group: 'extra', sample: '2026', fallback: '2026' },
];

const WA_TOKEN_INDEX = new Map(WA_TEMPLATE_TOKENS.map((t) => [t.token, t] as const));

/** Bindings saved before the shared catalog (`{first_name}`) keep working. */
const WA_LEGACY_TOKENS: Record<string, string> = {
  '{first_name}': 'customer.first_name',
  '{last_name}': 'customer.last_name',
  '{store_name}': 'store.name',
};

/** Canonical token of a binding (`''` = fixed text; unknown values stay as they are). */
export function normalizeWaBindingToken(value: unknown): string {
  const raw = String(value ?? '').trim();
  return WA_LEGACY_TOKENS[raw] ?? raw;
}

export function waTemplateToken(token: string): WaTemplateToken | undefined {
  return WA_TOKEN_INDEX.get(normalizeWaBindingToken(token));
}

/** Business data a variable can be bound to; '' means "fixed text = the example". */
export const WA_TEMPLATE_BINDINGS: { token: string; label: string }[] = WA_TEMPLATE_TOKENS.map(
  (t) => ({ token: t.token, label: `${WA_TEMPLATE_TOKEN_GROUP_LABEL[t.group]} · ${t.label}` }),
);

/** Data groups each place that sends a template has. */
export const WA_TEMPLATE_SCOPE_GROUPS: Record<
  'campaign' | 'order_event' | 'product' | 'workflow_node',
  WaTemplateTokenGroup[]
> = {
  // QUI-1132: a campaign with a coupon fills `promotion.*` (same as email).
  campaign: ['customer', 'promotion', 'store', 'extra'],
  // Order events send the booking of a service order too (QUI-1131).
  order_event: ['customer', 'order', 'booking', 'store', 'extra'],
  product: ['customer', 'order', 'product', 'booking', 'store', 'extra'],
  workflow_node: ['customer', 'order', 'booking', 'stay', 'product', 'promotion', 'store', 'extra'],
};

/**
 * Which token feeds each parameter: `header` the header text variable,
 * `body[i]` the body `{{i+1}}`, `buttons[i]` the dynamic part of button `i`
 * (URL suffix or coupon code). `''` = send the example as fixed text.
 * A plain array is the older shape (body only).
 */
export interface WaTemplateBindings {
  header: string;
  body: string[];
  buttons: string[];
  /** CAROUSEL only: bindings of each card (body variables, link suffixes), by card. */
  cards?: { body: string[]; buttons: string[] }[];
  /** LIMITED_TIME_OFFER with countdown: the offer ends this many hours after each send. */
  offer_expiration_hours?: number;
}

export function normalizeWaTemplateBindings(raw: unknown): WaTemplateBindings {
  if (Array.isArray(raw)) {
    return { header: '', body: raw.map(normalizeWaBindingToken), buttons: [] };
  }
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const list = (item: unknown): string[] => (Array.isArray(item) ? item : []).map(normalizeWaBindingToken);
  const result: WaTemplateBindings = {
    header: normalizeWaBindingToken(value['header']),
    body: list(value['body']),
    buttons: list(value['buttons']),
  };
  // Optional keys only when present: standard templates keep their older shape.
  if (Array.isArray(value['cards']) && value['cards'].length) {
    result.cards = value['cards'].map((card) => {
      const c = (card && typeof card === 'object' ? card : {}) as Record<string, unknown>;
      return { body: list(c['body']), buttons: list(c['buttons']) };
    });
  }
  const hours = Number(value['offer_expiration_hours']);
  if (Number.isFinite(hours) && hours > 0) result.offer_expiration_hours = hours;
  return result;
}

/** Every token a set of bindings uses, without repeats and without fixed texts. */
export function waTemplateBindingTokens(bindings: WaTemplateBindings): string[] {
  const cards = (bindings.cards ?? []).flatMap((card) => [...card.body, ...card.buttons]);
  return [
    ...new Set([bindings.header, ...bindings.body, ...bindings.buttons, ...cards].filter((t) => !!t)),
  ];
}

export const WA_TEMPLATE_LANGUAGES: { code: string; label: string }[] = [
  { code: 'es', label: 'Español' },
  { code: 'es_CO', label: 'Español (Colombia)' },
  { code: 'es_MX', label: 'Español (México)' },
  { code: 'es_ES', label: 'Español (España)' },
  { code: 'en', label: 'Inglés' },
  { code: 'en_US', label: 'Inglés (EE. UU.)' },
  { code: 'pt_BR', label: 'Portugués (Brasil)' },
];

/** Meta's limits for a standard (non-authentication) template. */
export const WA_TEMPLATE_LIMITS = {
  // Meta admits 512; Vendix stores and campaigns cap it at 120.
  NAME_MAX: 120,
  HEADER_TEXT_MAX: 60,
  HEADER_VARIABLES_MAX: 1,
  BODY_MAX: 1024,
  // Body variables one template may have: one limit for the editor, the API
  // and campaigns (QUI-1199 · E-W4).
  BODY_VARIABLES_MAX: 10,
  FOOTER_MAX: 60,
  BUTTONS_MAX: 10,
  BUTTON_TEXT_MAX: 25,
  URL_BUTTONS_MAX: 2,
  URL_MAX: 2000,
  PHONE_BUTTONS_MAX: 1,
  PHONE_MAX: 20,
  COPY_CODE_BUTTONS_MAX: 1,
  COPY_CODE_MAX: 15,
} as const;

export type WaTemplateButton =
  | { type: 'QUICK_REPLY'; text: string }
  | { type: 'URL'; text: string; url: string; example?: string }
  | { type: 'PHONE_NUMBER'; text: string; phone_number: string }
  | { type: 'COPY_CODE'; example: string };

export type WaTemplateHeaderFormat = 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT';

export const WA_TEMPLATE_HEADER_FORMAT_LABEL: Record<WaTemplateHeaderFormat, string> = {
  TEXT: 'Texto',
  IMAGE: 'Imagen',
  VIDEO: 'Video',
  DOCUMENT: 'Documento',
};

/** File types and sizes Meta accepts for a media header. */
export const WA_TEMPLATE_MEDIA_RULES: Record<
  Exclude<WaTemplateHeaderFormat, 'TEXT'>,
  { mimes: string[]; max_bytes: number; hint: string }
> = {
  IMAGE: { mimes: ['image/jpeg', 'image/png'], max_bytes: 5 * 1024 * 1024, hint: 'JPG o PNG, hasta 5 MB' },
  VIDEO: { mimes: ['video/mp4'], max_bytes: 16 * 1024 * 1024, hint: 'MP4, hasta 16 MB' },
  DOCUMENT: { mimes: ['application/pdf'], max_bytes: 100 * 1024 * 1024, hint: 'PDF, hasta 100 MB' },
};

export interface WaTemplateHeader {
  /** Absent = TEXT (older drafts). */
  format?: WaTemplateHeaderFormat;
  /** TEXT only. */
  text?: string;
  /** TEXT only: sample of its `{{1}}`. */
  example?: string;
  /** Media only: Meta upload handle, the example Meta reviews. */
  media_handle?: string;
  /** Media only: S3 key of the file Vendix sends with every message (never sent to Meta). */
  media_key?: string;
  /** Media only: signed URL for the preview, filled by the API on read. */
  media_url?: string;
  filename?: string;
}

/** Authentication templates use Meta's fixed one-time-code preset. */
export interface WaTemplateAuthentication {
  /** Adds «Por tu seguridad, no compartas este código». */
  security_recommendation: boolean;
  /** 1-90 minutes; `null` = no expiry line. */
  code_expiration_minutes: number | null;
  /** Text of the copy-code button. */
  button_text: string;
}

/** Layout of a template: standard, carousel of cards or limited-time offer (marketing only). */
export type WaTemplateFormat = 'STANDARD' | 'CAROUSEL' | 'LIMITED_TIME_OFFER';

export const WA_TEMPLATE_FORMAT_LABEL: Record<WaTemplateFormat, string> = {
  STANDARD: 'Estándar',
  CAROUSEL: 'Carrusel',
  LIMITED_TIME_OFFER: 'Oferta por tiempo limitado',
};

/** Meta's limits for the carousel and the limited-time offer. */
export const WA_TEMPLATE_SPECIAL_LIMITS = {
  CAROUSEL_CARDS_MIN: 2,
  CAROUSEL_CARDS_MAX: 10,
  CARD_BODY_MAX: 160,
  CARD_BUTTONS_MAX: 2,
  OFFER_TEXT_MAX: 16,
  OFFER_BODY_MAX: 600,
  /** Vendix: the countdown ends 1 hour to 30 days after each send. */
  OFFER_HOURS_MIN: 1,
  OFFER_HOURS_MAX: 720,
  OFFER_HOURS_DEFAULT: 24,
} as const;

/** Buttons a carousel card admits. */
export type WaTemplateCardButton = Extract<WaTemplateButton, { type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER' }>;

export interface WaTemplateCarouselCard {
  /** IMAGE or VIDEO; every card uses the same format. */
  header: WaTemplateHeader;
  /** `examples[i]` is the sample value of `{{i+1}}`. */
  body: { text: string; examples: string[] };
  /** One or two; every card has the same types in the same order. */
  buttons: WaTemplateCardButton[];
}

export interface WaTemplateLimitedTimeOffer {
  /** Title of the offer (16 characters, no variables). */
  text: string;
  /** Shows a countdown; then a copy-code button is required. */
  has_expiration: boolean;
}

export interface WaTemplateDesign {
  name: string;
  language: string;
  category: WaTemplateCategory;
  /** `null` = no header. */
  header: WaTemplateHeader | null;
  /** `examples[i]` is the sample value of `{{i+1}}`. */
  body: { text: string; examples: string[] };
  footer: { text: string } | null;
  buttons: WaTemplateButton[];
  /** Only for AUTHENTICATION; body, footer and buttons are then Meta's preset. */
  authentication?: WaTemplateAuthentication | null;
  /** Absent = STANDARD. */
  format?: WaTemplateFormat;
  /** CAROUSEL only: the general header, footer and buttons stay empty. */
  carousel?: { cards: WaTemplateCarouselCard[] } | null;
  /** LIMITED_TIME_OFFER only: no footer; buttons are a copy code and one link. */
  limited_time_offer?: WaTemplateLimitedTimeOffer | null;
}

export function waTemplateFormat(design: { format?: unknown } | null | undefined): WaTemplateFormat {
  const format = String(design?.format ?? '').toUpperCase();
  return format === 'CAROUSEL' || format === 'LIMITED_TIME_OFFER' ? format : 'STANDARD';
}

export function waTemplateHeaderFormat(header: WaTemplateHeader | null | undefined): WaTemplateHeaderFormat | null {
  if (!header) return null;
  const format = String(header.format ?? 'TEXT').toUpperCase();
  return (['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'].includes(format) ? format : 'TEXT') as WaTemplateHeaderFormat;
}

/** Body Meta shows for an authentication template (preview). */
export function waAuthenticationBodyText(auth: WaTemplateAuthentication | null | undefined): string {
  const base = '*{{1}}* es tu código de verificación.';
  return auth?.security_recommendation
    ? `${base} Por tu seguridad, no lo compartas.`
    : base;
}

export interface WaTemplateIssue {
  /** Dotted path of the offending field: `name`, `body.text`, `buttons.2.text`... */
  field: string;
  message: string;
}

const VARIABLE_RE = /\{\{\s*(\d+)\s*\}\}/g;

/** Indexes of `{{n}}` in order of appearance. */
export function waTemplateVariables(text: string): number[] {
  return [...String(text ?? '').matchAll(VARIABLE_RE)].map((m) => Number(m[1]));
}

/** Highest `{{n}}` of the body (0 when none). */
export function waTemplateBodyVariableCount(text: string): number {
  const indexes = waTemplateVariables(text);
  return indexes.length ? Math.max(...indexes) : 0;
}

function checkSequential(text: string, field: string, issues: WaTemplateIssue[]) {
  const unique = [...new Set(waTemplateVariables(text))].sort((a, b) => a - b);
  if (unique.some((n, i) => n !== i + 1)) {
    issues.push({
      field,
      message: 'Las variables deben ir numeradas en orden: {{1}}, {{2}}, {{3}}...',
    });
  }
}

/**
 * Every Meta rule the editor enforces before a submit. Empty array = valid.
 * Messages are user-facing (Spanish).
 */
export function validateWaTemplate(design: WaTemplateDesign): WaTemplateIssue[] {
  const L = WA_TEMPLATE_LIMITS;
  const issues: WaTemplateIssue[] = [];
  const name = String(design?.name ?? '');

  if (!name) issues.push({ field: 'name', message: 'El nombre es obligatorio.' });
  else if (!/^[a-z0-9_]+$/.test(name)) {
    issues.push({
      field: 'name',
      message: 'El nombre solo admite minúsculas, números y guion bajo (_).',
    });
  } else if (name.length > L.NAME_MAX) {
    issues.push({ field: 'name', message: `El nombre admite hasta ${L.NAME_MAX} caracteres.` });
  }

  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(String(design?.language ?? ''))) {
    issues.push({ field: 'language', message: 'Elige un idioma válido.' });
  }

  if (!WA_TEMPLATE_EDITABLE_CATEGORIES.includes(design?.category)) {
    issues.push({ field: 'category', message: 'Elige una categoría de Meta.' });
  }

  if (design?.category === 'AUTHENTICATION') {
    const auth = design.authentication;
    if (!auth) {
      issues.push({ field: 'authentication', message: 'Configura el código de verificación.' });
      return issues;
    }
    const minutes = auth.code_expiration_minutes;
    if (minutes !== null && minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 90)) {
      issues.push({
        field: 'authentication.code_expiration_minutes',
        message: 'El código puede vencer entre 1 y 90 minutos.',
      });
    }
    const text = String(auth.button_text ?? '');
    if (!text.trim()) {
      issues.push({ field: 'authentication.button_text', message: 'El botón necesita un texto.' });
    } else if (text.length > L.BUTTON_TEXT_MAX) {
      issues.push({
        field: 'authentication.button_text',
        message: `El texto del botón admite hasta ${L.BUTTON_TEXT_MAX} caracteres.`,
      });
    }
    return issues;
  }

  const header = design?.header;
  const headerFormat = waTemplateHeaderFormat(header);
  if (header && headerFormat !== 'TEXT') {
    if (!String(header.media_handle ?? '').trim() || !String(header.media_key ?? '').trim()) {
      issues.push({
        field: 'header.media',
        message: `Sube el archivo del encabezado (${WA_TEMPLATE_MEDIA_RULES[headerFormat as Exclude<WaTemplateHeaderFormat, 'TEXT'>].hint}).`,
      });
    }
  } else if (header) {
    const text = String(header.text ?? '');
    if (!text.trim()) issues.push({ field: 'header.text', message: 'El encabezado está vacío.' });
    if (text.length > L.HEADER_TEXT_MAX) {
      issues.push({
        field: 'header.text',
        message: `El encabezado admite hasta ${L.HEADER_TEXT_MAX} caracteres.`,
      });
    }
    const vars = waTemplateVariables(text);
    if (vars.length > L.HEADER_VARIABLES_MAX) {
      issues.push({ field: 'header.text', message: 'El encabezado admite una sola variable.' });
    } else if (vars.length === 1) {
      if (vars[0] !== 1) {
        issues.push({ field: 'header.text', message: 'La variable del encabezado debe ser {{1}}.' });
      }
      if (!String(header.example ?? '').trim()) {
        issues.push({
          field: 'header.example',
          message: 'Escribe un ejemplo para la variable del encabezado.',
        });
      }
    }
  }

  const body = String(design?.body?.text ?? '');
  if (!body.trim()) issues.push({ field: 'body.text', message: 'El cuerpo es obligatorio.' });
  if (body.length > L.BODY_MAX) {
    issues.push({ field: 'body.text', message: `El cuerpo admite hasta ${L.BODY_MAX} caracteres.` });
  }
  checkSequential(body, 'body.text', issues);
  const trimmed = body.trim();
  if (/^\{\{\s*\d+\s*\}\}/.test(trimmed) || /\{\{\s*\d+\s*\}\}$/.test(trimmed)) {
    issues.push({
      field: 'body.text',
      message: 'El cuerpo no puede empezar ni terminar con una variable.',
    });
  }
  if (/\}\}\s*\{\{/.test(body)) {
    issues.push({ field: 'body.text', message: 'Separa las variables con texto entre ellas.' });
  }
  const count = waTemplateBodyVariableCount(body);
  if (count > L.BODY_VARIABLES_MAX) {
    issues.push({
      field: 'body.variables',
      message: `El cuerpo admite hasta ${L.BODY_VARIABLES_MAX} variables; tiene ${count}.`,
    });
  }
  const examples = design?.body?.examples ?? [];
  for (let i = 0; i < count; i++) {
    if (!String(examples[i] ?? '').trim()) {
      issues.push({
        field: `body.examples.${i}`,
        message: `Escribe un ejemplo para la variable {{${i + 1}}}.`,
      });
    }
  }

  const footer = design?.footer;
  if (footer) {
    const text = String(footer.text ?? '');
    if (!text.trim()) issues.push({ field: 'footer.text', message: 'El pie está vacío.' });
    if (text.length > L.FOOTER_MAX) {
      issues.push({ field: 'footer.text', message: `El pie admite hasta ${L.FOOTER_MAX} caracteres.` });
    }
    if (waTemplateVariables(text).length) {
      issues.push({ field: 'footer.text', message: 'El pie no admite variables.' });
    }
  }

  const buttons = design?.buttons ?? [];
  if (buttons.length > L.BUTTONS_MAX) {
    issues.push({ field: 'buttons', message: `Una plantilla admite hasta ${L.BUTTONS_MAX} botones.` });
  }
  const countOf = (type: WaTemplateButton['type']) => buttons.filter((b) => b.type === type).length;
  if (countOf('URL') > L.URL_BUTTONS_MAX) {
    issues.push({ field: 'buttons', message: `Admite hasta ${L.URL_BUTTONS_MAX} botones de enlace.` });
  }
  if (countOf('PHONE_NUMBER') > L.PHONE_BUTTONS_MAX) {
    issues.push({ field: 'buttons', message: 'Admite un solo botón de llamada.' });
  }
  if (countOf('COPY_CODE') > L.COPY_CODE_BUTTONS_MAX) {
    issues.push({ field: 'buttons', message: 'Admite un solo botón de copiar código.' });
  }
  // Meta groups quick replies apart from call-to-action buttons.
  const kinds = buttons.map((b) => (b.type === 'QUICK_REPLY' ? 'Q' : 'C')).join('');
  if (/Q+C+Q|C+Q+C/.test(kinds)) {
    issues.push({
      field: 'buttons',
      message: 'Agrupa las respuestas rápidas juntas, antes o después de los demás botones.',
    });
  }
  buttons.forEach((button, i) => checkButton(button, `buttons.${i}`, issues));

  checkSpecialFormat(design, issues);
  return issues;
}

function checkButton(button: WaTemplateButton, field: string, issues: WaTemplateIssue[]) {
  const L = WA_TEMPLATE_LIMITS;
  if (button.type !== 'COPY_CODE') {
    const text = String(button.text ?? '');
    if (!text.trim()) issues.push({ field: `${field}.text`, message: 'El botón necesita un texto.' });
    if (text.length > L.BUTTON_TEXT_MAX) {
      issues.push({
        field: `${field}.text`,
        message: `El texto del botón admite hasta ${L.BUTTON_TEXT_MAX} caracteres.`,
      });
    }
  }
  if (button.type === 'URL') {
    const url = String(button.url ?? '');
    if (!/^https?:\/\/\S+$/.test(url)) {
      issues.push({ field: `${field}.url`, message: 'Escribe un enlace válido (https://...).' });
    }
    if (url.length > L.URL_MAX) {
      issues.push({ field: `${field}.url`, message: `El enlace admite hasta ${L.URL_MAX} caracteres.` });
    }
    const vars = waTemplateVariables(url);
    if (vars.length > 1 || (vars.length === 1 && !/\{\{\s*1\s*\}\}$/.test(url))) {
      issues.push({
        field: `${field}.url`,
        message: 'El enlace admite una sola variable {{1}}, al final.',
      });
    } else if (vars.length === 1 && !String(button.example ?? '').trim()) {
      issues.push({ field: `${field}.example`, message: 'Escribe un enlace de ejemplo completo.' });
    }
  }
  if (button.type === 'PHONE_NUMBER') {
    const phone = String(button.phone_number ?? '');
    if (!/^\+\d{6,19}$/.test(phone)) {
      issues.push({
        field: `${field}.phone_number`,
        message: 'Escribe el teléfono con indicativo, por ejemplo +573001234567.',
      });
    }
  }
  if (button.type === 'COPY_CODE') {
    const example = String(button.example ?? '');
    if (!example.trim()) {
      issues.push({ field: `${field}.example`, message: 'Escribe un código de ejemplo.' });
    }
    if (example.length > L.COPY_CODE_MAX) {
      issues.push({
        field: `${field}.example`,
        message: `El código admite hasta ${L.COPY_CODE_MAX} caracteres.`,
      });
    }
  }
}

/** Variables numbered in order, each with its example. */
function checkVariables(
  text: string,
  examples: string[] | undefined,
  field: string,
  issues: WaTemplateIssue[],
) {
  checkSequential(text, `${field}.text`, issues);
  const count = waTemplateBodyVariableCount(text);
  for (let i = 0; i < count; i++) {
    if (!String(examples?.[i] ?? '').trim()) {
      issues.push({
        field: `${field}.examples.${i}`,
        message: `Escribe un ejemplo para la variable {{${i + 1}}}.`,
      });
    }
  }
}

/** Rules of the carousel and the limited-time offer (Meta, marketing only). */
function checkSpecialFormat(design: WaTemplateDesign, issues: WaTemplateIssue[]) {
  const S = WA_TEMPLATE_SPECIAL_LIMITS;
  const format = waTemplateFormat(design);
  if (format === 'STANDARD') return;
  const label = format === 'CAROUSEL' ? 'El carrusel' : 'La oferta por tiempo limitado';
  if (design.category !== 'MARKETING') {
    issues.push({ field: 'format', message: `${label} solo existe en plantillas de marketing.` });
  }
  if (design.footer) issues.push({ field: 'footer.text', message: `${label} no lleva pie.` });

  if (format === 'CAROUSEL') {
    if (design.header) {
      issues.push({
        field: 'header',
        message: 'El carrusel no lleva encabezado general: cada tarjeta lleva su imagen o video.',
      });
    }
    if (design.buttons?.length) {
      issues.push({ field: 'buttons', message: 'En el carrusel los botones van en cada tarjeta.' });
    }
    const cards = design.carousel?.cards ?? [];
    if (cards.length < S.CAROUSEL_CARDS_MIN || cards.length > S.CAROUSEL_CARDS_MAX) {
      issues.push({
        field: 'carousel.cards',
        message: `El carrusel lleva entre ${S.CAROUSEL_CARDS_MIN} y ${S.CAROUSEL_CARDS_MAX} tarjetas.`,
      });
    }
    const firstFormat = waTemplateHeaderFormat(cards[0]?.header);
    const firstButtons = (cards[0]?.buttons ?? []).map((b) => b.type).join(',');
    cards.forEach((card, i) => {
      const field = `carousel.cards.${i}`;
      const n = i + 1;
      const format = waTemplateHeaderFormat(card?.header);
      if (format !== 'IMAGE' && format !== 'VIDEO') {
        issues.push({ field: `${field}.header`, message: `La tarjeta ${n} lleva una imagen o un video.` });
      } else if (format !== firstFormat) {
        issues.push({
          field: `${field}.header`,
          message: 'Todas las tarjetas llevan el mismo tipo de archivo: todas imagen o todas video.',
        });
      } else if (!String(card.header.media_handle ?? '').trim() || !String(card.header.media_key ?? '').trim()) {
        issues.push({
          field: `${field}.header.media`,
          message: `Sube el archivo de la tarjeta ${n} (${WA_TEMPLATE_MEDIA_RULES[format].hint}).`,
        });
      }
      const text = String(card?.body?.text ?? '');
      if (!text.trim()) {
        issues.push({ field: `${field}.body.text`, message: `Escribe el texto de la tarjeta ${n}.` });
      } else if (text.length > S.CARD_BODY_MAX) {
        issues.push({
          field: `${field}.body.text`,
          message: `El texto de una tarjeta admite hasta ${S.CARD_BODY_MAX} caracteres.`,
        });
      }
      checkVariables(text, card?.body?.examples, `${field}.body`, issues);
      const buttons = card?.buttons ?? [];
      if (!buttons.length || buttons.length > S.CARD_BUTTONS_MAX) {
        issues.push({
          field: `${field}.buttons`,
          message: `La tarjeta ${n} lleva uno o ${S.CARD_BUTTONS_MAX} botones.`,
        });
      } else if (buttons.some((b) => !['QUICK_REPLY', 'URL', 'PHONE_NUMBER'].includes(b.type))) {
        issues.push({
          field: `${field}.buttons`,
          message: 'Una tarjeta admite respuestas rápidas, enlaces o llamadas.',
        });
      } else if (buttons.map((b) => b.type).join(',') !== firstButtons) {
        issues.push({
          field: `${field}.buttons`,
          message: 'Todas las tarjetas llevan los mismos botones, en el mismo orden.',
        });
      }
      buttons.forEach((button, j) => checkButton(button, `${field}.buttons.${j}`, issues));
    });
    return;
  }

  const offer = design.limited_time_offer;
  const title = String(offer?.text ?? '');
  if (!title.trim()) {
    issues.push({ field: 'limited_time_offer.text', message: 'Escribe el título de la oferta.' });
  } else if (title.length > S.OFFER_TEXT_MAX) {
    issues.push({
      field: 'limited_time_offer.text',
      message: `El título de la oferta admite hasta ${S.OFFER_TEXT_MAX} caracteres.`,
    });
  }
  if (waTemplateVariables(title).length) {
    issues.push({ field: 'limited_time_offer.text', message: 'El título de la oferta no admite variables.' });
  }
  const headerFormat = waTemplateHeaderFormat(design.header);
  if (headerFormat && headerFormat !== 'IMAGE' && headerFormat !== 'VIDEO') {
    issues.push({
      field: 'header',
      message: 'La oferta por tiempo limitado solo admite una imagen o un video como encabezado.',
    });
  }
  if (String(design.body?.text ?? '').length > S.OFFER_BODY_MAX) {
    issues.push({
      field: 'body.text',
      message: `En una oferta por tiempo limitado el cuerpo admite hasta ${S.OFFER_BODY_MAX} caracteres.`,
    });
  }
  const buttons = design.buttons ?? [];
  const codes = buttons.filter((b) => b.type === 'COPY_CODE').length;
  if (buttons.some((b) => b.type !== 'URL' && b.type !== 'COPY_CODE')) {
    issues.push({
      field: 'buttons',
      message: 'La oferta solo admite un botón de copiar código y un botón de enlace.',
    });
  } else if (buttons.filter((b) => b.type === 'URL').length !== 1) {
    issues.push({ field: 'buttons', message: 'La oferta lleva un botón de enlace.' });
  }
  if (offer?.has_expiration && !codes) {
    issues.push({
      field: 'buttons',
      message: 'Con cuenta regresiva, la oferta necesita un botón de copiar código.',
    });
  }
  if (codes && buttons[0]?.type !== 'COPY_CODE') {
    issues.push({ field: 'buttons', message: 'El botón de copiar código va primero.' });
  }
}

/** Graph API `components` for `POST /{waba_id}/message_templates`. */
export function toWaTemplateComponents(design: WaTemplateDesign): Record<string, unknown>[] {
  if (design.category === 'AUTHENTICATION') {
    const auth = design.authentication ?? {
      security_recommendation: true,
      code_expiration_minutes: 10,
      button_text: 'Copiar código',
    };
    const components: Record<string, unknown>[] = [
      { type: 'BODY', add_security_recommendation: !!auth.security_recommendation },
    ];
    if (auth.code_expiration_minutes) {
      components.push({ type: 'FOOTER', code_expiration_minutes: auth.code_expiration_minutes });
    }
    components.push({
      type: 'BUTTONS',
      buttons: [{ type: 'OTP', otp_type: 'COPY_CODE', text: auth.button_text }],
    });
    return components;
  }
  const format = waTemplateFormat(design);
  if (format === 'CAROUSEL') {
    return [
      bodyComponent(design.body),
      {
        type: 'CAROUSEL',
        cards: (design.carousel?.cards ?? []).map((card) => ({
          components: [
            mediaHeaderComponent(card.header),
            bodyComponent(card.body),
            { type: 'BUTTONS', buttons: card.buttons.map(buttonComponent) },
          ],
        })),
      },
    ];
  }
  const components: Record<string, unknown>[] = [];
  const headerFormat = waTemplateHeaderFormat(design.header);
  if (design.header && headerFormat && headerFormat !== 'TEXT') {
    components.push(mediaHeaderComponent(design.header));
  } else if (design.header) {
    const text = String(design.header.text ?? '');
    const header: Record<string, unknown> = { type: 'HEADER', format: 'TEXT', text };
    if (waTemplateVariables(text).length && design.header.example) {
      header['example'] = { header_text: [design.header.example] };
    }
    components.push(header);
  }
  if (format === 'LIMITED_TIME_OFFER') {
    components.push({
      type: 'LIMITED_TIME_OFFER',
      limited_time_offer: {
        text: String(design.limited_time_offer?.text ?? ''),
        has_expiration: design.limited_time_offer?.has_expiration === true,
      },
    });
  }
  components.push(bodyComponent(design.body));
  if (design.footer && format === 'STANDARD') components.push({ type: 'FOOTER', text: design.footer.text });
  if (design.buttons.length) {
    components.push({ type: 'BUTTONS', buttons: design.buttons.map(buttonComponent) });
  }
  return components;
}

function mediaHeaderComponent(header: WaTemplateHeader): Record<string, unknown> {
  return {
    type: 'HEADER',
    format: waTemplateHeaderFormat(header),
    example: { header_handle: [String(header?.media_handle ?? '')] },
  };
}

function bodyComponent(body: { text: string; examples: string[] }): Record<string, unknown> {
  const component: Record<string, unknown> = { type: 'BODY', text: body.text };
  const count = waTemplateBodyVariableCount(body.text);
  if (count) component['example'] = { body_text: [(body.examples ?? []).slice(0, count)] };
  return component;
}

function buttonComponent(button: WaTemplateButton): Record<string, unknown> {
  if (button.type === 'URL') {
    return waTemplateVariables(button.url).length && button.example
      ? { type: 'URL', text: button.text, url: button.url, example: [button.example] }
      : { type: 'URL', text: button.text, url: button.url };
  }
  return { ...button };
}

/**
 * Reads a stored/synced `components` array back into an editable design.
 * Unsupported pieces (product carousels, location headers...) are dropped from
 * the design; `waTemplateUnsupportedFormat` tells the editor to stay read-only.
 */
export function fromWaTemplateComponents(
  meta: { name: string; language: string; category: string },
  components: unknown,
): WaTemplateDesign {
  const list = (Array.isArray(components) ? components : []) as MetaComponent[];
  const find = (type: string) => list.find((c) => String(c?.type ?? '').toUpperCase() === type);
  const header = find('HEADER');
  const body = find('BODY');
  const footer = find('FOOTER');
  const buttons = find('BUTTONS');
  const category = String(meta.category ?? '').toUpperCase();
  const base = {
    name: meta.name,
    language: meta.language,
    category: (['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)
      ? category
      : 'MARKETING') as WaTemplateCategory,
  };
  if (base.category === 'AUTHENTICATION') {
    const otp = (Array.isArray(buttons?.buttons) ? buttons.buttons : [])[0];
    const minutes = Number(footer?.code_expiration_minutes);
    return {
      ...base,
      header: null,
      body: { text: '', examples: [] },
      footer: null,
      buttons: [],
      authentication: {
        security_recommendation: body?.add_security_recommendation === true,
        code_expiration_minutes: Number.isInteger(minutes) && minutes > 0 ? minutes : null,
        button_text: String(otp?.text ?? 'Copiar código'),
      },
    };
  }
  const design: WaTemplateDesign = {
    ...base,
    header: readHeader(header),
    body: readBody(body),
    footer: footer && typeof footer.text === 'string' ? { text: footer.text } : null,
    buttons: readButtons(buttons),
  };
  const carousel = find('CAROUSEL');
  if (carousel) {
    return {
      ...design,
      format: 'CAROUSEL',
      carousel: {
        cards: (Array.isArray(carousel.cards) ? carousel.cards : []).map((card) => {
          const parts = (Array.isArray(card?.components) ? card.components : []) as MetaComponent[];
          const part = (type: string) => parts.find((c) => String(c?.type ?? '').toUpperCase() === type);
          return {
            header: readHeader(part('HEADER')) ?? { format: 'IMAGE' },
            body: readBody(part('BODY')),
            buttons: readButtons(part('BUTTONS')).filter(
              (b): b is WaTemplateCardButton => b.type !== 'COPY_CODE',
            ),
          };
        }),
      },
    };
  }
  const offer = find('LIMITED_TIME_OFFER');
  if (offer) {
    return {
      ...design,
      format: 'LIMITED_TIME_OFFER',
      limited_time_offer: {
        text: String(offer.limited_time_offer?.text ?? ''),
        has_expiration: offer.limited_time_offer?.has_expiration === true,
      },
    };
  }
  return design;
}

function readHeader(header: MetaComponent | undefined): WaTemplateHeader | null {
  const format = String(header?.format ?? 'TEXT').toUpperCase();
  if (header && format === 'TEXT' && typeof header.text === 'string') {
    return { format: 'TEXT', text: header.text, example: String(header.example?.header_text?.[0] ?? '') };
  }
  if (header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
    return {
      format: format as WaTemplateHeaderFormat,
      media_handle: String(header.example?.header_handle?.[0] ?? ''),
    };
  }
  return null;
}

function readBody(body: MetaComponent | undefined): { text: string; examples: string[] } {
  const examples = body?.example?.body_text?.[0];
  return {
    text: typeof body?.text === 'string' ? body.text : '',
    examples: Array.isArray(examples) ? examples.map((v) => String(v ?? '')) : [],
  };
}

function readButtons(buttons: MetaComponent | undefined): WaTemplateButton[] {
  return (Array.isArray(buttons?.buttons) ? buttons.buttons : [])
    .map((b): WaTemplateButton | null => {
      const type = String(b?.type ?? '').toUpperCase();
      if (type === 'QUICK_REPLY') return { type, text: String(b.text ?? '') };
      if (type === 'URL') {
        return {
          type,
          text: String(b.text ?? ''),
          url: String(b.url ?? ''),
          example: String((Array.isArray(b.example) ? b.example[0] : '') ?? ''),
        };
      }
      if (type === 'PHONE_NUMBER') {
        return { type, text: String(b.text ?? ''), phone_number: String(b.phone_number ?? '') };
      }
      if (type === 'COPY_CODE') {
        return { type, example: String((Array.isArray(b.example) ? b.example[0] : b.example) ?? '') };
      }
      return null;
    })
    .filter((b): b is WaTemplateButton => b !== null);
}

/** Loose shape of a Graph API component, as stored or synced. */
interface MetaComponent {
  type?: string;
  format?: string;
  text?: unknown;
  add_security_recommendation?: unknown;
  code_expiration_minutes?: unknown;
  example?: { header_text?: unknown[]; body_text?: unknown[][]; header_handle?: unknown[] };
  buttons?: {
    type?: string;
    text?: unknown;
    url?: unknown;
    phone_number?: unknown;
    example?: unknown;
  }[];
  /** CAROUSEL: each card has its own HEADER, BODY and BUTTONS. */
  cards?: { components?: unknown }[];
  /** LIMITED_TIME_OFFER. */
  limited_time_offer?: { text?: unknown; has_expiration?: unknown };
}

/** Parts of each carousel card, in card order. */
function carouselCards(item: MetaComponent): MetaComponent[][] {
  return (Array.isArray(item.cards) ? item.cards : []).map(
    (card) => (Array.isArray(card?.components) ? card.components : []) as MetaComponent[],
  );
}

const CARD_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'];

/** Why a carousel is not one Vendix designs (product cards, other buttons), or `null`. */
function unsupportedCarousel(item: MetaComponent): string | null {
  for (const parts of carouselCards(item)) {
    for (const part of parts) {
      const kind = String(part?.type ?? '').toUpperCase();
      if (kind === 'HEADER' && !['IMAGE', 'VIDEO'].includes(String(part.format ?? '').toUpperCase())) {
        return 'Es un carrusel de productos del catálogo, que Vendix no diseña.';
      }
      if (
        kind === 'BUTTONS' &&
        (Array.isArray(part.buttons) ? part.buttons : []).some(
          (b) => !CARD_BUTTON_TYPES.includes(String(b?.type ?? '').toUpperCase()),
        )
      ) {
        return 'Tiene botones de un tipo que Vendix no diseña (catálogo, flujo o pedido).';
      }
    }
  }
  return null;
}

/**
 * Formats Vendix shows but does not design (product carousels, location
 * headers, catalog buttons...): a template using them opens read-only so a
 * resubmit never drops parts. Image/video carousels and limited-time offers
 * are designed here.
 */
export function waTemplateUnsupportedFormat(components: unknown): string | null {
  const list = (Array.isArray(components) ? components : []) as MetaComponent[];
  for (const item of list) {
    const type = String(item?.type ?? '').toUpperCase();
    if (type === 'CAROUSEL') {
      const reason = unsupportedCarousel(item);
      if (reason) return reason;
      continue;
    }
    if (type === 'LIMITED_TIME_OFFER') continue;
    if (!['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(type)) {
      return 'Usa un formato especial de Meta que Vendix no diseña.';
    }
    if (type === 'HEADER' && !['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(item.format ?? 'TEXT').toUpperCase())) {
      return 'Tiene un encabezado de ubicación o de producto.';
    }
    if (type === 'BUTTONS') {
      for (const button of Array.isArray(item.buttons) ? item.buttons : []) {
        const kind = String(button?.type ?? '').toUpperCase();
        if (!['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE', 'OTP'].includes(kind)) {
          return 'Tiene botones de un tipo que Vendix no diseña (catálogo, flujo o pedido).';
        }
      }
    }
  }
  return null;
}

/**
 * Why a stored/synced template cannot be sent by Vendix automatically, or
 * `null`. Vendix fills header text/media, body variables, a dynamic link and
 * a coupon code; anything else would make Meta reject every message.
 * `hasMediaFile`: Vendix keeps the header file (templates synced from Meta
 * with a media header have none until it is uploaded here).
 * `cardMediaFiles`: how many carousel cards have their file in Vendix.
 */
export function waTemplateSendBlocker(
  components: unknown,
  options: { hasMediaFile?: boolean; cardMediaFiles?: number } = {},
): string | null {
  const list = (Array.isArray(components) ? components : []) as MetaComponent[];
  for (const item of list) {
    const type = String(item?.type ?? '').toUpperCase();
    if (type === 'CAROUSEL') {
      const unsupported = unsupportedCarousel(item);
      if (unsupported) return unsupported;
      const cards = carouselCards(item).length;
      if (cards < WA_TEMPLATE_SPECIAL_LIMITS.CAROUSEL_CARDS_MIN) {
        return 'El carrusel no tiene tarjetas suficientes.';
      }
      if ((options.cardMediaFiles ?? 0) < cards) {
        return 'Tiene tarjetas del carrusel sin archivo en Vendix: ábrela y sube la imagen o el video de cada tarjeta.';
      }
    } else if (type === 'LIMITED_TIME_OFFER') {
      continue;
    } else if (type === 'HEADER') {
      const format = String(item.format ?? 'TEXT').toUpperCase();
      if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
        if (!options.hasMediaFile) {
          return 'Tiene un encabezado multimedia sin archivo en Vendix: ábrela y sube el archivo.';
        }
      } else if (format !== 'TEXT') {
        return 'Tiene un encabezado de ubicación o de producto, que Vendix no envía.';
      }
    } else if (type === 'BUTTONS') {
      for (const button of Array.isArray(item.buttons) ? item.buttons : []) {
        const kind = String(button?.type ?? '').toUpperCase();
        if (kind === 'OTP') {
          return 'Es de autenticación: solo sirve para enviar códigos de verificación.';
        }
        if (!['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE'].includes(kind)) {
          return 'Tiene botones que Vendix no envía.';
        }
      }
    } else if (type !== 'BODY' && type !== 'FOOTER') {
      return 'Usa un formato de Meta que Vendix no envía.';
    }
  }
  return null;
}

/** Parameters of one send, in Graph API `components` order. */
export interface WaTemplateSendParameters {
  header_text: string | null;
  header_media: { type: 'image' | 'video' | 'document'; filename?: string } | null;
  body: string[];
  /** Dynamic part of the buttons that need one, by button index. */
  buttons: { index: number; sub_type: 'url' | 'copy_code'; value: string }[];
  /** CAROUSEL only: what each card needs; the sender signs each card's file. */
  carousel?: WaTemplateCardSendParameters[];
  /** LIMITED_TIME_OFFER with countdown only: when the offer ends. */
  limited_time_offer?: { expiration_time_ms: number };
  /**
   * `strict_links` only: a link button bound to data the recipient does not
   * have. Its fallback is a phrase, not a path, so the link would be broken
   * and the caller should not send the message.
   */
  missing_link?: boolean;
}

export interface WaTemplateCardSendParameters {
  card_index: number;
  header_media: { type: 'image' | 'video' };
  body: string[];
  /** Quick replies carry their text as payload; links their `{{1}}` suffix. */
  buttons: { index: number; sub_type: 'quick_reply' | 'url'; value: string }[];
}

/**
 * Builds what Meta needs for one recipient: each bound variable gets the
 * recipient's value from `resolve(token)`, then the token's fallback, then
 * the example. Meta rejects empty parameters, so none is ever empty.
 * `now` (ms) dates the countdown of a limited-time offer.
 * `strict_links` (automatic sends to customers): a link button bound to
 * data the recipient lacks gets no fallback phrase in its URL; it sets
 * `missing_link` instead.
 */
export function buildWaTemplateSendParameters(
  components: unknown,
  rawBindings: unknown,
  resolve: (token: string) => string | null | undefined,
  options: { now?: number; strict_links?: boolean } = {},
): WaTemplateSendParameters {
  const list = (Array.isArray(components) ? components : []) as MetaComponent[];
  const bindings = normalizeWaTemplateBindings(rawBindings);
  const result: WaTemplateSendParameters = { header_text: null, header_media: null, body: [], buttons: [] };
  const valueOf = (token: string, example: string, link = false): string => {
    if (token) {
      const resolved = String(resolve(token) ?? '').trim();
      if (resolved) return resolved;
      if (link && options.strict_links) {
        result.missing_link = true;
        return '-';
      }
      const fallback = waTemplateToken(token)?.fallback;
      if (fallback) return fallback;
    }
    return String(example ?? '').trim() || '-';
  };
  for (const item of list) {
    const type = String(item?.type ?? '').toUpperCase();
    if (type === 'HEADER') {
      const format = String(item.format ?? 'TEXT').toUpperCase();
      if (format === 'TEXT') {
        if (waTemplateVariables(String(item.text ?? '')).length) {
          result.header_text = valueOf(bindings.header, String(item.example?.header_text?.[0] ?? ''));
        }
      } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) {
        result.header_media = { type: format.toLowerCase() as 'image' | 'video' | 'document' };
      }
    } else if (type === 'BODY') {
      const count = waTemplateBodyVariableCount(String(item.text ?? ''));
      const examples = item.example?.body_text?.[0] ?? [];
      for (let i = 0; i < count; i++) {
        result.body.push(valueOf(bindings.body[i] ?? '', String(examples[i] ?? '')));
      }
    } else if (type === 'BUTTONS') {
      (Array.isArray(item.buttons) ? item.buttons : []).forEach((button, index) => {
        const kind = String(button?.type ?? '').toUpperCase();
        const example = String((Array.isArray(button.example) ? button.example[0] : button.example) ?? '');
        if (kind === 'URL' && waTemplateVariables(String(button.url ?? '')).length) {
          result.buttons.push({
            index,
            sub_type: 'url',
            value: valueOf(bindings.buttons[index] ?? '', urlSuffixExample(button), true),
          });
        } else if (kind === 'COPY_CODE') {
          result.buttons.push({ index, sub_type: 'copy_code', value: valueOf(bindings.buttons[index] ?? '', example) });
        }
      });
    } else if (type === 'CAROUSEL') {
      result.carousel = carouselCards(item).map((parts, cardIndex) => {
        const part = (kind: string) => parts.find((c) => String(c?.type ?? '').toUpperCase() === kind);
        const cardBindings = bindings.cards?.[cardIndex] ?? { body: [], buttons: [] };
        const body = part('BODY');
        const count = waTemplateBodyVariableCount(String(body?.text ?? ''));
        const examples = body?.example?.body_text?.[0] ?? [];
        const card: WaTemplateCardSendParameters = {
          card_index: cardIndex,
          header_media: {
            type: String(part('HEADER')?.format ?? 'IMAGE').toUpperCase() === 'VIDEO' ? 'video' : 'image',
          },
          body: Array.from({ length: count }, (_, i) =>
            valueOf(cardBindings.body[i] ?? '', String(examples[i] ?? '')),
          ),
          buttons: [],
        };
        const cardButtons = part('BUTTONS')?.buttons;
        (Array.isArray(cardButtons) ? cardButtons : []).forEach((button, index) => {
          const kind = String(button?.type ?? '').toUpperCase();
          if (kind === 'QUICK_REPLY') {
            card.buttons.push({ index, sub_type: 'quick_reply', value: String(button.text ?? '').trim() || '-' });
          } else if (kind === 'URL' && waTemplateVariables(String(button.url ?? '')).length) {
            card.buttons.push({
              index,
              sub_type: 'url',
              value: valueOf(cardBindings.buttons[index] ?? '', urlSuffixExample(button), true),
            });
          }
        });
        return card;
      });
    } else if (type === 'LIMITED_TIME_OFFER' && item.limited_time_offer?.has_expiration === true) {
      const S = WA_TEMPLATE_SPECIAL_LIMITS;
      const raw = bindings.offer_expiration_hours ?? S.OFFER_HOURS_DEFAULT;
      const hours = Math.min(S.OFFER_HOURS_MAX, Math.max(S.OFFER_HOURS_MIN, Math.round(raw)));
      result.limited_time_offer = {
        expiration_time_ms: (options.now ?? Date.now()) + hours * 3_600_000,
      };
    }
  }
  return result;
}

/** Meta's example of a dynamic link is the full URL; the parameter is only the `{{1}}` suffix. */
function urlSuffixExample(button: { url?: unknown; example?: unknown }): string {
  const example = String((Array.isArray(button.example) ? button.example[0] : button.example) ?? '');
  const prefix = String(button.url ?? '').replace(/\{\{\s*1\s*\}\}$/, '');
  return example.startsWith(prefix) ? example.slice(prefix.length) : example;
}

/** Meta rejection codes in plain Spanish; unknown codes are shown as they come. */
const WA_TEMPLATE_REJECTION_LABEL: Record<string, string> = {
  ABUSIVE_CONTENT: 'Meta consideró el contenido abusivo o contrario a sus políticas.',
  INCORRECT_CATEGORY: 'La categoría elegida no corresponde al contenido.',
  INVALID_FORMAT: 'El formato no es válido (revisa variables, ejemplos y botones).',
  SCAM: 'Meta lo consideró un posible fraude.',
  TAG_CONTENT_MISMATCH: 'El contenido no corresponde a la categoría o al idioma elegidos.',
  PROMOTIONAL: 'Tiene contenido promocional en una categoría que no lo admite.',
  // Meta's generic codes carry no detail: say so instead of showing the code.
  OTHER: 'Meta no detalló el motivo; revisa el contenido contra sus políticas.',
  NONE: 'Meta no detalló el motivo; revisa el contenido contra sus políticas.',
};

export function waTemplateRejectionLabel(reason: string | null | undefined): string {
  const code = String(reason ?? '').trim();
  if (!code) return '';
  return WA_TEMPLATE_REJECTION_LABEL[code.toUpperCase()] ?? code;
}

/** Renders `{{n}}` with the given values (preview). */
export function renderWaTemplateText(text: string, values: string[]): string {
  return String(text ?? '').replace(VARIABLE_RE, (match, n) => {
    const value = values[Number(n) - 1];
    return value ? value : match;
  });
}

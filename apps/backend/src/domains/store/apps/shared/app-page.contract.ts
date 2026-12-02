/**
 * Apps F2 — contract of an app's own page (`store_apps.config.page`).
 *
 * Same editing pattern as the CRM landing (`crm-blocks.contract.ts`: an
 * ordered `blocks[{ id, type, props }]` document), but every app has its OWN
 * block catalog: a product page is built from product blocks, a service page
 * from service blocks, a booking page from lodging blocks and the store home
 * from entry blocks. No landing block is allowed outside the landing, which
 * keeps its own contract unchanged.
 *
 * On top of the content, every app carries the same cross-cutting settings
 * (Rafael, 2026-11-03, REFERENCIAS.md "Regla transversal"):
 * - `mode`: `booking` | `sales` | `both` | `info` — whether the page books,
 *   sells, does both or only informs. The cart and checkout are the online
 *   store's ones and only turn on when the mode sells.
 * - `sales`: `{ enabled, product_mode: 'single' | 'catalog', show_cart, checkout: 'store' }`.
 * - `booking`: `{ enabled, source: 'agenda' | 'rooms', require_account: false }`.
 *   `sales.enabled` / `booking.enabled` are derived from `mode` on save, so
 *   they can never contradict it.
 * - `brand`: logo, colors, font, cover. `seo`: title, description, image.
 * - `theme` (Apps F3): style tokens (palette, heading/body fonts, corner
 *   radius, density, button and image treatment, content width) and, since
 *   F7, border color, type size and heading scale, section gap, card style
 *   and shadow, image ratio and overlay, and hero height. Every token
 *   is optional and closed; a missing one keeps the look the page has today.
 *   The hostname is the app's domain (settings panel), not part of the page.
 *
 * Everything is optional: a store without `config.page` renders its public
 * page exactly as before F2. A stored page that no longer validates (e.g. a
 * block type removed later) is read as `null`, i.e. the page falls back to
 * its pre-F2 rendering instead of breaking.
 *
 * The frontend mirrors this catalog in `private/modules/store/apps/templates/`
 * (labels, field widgets and the preconfigured base of each app). Changing a
 * block or a field here is a contract change: update both sides and bump
 * `APP_PAGE_SCHEMA_VERSION` if old documents stop validating.
 */

export const APP_PAGE_SCHEMA_VERSION = 1;

/** Apps with an own page editor. The landing keeps the CRM editor. */
export const PAGE_APP_KINDS = [
  'product_page',
  'service_page',
  'booking',
  'store_home',
] as const;

export type PageAppKind = (typeof PAGE_APP_KINDS)[number];

export const APP_PAGE_MODES = ['booking', 'sales', 'both', 'info'] as const;
export type AppPageMode = (typeof APP_PAGE_MODES)[number];

export const APP_PAGE_FONTS = [
  'system',
  'inter',
  'poppins',
  'playfair',
  'montserrat',
  'lora',
] as const;

/** Apps F3 — closed catalogs of the style tokens (`page.theme`). */
export const APP_THEME_RADII = ['none', 'small', 'medium', 'large'] as const;
export const APP_THEME_DENSITIES = ['compact', 'comfortable', 'spacious'] as const;
export const APP_THEME_BUTTON_STYLES = ['solid', 'outline'] as const;
export const APP_THEME_IMAGE_STYLES = ['square', 'rounded'] as const;
export const APP_THEME_CONTENT_WIDTHS = ['narrow', 'normal', 'wide'] as const;
/** Apps F7 — extended tokens; all optional, a missing one keeps today's look. */
export const APP_THEME_FONT_SIZES = ['sm', 'md', 'lg'] as const;
export const APP_THEME_HEADING_SCALES = ['compact', 'normal', 'display'] as const;
export const APP_THEME_SECTION_GAPS = ['tight', 'normal', 'airy'] as const;
export const APP_THEME_CARD_STYLES = ['flat', 'outline', 'soft'] as const;
export const APP_THEME_SHADOWS = ['none', 'soft', 'strong'] as const;
export const APP_THEME_IMAGE_RATIOS = ['square', '4:3', '16:9', 'auto'] as const;
export const APP_THEME_HERO_HEIGHTS = ['auto', 'compact', 'full'] as const;
/** Max opacity (%) of the veil over hero and gallery images. */
export const APP_THEME_MAX_IMAGE_OVERLAY = 80;

/** Color tokens of `page.theme`, all `#RRGGBB`. */
export const APP_THEME_COLOR_KEYS = [
  'primary_color',
  'secondary_color',
  'surface_color',
  'text_color',
  'accent_color',
  'border_color',
] as const;

/** Apps sections — catálogos cerrados de variantes y apariencia por sección. */
export const APP_HERO_VARIANTS = ['centered', 'image_right', 'background'] as const;
export const APP_HERO_HEIGHTS = ['auto', 'compact', 'full'] as const;
export const APP_GALLERY_VARIANTS = ['grid', 'carousel', 'mosaic'] as const;
export const APP_GALLERY_ASPECT_RATIOS = ['1:1', '4:3', '16:9'] as const;
export const APP_HIGHLIGHTS_VARIANTS = ['cards', 'list', 'band'] as const;
export const APP_HIGHLIGHTS_ICONS = [
  'sparkles',
  'star',
  'check',
  'shield-check',
  'truck',
  'clock',
  'heart',
  'award',
  'zap',
  'flame',
  'gift',
  'map-pin',
  'crown',
  'thumbs-up',
] as const;
export const APP_BLOCK_SPACINGS = ['compact', 'normal', 'spacious'] as const;
export const APP_TEXT_ALIGNS = ['left', 'center', 'right'] as const;

/** Apps selectors — catálogos cerrados del bloque de productos (Product Page y Service Page). */
export const APP_PRODUCTS_SELECTIONS = ['auto', 'manual'] as const;
export const APP_PRODUCTS_LAYOUTS = ['grid', 'list', 'carousel'] as const;
export const MAX_BLOCK_PRODUCT_IDS = 50;
/** Apps booking-detail — tope de servicios elegidos a mano en el bloque `services` (Service Page). */
export const MAX_BLOCK_SERVICE_IDS = 50;
/** Diseños del bloque `stay_detail` (Booking). */
export const APP_STAY_DETAIL_LAYOUTS = ['card', 'list'] as const;
/** Máximo de elementos de «Qué incluye» del bloque `stay_detail` y su largo por elemento. */
export const MAX_STAY_INCLUSIONS = 12;
export const MAX_STAY_INCLUSION_LENGTH = 80;
/** Largo máximo de la nota libre del bloque `stay_detail`. */
export const MAX_STAY_NOTE_LENGTH = 400;
/**
 * Condiciones cerradas de `props.visible_when` (Service Page y Booking): el
 * bloque se muestra solo cuando cada condición presente coincide con el dato
 * real de la página. Sin condiciones = siempre visible.
 */
export const APP_BLOCK_CONDITION_KEYS = ['has_photos', 'has_availability', 'sells'] as const;
export type AppBlockConditionKey = (typeof APP_BLOCK_CONDITION_KEYS)[number];

/**
 * Mode each app has today, before F2, when it has no saved page: the product
 * page sells, the service page and the booking page book and also sell their
 * secondary products, the store home only informs.
 */
export const DEFAULT_APP_MODE: Record<PageAppKind, AppPageMode> = {
  product_page: 'sales',
  service_page: 'both',
  booking: 'both',
  store_home: 'info',
};

// ---------------------------------------------------------------------------
// Field specs
// ---------------------------------------------------------------------------

export type ScalarField =
  | { kind: 'text'; max: number }
  | { kind: 'url' }
  | { kind: 'color' }
  | { kind: 'bool' }
  | { kind: 'int'; min: number; max: number }
  | { kind: 'enum'; values: readonly string[] };

export type FieldSpec =
  | ScalarField
  | { kind: 'list'; max: number; item: Record<string, ScalarField> }
  | { kind: 'text_list'; max: number; itemMax: number }
  | { kind: 'url_list'; max: number }
  | { kind: 'id_list'; max: number }
  | { kind: 'conditions'; keys: readonly string[] };

export type FieldsSpec = Record<string, FieldSpec>;

const text = (max: number): ScalarField => ({ kind: 'text', max });
const url: ScalarField = { kind: 'url' };
const color: ScalarField = { kind: 'color' };
const bool: ScalarField = { kind: 'bool' };
const int = (min: number, max: number): ScalarField => ({ kind: 'int', min, max });
const oneOf = (values: readonly string[]): ScalarField => ({ kind: 'enum', values });

/** Apariencia opcional común a cualquier bloque de Product Page, Service Page y Booking. */
const BLOCK_APPEARANCE: FieldsSpec = {
  background_color: color,
  background_image_url: url,
  overlay_opacity: int(0, 80),
  spacing: oneOf(APP_BLOCK_SPACINGS),
  align: oneOf(APP_TEXT_ALIGNS),
};

const withBlockStyle = (spec: FieldsSpec): FieldsSpec => ({
  ...spec,
  ...BLOCK_APPEARANCE,
});

const TITLE = text(80);
const SUBTITLE = text(200);

const FAQ: FieldsSpec = {
  title: TITLE,
  items: {
    kind: 'list',
    max: 12,
    item: { question: text(160), answer: text(800) },
  },
};

const GALLERY: FieldsSpec = {
  title: TITLE,
  image_urls: { kind: 'url_list', max: 12 },
  variant: oneOf(APP_GALLERY_VARIANTS),
  columns: int(2, 4),
  aspect_ratio: oneOf(APP_GALLERY_ASPECT_RATIOS),
};

/** Tarjetas simples (usadas por store_home sin tocar su contrato actual). */
const CARDS: FieldsSpec = {
  title: TITLE,
  items: {
    kind: 'list',
    max: 6,
    item: { title: text(60), text: text(240) },
  },
};

/** Destacados / beneficios configurables con variantes, imagen, icono y color de acento. */
const HIGHLIGHTS: FieldsSpec = {
  title: TITLE,
  variant: oneOf(APP_HIGHLIGHTS_VARIANTS),
  accent_color: color,
  items: {
    kind: 'list',
    max: 6,
    item: {
      title: text(60),
      text: text(240),
      image_url: url,
      icon: oneOf(APP_HIGHLIGHTS_ICONS),
    },
  },
};

/** "Cómo funciona" in numbered steps. */
const STEPS: FieldsSpec = {
  title: TITLE,
  items: {
    kind: 'list',
    max: 6,
    item: { title: text(60), text: text(240) },
  },
};

/** Testimonials with name, city, result and a 1-5 rating. */
const TESTIMONIALS: FieldsSpec = {
  title: TITLE,
  /** Average shown next to the title, e.g. "4.9/5". */
  rating_summary: text(20),
  items: {
    kind: 'list',
    max: 9,
    item: {
      name: text(60),
      city: text(60),
      quote: text(400),
      rating: int(1, 5),
      /** Enlace opcional a la publicación original ("Ver publicación"). */
      link_url: url,
    },
  },
};

const CTA: FieldsSpec = {
  title: TITLE,
  text: text(300),
  button_label: text(40),
  image_url: url,
};

/**
 * `visible_when` de un bloque (Service Page y Booking): objeto cerrado de
 * condiciones booleanas, todas opcionales y combinables.
 */
const CONDITIONS: FieldsSpec = {
  visible_when: { kind: 'conditions', keys: APP_BLOCK_CONDITION_KEYS },
};

/** Añade `visible_when` a cada bloque de un catálogo. */
const withConditions = (
  catalog: Record<string, FieldsSpec>,
): Record<string, FieldsSpec> =>
  Object.fromEntries(
    Object.entries(catalog).map(([type, spec]) => [type, { ...spec, ...CONDITIONS }]),
  );

/**
 * Detalle de la reserva/estadía (Booking): qué mostrar de los datos reales de
 * las habitaciones (duración, capacidad, cancelación, anticipo) y los textos
 * propios del dueño (qué incluye, nota). Los datos no se escriben a mano.
 */
const STAY_DETAIL: FieldsSpec = {
  title: TITLE,
  show_duration: bool,
  show_capacity: bool,
  show_inclusions: bool,
  inclusions: {
    kind: 'text_list',
    max: MAX_STAY_INCLUSIONS,
    itemMax: MAX_STAY_INCLUSION_LENGTH,
  },
  show_cancellation: bool,
  show_deposit: bool,
  show_note: bool,
  note: text(MAX_STAY_NOTE_LENGTH),
  layout: oneOf(APP_STAY_DETAIL_LAYOUTS),
};

/** Bloque de productos con selección automática/manual, variantes y diseño (Product Page y Service Page). */
const PRODUCTS_BLOCK: FieldsSpec = {
  title: TITLE,
  selection: oneOf(APP_PRODUCTS_SELECTIONS),
  product_ids: { kind: 'id_list', max: MAX_BLOCK_PRODUCT_IDS },
  show_variants: bool,
  layout: oneOf(APP_PRODUCTS_LAYOUTS),
};

/**
 * Block catalog of each app: block type → its props. The order of `blocks[]`
 * is the order of the page; only `SINGLE_APP_PAGE_BLOCKS` are one per page. Blocks marked
 * "existing" stand for a section the public page already renders (their
 * props only retitle it and `enabled: false` hides it).
 */
export const APP_PAGE_BLOCKS: Record<PageAppKind, Record<string, FieldsSpec>> =
  {
    product_page: {
      /** "Por qué elegirlo": tarjetas configurables (tarjetas, lista o banda). */
      benefits: withBlockStyle(HIGHLIGHTS),
      /** Destacados con imagen, icono y color de acento. */
      highlights: withBlockStyle(HIGHLIGHTS),
      how_it_works: withBlockStyle(STEPS),
      specifications: withBlockStyle({
        title: TITLE,
        items: {
          kind: 'list',
          max: 24,
          item: { label: text(60), value: text(200) },
        },
      }),
      gallery: withBlockStyle(GALLERY),
      testimonials: withBlockStyle(TESTIMONIALS),
      /** Video por enlace (YouTube/Vimeo u otro https). */
      video: withBlockStyle({ title: TITLE, subtitle: SUBTITLE, video_url: url }),
      /** Existing: "Complementa tu compra". */
      complements: withBlockStyle({ title: TITLE }),
      /** Bloque configurable de productos con selección manual/automática, variantes y diseño. */
      products: withBlockStyle(PRODUCTS_BLOCK),
      shipping_warranty: withBlockStyle({
        title: TITLE,
        shipping: text(500),
        warranty: text(500),
        returns: text(500),
      }),
      faq: withBlockStyle(FAQ),
      cta: withBlockStyle(CTA),
    },
    service_page: withConditions({
      /**
       * Existing: the service list (cards with duration and price). Apps
       * booking-detail: `selection: 'manual'` lists only `service_ids`, in
       * that order (scoped to the store's online services); `auto` (or
       * absent) lists every online service, as before.
       */
      services: withBlockStyle({
        title: TITLE,
        subtitle: SUBTITLE,
        selection: oneOf(APP_PRODUCTS_SELECTIONS),
        service_ids: { kind: 'id_list', max: MAX_BLOCK_SERVICE_IDS },
        show_duration: bool,
        show_price: bool,
      }),
      highlights: withBlockStyle(HIGHLIGHTS),
      how_it_works: withBlockStyle(STEPS),
      team: withBlockStyle({
        title: TITLE,
        items: {
          kind: 'list',
          max: 12,
          item: {
            name: text(80),
            role: text(80),
            bio: text(400),
            photo_url: url,
          },
        },
      }),
      policies: withBlockStyle({
        title: TITLE,
        deposit: text(500),
        cancellation: text(800),
        reminders: text(500),
      }),
      gallery: withBlockStyle(GALLERY),
      testimonials: withBlockStyle(TESTIMONIALS),
      /** Video por enlace (YouTube/Vimeo u otro https). */
      video: withBlockStyle({ title: TITLE, subtitle: SUBTITLE, video_url: url }),
      faq: withBlockStyle(FAQ),
      /** Existing: the secondary "también puedes comprar" products. */
      products: withBlockStyle(PRODUCTS_BLOCK),
      cta: withBlockStyle(CTA),
    }),
    booking: withConditions({
      /** Existing: the PMS search (dates, guests) and the room types with rate. */
      search: withBlockStyle({ title: TITLE, subtitle: SUBTITLE }),
      /** Detalle de la estadía con los datos reales del hotel (apps-booking-detail). */
      stay_detail: withBlockStyle(STAY_DETAIL),
      highlights: withBlockStyle(HIGHLIGHTS),
      amenities: withBlockStyle({
        title: TITLE,
        items: { kind: 'text_list', max: 24, itemMax: 60 },
      }),
      policies: withBlockStyle({
        title: TITLE,
        check_in: text(40),
        check_out: text(40),
        cancellation: text(800),
        house_rules: text(800),
      }),
      gallery: withBlockStyle(GALLERY),
      testimonials: withBlockStyle(TESTIMONIALS),
      /** Video por enlace (YouTube/Vimeo u otro https). */
      video: withBlockStyle({ title: TITLE, subtitle: SUBTITLE, video_url: url }),
      location: withBlockStyle({
        title: TITLE,
        address: text(200),
        text: text(500),
        map_url: url,
      }),
      faq: withBlockStyle(FAQ),
      /** Existing: the online check-in note. */
      checkin_info: withBlockStyle({ text: text(300) }),
      /** Existing: the "para tu estadía" products. */
      products: withBlockStyle({ title: TITLE }),
    }),
    store_home: {
      /**
       * Cards to the store's published apps (automatic). F6-B: `kinds` picks
       * which published apps show and in which order; absent = all of them,
       * in catalog order (the pre-F6-B behavior).
       */
      apps: {
        title: TITLE,
        subtitle: SUBTITLE,
        kinds: { kind: 'text_list', max: 12, itemMax: 40 },
      },
      highlights: CARDS,
      contact: {
        title: TITLE,
        phone: text(40),
        email: text(120),
        address: text(200),
        hours: text(300),
      },
    },
  };

/** Portada base (usada por `store_home` para mantener la Tienda en línea aislada). */
const HERO_BASE: FieldsSpec = {
  eyebrow: text(60),
  title: text(120),
  subtitle: text(300),
  image_url: url,
  button_label: text(40),
};

/** Campos de portada que admite cada app (la Tienda en línea usa la portada base). */
export function appHeroFieldsFor(kind: PageAppKind): FieldsSpec {
  return kind === 'store_home' ? HERO_BASE : APP_HERO_FIELDS;
}

/** Portada extendida con variantes y apariencia (Product Page, Service Page y Booking). */
export const APP_HERO_FIELDS: FieldsSpec = {
  ...HERO_BASE,
  variant: oneOf(APP_HERO_VARIANTS),
  background_image_url: url,
  overlay_opacity: int(0, 80),
  height: oneOf(APP_HERO_HEIGHTS),
  align: oneOf(APP_TEXT_ALIGNS),
};
const HERO = APP_HERO_FIELDS;

const BRAND: FieldsSpec = {
  logo_url: url,
  primary_color: text(7),
  secondary_color: text(7),
  font_family: oneOf(APP_PAGE_FONTS),
  cover_url: url,
  /** F6-B: WhatsApp contact (digits with country code), its first message and the floating button. */
  whatsapp_number: text(20),
  whatsapp_message: text(200),
  whatsapp_floating: bool,
};

/**
 * F6-B — block types a page may hold only once: the sections the public
 * layout draws itself (`existing` in the frontend templates), read with
 * `blocks.find(type)`. Every other block (content written by the owner) may
 * repeat, so the editor can duplicate it.
 */
export const SINGLE_APP_PAGE_BLOCKS: Record<PageAppKind, readonly string[]> = {
  product_page: ['complements'],
  service_page: ['services', 'products'],
  booking: ['search', 'checkin_info', 'products'],
  store_home: ['apps'],
};

const WHATSAPP_RE = /^\+?[0-9]{7,15}$/;

export const APP_THEME_FIELDS: FieldsSpec = {
  primary_color: text(7),
  secondary_color: text(7),
  surface_color: text(7),
  text_color: text(7),
  accent_color: text(7),
  heading_font: oneOf(APP_PAGE_FONTS),
  body_font: oneOf(APP_PAGE_FONTS),
  radius: oneOf(APP_THEME_RADII),
  density: oneOf(APP_THEME_DENSITIES),
  button_style: oneOf(APP_THEME_BUTTON_STYLES),
  image_style: oneOf(APP_THEME_IMAGE_STYLES),
  content_width: oneOf(APP_THEME_CONTENT_WIDTHS),
  border_color: text(7),
  base_font_size: oneOf(APP_THEME_FONT_SIZES),
  heading_scale: oneOf(APP_THEME_HEADING_SCALES),
  section_gap: oneOf(APP_THEME_SECTION_GAPS),
  card_style: oneOf(APP_THEME_CARD_STYLES),
  shadow: oneOf(APP_THEME_SHADOWS),
  image_ratio: oneOf(APP_THEME_IMAGE_RATIOS),
  image_overlay: int(0, APP_THEME_MAX_IMAGE_OVERLAY),
  hero_height: oneOf(APP_THEME_HERO_HEIGHTS),
};
const THEME = APP_THEME_FIELDS;

const SEO: FieldsSpec = {
  title: text(70),
  description: text(170),
  image_url: url,
};

const SALES: FieldsSpec = {
  enabled: bool,
  product_mode: oneOf(['single', 'catalog']),
  show_cart: bool,
  checkout: oneOf(['store']),
};

const BOOKING: FieldsSpec = {
  enabled: bool,
  source: oneOf(['agenda', 'rooms']),
  require_account: bool,
};

export const MAX_APP_PAGE_BLOCKS = 12;
const BLOCK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_URL = 1000;

// ---------------------------------------------------------------------------
// Document types
// ---------------------------------------------------------------------------

export interface AppPageBlock {
  id: string;
  type: string;
  /** `false` keeps the block (and its texts) without showing it. */
  enabled: boolean;
  props: Record<string, unknown>;
}

export interface AppPageSales {
  enabled?: boolean;
  product_mode?: 'single' | 'catalog';
  show_cart?: boolean;
  checkout?: 'store';
}

export interface AppPageBooking {
  enabled?: boolean;
  source?: 'agenda' | 'rooms';
  require_account?: false;
}

type AppPageFont = (typeof APP_PAGE_FONTS)[number];

/** Apps F3 — style tokens of the page. Absent token = today's look. */
export interface AppPageTheme {
  primary_color?: string;
  secondary_color?: string;
  surface_color?: string;
  text_color?: string;
  accent_color?: string;
  heading_font?: AppPageFont;
  body_font?: AppPageFont;
  radius?: (typeof APP_THEME_RADII)[number];
  density?: (typeof APP_THEME_DENSITIES)[number];
  button_style?: (typeof APP_THEME_BUTTON_STYLES)[number];
  image_style?: (typeof APP_THEME_IMAGE_STYLES)[number];
  content_width?: (typeof APP_THEME_CONTENT_WIDTHS)[number];
  border_color?: string;
  base_font_size?: (typeof APP_THEME_FONT_SIZES)[number];
  heading_scale?: (typeof APP_THEME_HEADING_SCALES)[number];
  section_gap?: (typeof APP_THEME_SECTION_GAPS)[number];
  card_style?: (typeof APP_THEME_CARD_STYLES)[number];
  shadow?: (typeof APP_THEME_SHADOWS)[number];
  image_ratio?: (typeof APP_THEME_IMAGE_RATIOS)[number];
  /** Opacity (0..80 %) of the veil over hero and gallery images. */
  image_overlay?: number;
  hero_height?: (typeof APP_THEME_HERO_HEIGHTS)[number];
}

export interface AppPageDocument {
  schema_version: typeof APP_PAGE_SCHEMA_VERSION;
  mode?: AppPageMode;
  sales?: AppPageSales;
  booking?: AppPageBooking;
  brand?: {
    logo_url?: string;
    primary_color?: string;
    secondary_color?: string;
    font_family?: (typeof APP_PAGE_FONTS)[number];
    cover_url?: string;
    whatsapp_number?: string;
    whatsapp_message?: string;
    whatsapp_floating?: boolean;
  };
  seo?: { title?: string; description?: string; image_url?: string };
  theme?: AppPageTheme;
  hero?: {
    eyebrow?: string;
    title?: string;
    subtitle?: string;
    image_url?: string;
    button_label?: string;
    variant?: (typeof APP_HERO_VARIANTS)[number];
    background_image_url?: string;
    overlay_opacity?: number;
    height?: (typeof APP_HERO_HEIGHTS)[number];
    align?: (typeof APP_TEXT_ALIGNS)[number];
  };
  blocks: AppPageBlock[];
}

export interface AppPageValidationResult {
  valid: boolean;
  errors: string[];
  /** Trimmed copy with empty strings and empty optional groups removed. */
  value: AppPageDocument | null;
}

export function isPageAppKind(kind: string): kind is PageAppKind {
  return (PAGE_APP_KINDS as readonly string[]).includes(kind);
}

/** Whether a mode sells (cart and checkout on). */
export function modeSells(mode: AppPageMode): boolean {
  return mode === 'sales' || mode === 'both';
}

/** Whether a mode books (agenda or rooms on). */
export function modeBooks(mode: AppPageMode): boolean {
  return mode === 'booking' || mode === 'both';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: string): boolean {
  if (value.length > MAX_URL || !value.startsWith('https://')) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks one scalar value. Returns the cleaned value, `undefined` for an
 * empty one (dropped), or pushes an error.
 */
function cleanScalar(
  spec: ScalarField,
  value: unknown,
  path: string,
  errors: string[],
): unknown {
  if (value === null || value === undefined) return undefined;
  if (spec.kind === 'bool') {
    if (typeof value !== 'boolean') {
      errors.push(`${path} debe ser verdadero o falso.`);
    }
    return value;
  }
  if (spec.kind === 'int') {
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < spec.min ||
      value > spec.max
    ) {
      errors.push(`${path} debe ser un entero entre ${spec.min} y ${spec.max}.`);
      return undefined;
    }
    return value;
  }
  if (typeof value !== 'string') {
    errors.push(`${path} debe ser texto.`);
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (spec.kind === 'enum') {
    if (!spec.values.includes(trimmed)) {
      errors.push(`${path} debe ser uno de: ${spec.values.join(', ')}.`);
    }
    return trimmed;
  }
  if (spec.kind === 'url') {
    if (!isHttpsUrl(trimmed)) errors.push(`${path} debe ser una URL https.`);
    return trimmed;
  }
  if (spec.kind === 'color') {
    if (!HEX_COLOR_RE.test(trimmed)) errors.push(`${path} debe ser un color #RRGGBB.`);
    return trimmed;
  }
  if (trimmed.length > spec.max) {
    errors.push(`${path} supera ${spec.max} caracteres.`);
  }
  return trimmed;
}

function cleanFields(
  spec: FieldsSpec,
  value: unknown,
  path: string,
  errors: string[],
): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    errors.push(`${path} debe ser un objeto.`);
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!(key in spec)) errors.push(`${path}.${key} no es un campo permitido.`);
  }
  for (const [key, field] of Object.entries(spec)) {
    const fieldPath = `${path}.${key}`;
    const raw = value[key];
    if (raw === undefined || raw === null) continue;
    if (field.kind === 'list') {
      if (!Array.isArray(raw)) {
        errors.push(`${fieldPath} debe ser una lista.`);
        continue;
      }
      if (raw.length > field.max) {
        errors.push(`${fieldPath} admite máximo ${field.max} elementos.`);
      }
      const items = raw
        .map((item, i) =>
          cleanFields(field.item, item, `${fieldPath}[${i}]`, errors),
        )
        .filter((item) => Object.keys(item).length > 0);
      if (items.length) out[key] = items;
    } else if (field.kind === 'text_list' || field.kind === 'url_list') {
      if (!Array.isArray(raw)) {
        errors.push(`${fieldPath} debe ser una lista.`);
        continue;
      }
      if (raw.length > field.max) {
        errors.push(`${fieldPath} admite máximo ${field.max} elementos.`);
      }
      const scalar: ScalarField =
        field.kind === 'url_list' ? url : text(field.itemMax);
      const items = raw
        .map((item, i) =>
          cleanScalar(scalar, item, `${fieldPath}[${i}]`, errors),
        )
        .filter((item) => item !== undefined);
      if (items.length) out[key] = items;
    } else if (field.kind === 'conditions') {
      if (!isPlainObject(raw)) {
        errors.push(`${fieldPath} debe ser un objeto.`);
        continue;
      }
      const conditions: Record<string, boolean> = {};
      for (const key of Object.keys(raw)) {
        if (!field.keys.includes(key)) {
          errors.push(`${fieldPath}.${key} no es una condición permitida.`);
        }
      }
      for (const key of field.keys) {
        const condition = raw[key];
        if (condition === undefined || condition === null) continue;
        if (typeof condition !== 'boolean') {
          errors.push(`${fieldPath}.${key} debe ser verdadero o falso.`);
          continue;
        }
        conditions[key] = condition;
      }
      if (Object.keys(conditions).length) out[key] = conditions;
    } else if (field.kind === 'id_list') {
      if (!Array.isArray(raw)) {
        errors.push(`${fieldPath} debe ser una lista.`);
        continue;
      }
      if (raw.length > field.max) {
        errors.push(`${fieldPath} admite máximo ${field.max} elementos.`);
      }
      const seen = new Set<number>();
      const items: number[] = [];
      raw.forEach((item, i) => {
        if (typeof item !== 'number' || !Number.isInteger(item) || item < 1) {
          errors.push(`${fieldPath}[${i}] debe ser un identificador entero positivo.`);
          return;
        }
        if (!seen.has(item)) {
          seen.add(item);
          items.push(item);
        }
      });
      if (items.length) out[key] = items;
    } else {
      const cleaned = cleanScalar(field, raw, fieldPath, errors);
      if (cleaned !== undefined) out[key] = cleaned;
    }
  }
  return out;
}

function checkColor(
  group: Record<string, unknown>,
  key: string,
  path: string,
  errors: string[],
): void {
  const value = group[key];
  if (typeof value === 'string' && !HEX_COLOR_RE.test(value)) {
    errors.push(`${path}.${key} debe ser un color #RRGGBB.`);
  }
}

/**
 * Validates and cleans a page document for `kind`. Never throws: returns the
 * accumulated errors so the admin DTO can report every wrong field.
 */
export function validateAppPage(
  kind: PageAppKind,
  value: unknown,
): AppPageValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(value)) {
    return {
      valid: false,
      errors: ['La página debe ser un objeto.'],
      value: null,
    };
  }
  const allowedRoot = [
    'schema_version',
    'mode',
    'sales',
    'booking',
    'brand',
    'seo',
    'theme',
    'hero',
    'blocks',
  ];
  for (const key of Object.keys(value)) {
    if (!allowedRoot.includes(key)) {
      errors.push(`${key} no es un campo permitido.`);
    }
  }
  if (value['schema_version'] !== APP_PAGE_SCHEMA_VERSION) {
    errors.push(`schema_version debe ser ${APP_PAGE_SCHEMA_VERSION}.`);
  }

  const mode = cleanScalar(oneOf(APP_PAGE_MODES), value['mode'], 'mode', errors) as
    | AppPageMode
    | undefined;
  const sales = cleanFields(SALES, value['sales'], 'sales', errors);
  const booking = cleanFields(BOOKING, value['booking'], 'booking', errors);
  if (booking['require_account'] === true) {
    errors.push('booking.require_account: la reserva no exige cuenta.');
  }
  const brand = cleanFields(BRAND, value['brand'], 'brand', errors);
  checkColor(brand, 'primary_color', 'brand', errors);
  checkColor(brand, 'secondary_color', 'brand', errors);
  if (
    typeof brand['whatsapp_number'] === 'string' &&
    !WHATSAPP_RE.test(brand['whatsapp_number'].replace(/[\s()-]/g, ''))
  ) {
    errors.push('brand.whatsapp_number debe ser un número con indicativo, solo dígitos.');
  }
  const seo = cleanFields(SEO, value['seo'], 'seo', errors);
  const theme = cleanFields(THEME, value['theme'], 'theme', errors);
  for (const key of APP_THEME_COLOR_KEYS) checkColor(theme, key, 'theme', errors);
  const heroSpec = kind === 'store_home' ? HERO_BASE : HERO;
  const hero = cleanFields(heroSpec, value['hero'], 'hero', errors);

  const catalog = APP_PAGE_BLOCKS[kind];
  const blocks: AppPageBlock[] = [];
  if (!Array.isArray(value['blocks'])) {
    errors.push('blocks debe ser una lista.');
  } else {
    if (value['blocks'].length > MAX_APP_PAGE_BLOCKS) {
      errors.push(`blocks admite máximo ${MAX_APP_PAGE_BLOCKS} secciones.`);
    }
    const ids = new Set<string>();
    const types = new Set<string>();
    value['blocks'].forEach((block, index) => {
      const path = `blocks[${index}]`;
      if (!isPlainObject(block)) {
        errors.push(`${path} debe ser un objeto.`);
        return;
      }
      for (const key of Object.keys(block)) {
        if (!['id', 'type', 'enabled', 'props'].includes(key)) {
          errors.push(`${path}.${key} no es un campo permitido.`);
        }
      }
      const id = block['id'];
      const type = block['type'];
      if (typeof id !== 'string' || !BLOCK_ID_RE.test(id)) {
        errors.push(`${path}.id no es válido.`);
      } else if (ids.has(id)) {
        errors.push(`${path}.id está repetido.`);
      } else {
        ids.add(id);
      }
      if (typeof type !== 'string' || !(type in catalog)) {
        errors.push(
          `${path}.type "${String(type)}" no es una sección de esta app.`,
        );
        return;
      }
      if (types.has(type) && SINGLE_APP_PAGE_BLOCKS[kind].includes(type)) {
        errors.push(`${path}.type "${type}" está repetido.`);
      }
      types.add(type);
      if (block['enabled'] !== undefined && typeof block['enabled'] !== 'boolean') {
        errors.push(`${path}.enabled debe ser verdadero o falso.`);
      }
      blocks.push({
        id: String(id),
        type,
        enabled: block['enabled'] !== false,
        props: cleanFields(catalog[type], block['props'], `${path}.props`, errors),
      });
    });
  }

  if (errors.length) return { valid: false, errors, value: null };

  const doc: AppPageDocument = {
    schema_version: APP_PAGE_SCHEMA_VERSION,
    blocks,
  };
  if (mode) {
    doc.mode = mode;
    // `enabled` always follows the mode, so the flags never contradict it.
    sales['enabled'] = modeSells(mode);
    booking['enabled'] = modeBooks(mode);
  }
  if (Object.keys(sales).length) doc.sales = sales as AppPageSales;
  if (Object.keys(booking).length) doc.booking = booking as AppPageBooking;
  if (Object.keys(brand).length) doc.brand = brand as AppPageDocument['brand'];
  if (Object.keys(seo).length) doc.seo = seo as AppPageDocument['seo'];
  if (Object.keys(theme).length) doc.theme = theme as AppPageTheme;
  if (Object.keys(hero).length) doc.hero = hero as AppPageDocument['hero'];
  return { valid: true, errors: [], value: doc };
}

/**
 * Reads `config.page` for the public readers: the cleaned document, or
 * `null` when there is none or it no longer validates (the page then renders
 * as it did before F2).
 */
export function readAppPage(
  kind: PageAppKind,
  config: unknown,
): AppPageDocument | null {
  if (
    !isPlainObject(config) ||
    config['page'] === undefined ||
    config['page'] === null
  ) {
    return null;
  }
  const result = validateAppPage(kind, config['page']);
  return result.valid ? result.value : null;
}

/** The effective mode of a page: the saved one or the app's pre-F2 mode. */
export function effectiveMode(
  kind: PageAppKind,
  page: AppPageDocument | null,
): AppPageMode {
  return page?.mode ?? DEFAULT_APP_MODE[kind];
}

/**
 * Keeps `config.page` across the writes of the app's own settings (product,
 * services, domain), whose parsers only know their own keys.
 */
export function carryPage(raw: unknown): { page?: unknown } {
  return isPlainObject(raw) && isPlainObject(raw['page'])
    ? { page: raw['page'] }
    : {};
}

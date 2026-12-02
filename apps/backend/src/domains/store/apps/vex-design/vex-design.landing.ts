import {
  APP_BLOCK_SPACINGS,
  APP_PAGE_FONTS,
  APP_TEXT_ALIGNS,
  FieldSpec,
  FieldsSpec,
  ScalarField,
} from '../shared/app-page.contract';

/**
 * QUI-1091 Phase B — closed field catalog of the landing sections for Vex.
 *
 * The CRM landing contract (`crm-blocks.contract.ts`) leaves `props` free per
 * block type, so the agent needs its own closed catalog to know which props
 * exist and how to validate a value before touching the draft. It mirrors the
 * editor fields of the frontend `landing-builder.catalog.ts` plus the shared
 * appearance fields. Nothing here changes the stored document contract.
 */

const text = (max: number): ScalarField => ({ kind: 'text', max });
const url: ScalarField = { kind: 'url' };
const color: ScalarField = { kind: 'color' };
const oneOf = (values: readonly string[]): ScalarField => ({
  kind: 'enum',
  values,
});

/** Shared «Apariencia» fields: every landing section accepts them. */
export const LANDING_APPEARANCE_FIELDS: FieldsSpec = {
  background_color: color,
  background_image_url: url,
  overlay_opacity: { kind: 'int', min: 0, max: 80 },
  spacing: oneOf(APP_BLOCK_SPACINGS),
  align: oneOf(APP_TEXT_ALIGNS),
};

/** Props whose integer value must be a multiple of the given step. */
export const LANDING_STEP_PROPS: Readonly<Record<string, number>> = {
  overlay_opacity: 5,
};

export const LANDING_HERO_VARIANTS = ['centered', 'image_right', 'background'] as const;
export const LANDING_GALLERY_VARIANTS = ['grid', 'carousel', 'mosaic'] as const;
export const LANDING_BORDER_RADII = ['rounded-lg', 'rounded-2xl', 'rounded-full'] as const;

/** Link props: https links that are not images, so they are written directly. */
export const LANDING_LINK_PROPS: ReadonlySet<string> = new Set(['maps_url']);

const withAppearance = (spec: FieldsSpec): FieldsSpec => ({
  ...spec,
  ...LANDING_APPEARANCE_FIELDS,
});

/** Section type → its closed props (own fields + appearance). */
export const LANDING_BLOCK_FIELDS: Record<string, FieldsSpec> = {
  hero: withAppearance({
    badge: text(60),
    title: text(120),
    subtitle: text(300),
    cta_label: text(40),
    secondary_cta_label: text(40),
    image_url: url,
    images: { kind: 'list', max: 6, item: { url } },
    variant: oneOf(LANDING_HERO_VARIANTS),
  }),
  about: withAppearance({ title: text(120), body: text(1200) }),
  features: withAppearance({
    title: text(120),
    items: {
      kind: 'list',
      max: 8,
      item: { title: text(80), description: text(240) },
    },
  }),
  store_gallery: withAppearance({
    title: text(120),
    subtitle: text(200),
    images: {
      kind: 'list',
      max: 12,
      item: { url, title: text(80) },
    },
    variant: oneOf(LANDING_GALLERY_VARIANTS),
  }),
  testimonials: withAppearance({
    title: text(120),
    subtitle: text(200),
    items: {
      kind: 'list',
      max: 12,
      item: { name: text(60), role: text(60), comment: text(400) },
    },
  }),
  faq: withAppearance({
    title: text(120),
    subtitle: text(200),
    items: {
      kind: 'list',
      max: 15,
      item: { question: text(160), answer: text(600) },
    },
  }),
  location_hours: withAppearance({
    title: text(120),
    address: text(200),
    hours: text(200),
    phone: text(40),
    maps_url: url,
  }),
  products_grid: withAppearance({ title: text(120), subtitle: text(200) }),
  promo_banner: withAppearance({
    badge: text(60),
    title: text(120),
    subtitle: text(300),
    cta_label: text(40),
  }),
  contact: withAppearance({ title: text(120), description: text(400) }),
  footer_cta: withAppearance({
    title: text(120),
    subtitle: text(200),
    cta_label: text(40),
  }),
};

/** Landing theme keys (`document.theme`), validated by value below and by the contract. */
export const LANDING_THEME_FIELDS: FieldsSpec = {
  primary_color: color,
  secondary_color: color,
  font_heading: oneOf(APP_PAGE_FONTS),
  font_body: oneOf(APP_PAGE_FONTS),
  border_radius: oneOf(LANDING_BORDER_RADII),
  whatsapp_number: text(20),
  whatsapp_message: text(200),
  enable_whatsapp_float: { kind: 'bool' },
  logo_url: url,
};

export const LANDING_THEME_LABELS: Readonly<Record<string, string>> = {
  primary_color: 'color principal',
  secondary_color: 'color secundario',
  font_heading: 'tipografía de títulos',
  font_body: 'tipografía de texto',
  border_radius: 'bordes redondeados',
  whatsapp_number: 'número de WhatsApp',
  whatsapp_message: 'mensaje de WhatsApp',
  enable_whatsapp_float: 'botón flotante de WhatsApp',
  logo_url: 'logo',
};

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false;
  try {
    new URL(value);
    return value.length <= 1000;
  } catch {
    return false;
  }
}

function checkScalar(
  name: string,
  spec: ScalarField,
  value: unknown,
): string | null {
  switch (spec.kind) {
    case 'text':
      if (typeof value !== 'string') return `"${name}" debe ser texto.`;
      return value.length > spec.max
        ? `"${name}" admite máximo ${spec.max} caracteres.`
        : null;
    case 'color':
      return typeof value === 'string' && HEX_COLOR_RE.test(value)
        ? null
        : `"${name}" debe ser un color hexadecimal #RRGGBB.`;
    case 'bool':
      return typeof value === 'boolean'
        ? null
        : `"${name}" debe ser verdadero o falso.`;
    case 'int': {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return `"${name}" debe ser un número entero.`;
      }
      if (value < spec.min || value > spec.max) {
        return `"${name}" debe estar entre ${spec.min} y ${spec.max}.`;
      }
      const step = LANDING_STEP_PROPS[name];
      return step && value % step !== 0
        ? `"${name}" debe ir de ${step} en ${step}.`
        : null;
    }
    case 'enum':
      return typeof value === 'string' && spec.values.includes(value)
        ? null
        : `"${name}" debe ser uno de: ${spec.values.join(', ')}.`;
    case 'url':
      return isHttpsUrl(value) ? null : `"${name}" debe ser una URL https.`;
  }
}

/**
 * Validates one prop value against its spec. URLs of images are checked for
 * shape only here; WHERE they may come from (gallery only) is enforced by
 * `findLandingUrlViolation`. `null`/`''` (clear) is handled by the caller.
 */
export function validateLandingFieldValue(
  name: string,
  spec: FieldSpec,
  value: unknown,
): string | null {
  switch (spec.kind) {
    case 'list': {
      if (!Array.isArray(value)) return `"${name}" debe ser una lista.`;
      if (value.length > spec.max) {
        return `"${name}" admite máximo ${spec.max} elementos.`;
      }
      for (const item of value) {
        if (!isPlainObject(item)) {
          return `Cada elemento de "${name}" debe ser un objeto.`;
        }
        for (const [key, val] of Object.entries(item)) {
          const sub = spec.item[key];
          if (!sub) {
            return `El campo "${key}" no existe en los elementos de "${name}".`;
          }
          const error = checkScalar(`${name}.${key}`, sub, val);
          if (error) return error;
        }
      }
      return null;
    }
    case 'url_list': {
      if (!Array.isArray(value)) return `"${name}" debe ser una lista de URLs.`;
      if (value.length > spec.max) {
        return `"${name}" admite máximo ${spec.max} imágenes.`;
      }
      return value.every(isHttpsUrl)
        ? null
        : `Cada elemento de "${name}" debe ser una URL https.`;
    }
    case 'text_list':
    case 'id_list':
    case 'conditions':
      return `"${name}" no es editable en la landing.`;
    default:
      return checkScalar(name, spec, value);
  }
}

function collectUrls(spec: FieldSpec, value: unknown): string[] {
  if (spec.kind === 'url' || spec.kind === 'url_list') {
    return (Array.isArray(value) ? value : [value]).filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
  }
  if (spec.kind === 'list' && Array.isArray(value)) {
    const urlKeys = Object.entries(spec.item)
      .filter(([, sub]) => sub.kind === 'url')
      .map(([key]) => key);
    return value.flatMap((item) =>
      isPlainObject(item)
        ? urlKeys
            .map((key) => item[key])
            .filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [],
    );
  }
  return [];
}

/**
 * Image URLs may never be written freely: new images come only from the
 * store gallery (`set_block_media`). A write may keep (reorder, drop, retitle)
 * URLs the prop already holds; any other URL is rejected. Link props (maps)
 * are plain https links and pass.
 */
export function findLandingUrlViolation(
  prop: string,
  spec: FieldSpec,
  value: unknown,
  current: unknown,
): string | null {
  if (LANDING_LINK_PROPS.has(prop)) return null;
  const incoming = collectUrls(spec, value);
  if (incoming.length === 0) return null;
  const allowed = new Set(collectUrls(spec, current));
  return incoming.every((u) => allowed.has(u))
    ? null
    : `Las imágenes de "${prop}" solo pueden asignarse desde la galería con "set_block_media" (con un media_id de la tienda), nunca con una URL directa.`;
}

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

/** Categories the editor can design in this phase (authentication uses Meta's OTP presets). */
export const WA_TEMPLATE_EDITABLE_CATEGORIES: WaTemplateCategory[] = [
  'MARKETING',
  'UTILITY',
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

/** Business data a variable can be bound to; '' means "fixed text = the example". */
export const WA_TEMPLATE_BINDINGS: { token: string; label: string }[] = [
  { token: '{first_name}', label: 'Nombre del cliente' },
  { token: '{last_name}', label: 'Apellido del cliente' },
  { token: '{store_name}', label: 'Nombre de la tienda' },
];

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

export interface WaTemplateDesign {
  name: string;
  language: string;
  category: WaTemplateCategory;
  /** Text header; `null` = no header. */
  header: { text: string; example?: string } | null;
  /** `examples[i]` is the sample value of `{{i+1}}`. */
  body: { text: string; examples: string[] };
  footer: { text: string } | null;
  buttons: WaTemplateButton[];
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
    issues.push({
      field: 'category',
      message: 'Por ahora el editor diseña plantillas de Marketing o Utilidad.',
    });
  }

  const header = design?.header;
  if (header) {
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
  buttons.forEach((button, i) => {
    const field = `buttons.${i}`;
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
  });

  return issues;
}

/** Graph API `components` for `POST /{waba_id}/message_templates`. */
export function toWaTemplateComponents(design: WaTemplateDesign): Record<string, unknown>[] {
  const components: Record<string, unknown>[] = [];
  if (design.header) {
    const header: Record<string, unknown> = { type: 'HEADER', format: 'TEXT', text: design.header.text };
    if (waTemplateVariables(design.header.text).length && design.header.example) {
      header['example'] = { header_text: [design.header.example] };
    }
    components.push(header);
  }
  const body: Record<string, unknown> = { type: 'BODY', text: design.body.text };
  const count = waTemplateBodyVariableCount(design.body.text);
  if (count) body['example'] = { body_text: [design.body.examples.slice(0, count)] };
  components.push(body);
  if (design.footer) components.push({ type: 'FOOTER', text: design.footer.text });
  if (design.buttons.length) {
    components.push({
      type: 'BUTTONS',
      buttons: design.buttons.map((button) => {
        if (button.type === 'URL') {
          return waTemplateVariables(button.url).length && button.example
            ? { type: 'URL', text: button.text, url: button.url, example: [button.example] }
            : { type: 'URL', text: button.text, url: button.url };
        }
        return { ...button };
      }),
    });
  }
  return components;
}

/**
 * Reads a stored/synced `components` array back into an editable design.
 * Unsupported pieces (media headers, carousels...) are dropped from the design.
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
  const bodyExamples = body?.example?.body_text?.[0];
  return {
    name: meta.name,
    language: meta.language,
    category: (['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)
      ? category
      : 'MARKETING') as WaTemplateCategory,
    header:
      header && String(header.format ?? 'TEXT').toUpperCase() === 'TEXT' && typeof header.text === 'string'
        ? { text: header.text, example: String(header.example?.header_text?.[0] ?? '') }
        : null,
    body: {
      text: typeof body?.text === 'string' ? body.text : '',
      examples: Array.isArray(bodyExamples) ? bodyExamples.map((v) => String(v ?? '')) : [],
    },
    footer: footer && typeof footer.text === 'string' ? { text: footer.text } : null,
    buttons: (Array.isArray(buttons?.buttons) ? buttons.buttons : [])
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
      .filter((b): b is WaTemplateButton => b !== null),
  };
}

/** Loose shape of a Graph API component, as stored or synced. */
interface MetaComponent {
  type?: string;
  format?: string;
  text?: unknown;
  example?: { header_text?: unknown[]; body_text?: unknown[][] };
  buttons?: {
    type?: string;
    text?: unknown;
    url?: unknown;
    phone_number?: unknown;
    example?: unknown;
  }[];
}

/**
 * Why a stored/synced template cannot be used in a campaign yet, or `null`.
 * Campaigns only send body variables, so any other parameter Meta expects
 * (header variable or media, dynamic link, coupon code, carousel...) would
 * make every message fail with "number of parameters does not match".
 */
export function waTemplateCampaignBlocker(components: unknown): string | null {
  const list = (Array.isArray(components) ? components : []) as MetaComponent[];
  for (const item of list) {
    const type = String(item?.type ?? '').toUpperCase();
    if (type === 'HEADER') {
      if (String(item.format ?? 'TEXT').toUpperCase() !== 'TEXT') {
        return 'Tiene un encabezado multimedia, que las campañas aún no envían.';
      }
      if (waTemplateVariables(String(item.text ?? '')).length) {
        return 'Tiene una variable en el encabezado, que las campañas aún no envían.';
      }
    } else if (type === 'BUTTONS') {
      for (const button of Array.isArray(item.buttons) ? item.buttons : []) {
        const kind = String(button?.type ?? '').toUpperCase();
        if (kind === 'URL' && waTemplateVariables(String(button.url ?? '')).length) {
          return 'Tiene un botón con enlace dinámico, que las campañas aún no envían.';
        }
        if (kind === 'COPY_CODE') {
          return 'Tiene un botón «Copiar código», que las campañas aún no envían.';
        }
        if (!['QUICK_REPLY', 'URL', 'PHONE_NUMBER'].includes(kind)) {
          return 'Tiene botones que las campañas aún no envían.';
        }
      }
    } else if (type !== 'BODY' && type !== 'FOOTER') {
      return 'Usa un formato que las campañas aún no envían (carrusel u oferta por tiempo limitado).';
    }
  }
  return null;
}

/** Meta rejection codes in plain Spanish; unknown codes are shown as they come. */
const WA_TEMPLATE_REJECTION_LABEL: Record<string, string> = {
  ABUSIVE_CONTENT: 'Meta consideró el contenido abusivo o contrario a sus políticas.',
  INCORRECT_CATEGORY: 'La categoría elegida no corresponde al contenido.',
  INVALID_FORMAT: 'El formato no es válido (revisa variables, ejemplos y botones).',
  SCAM: 'Meta lo consideró un posible fraude.',
  TAG_CONTENT_MISMATCH: 'El contenido no corresponde a la categoría o al idioma elegidos.',
  PROMOTIONAL: 'Tiene contenido promocional en una categoría que no lo admite.',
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

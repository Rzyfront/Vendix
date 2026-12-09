import { buildEmailVariableCatalog, catalogKeys } from '../templates/variables/message-variables.catalog';
import { findInvalidEmailVariables, markLegacyIssues } from '../templates/variables/template-variables.validator';
import {
  VEX_EMAIL_DESIGN_MAX_BYTES,
  VexEmailDesignIssue,
  VexVariableIssueRef,
} from './email-vex-design.types';

/** Componentes MJML que Vex puede usar. */
export const ALLOWED_MJML_TAGS: ReadonlySet<string> = new Set([
  'mjml',
  'mj-head',
  'mj-attributes',
  'mj-all',
  'mj-class',
  'mj-style',
  'mj-preview',
  'mj-title',
  'mj-font',
  'mj-body',
  'mj-section',
  'mj-column',
  'mj-group',
  'mj-text',
  'mj-image',
  'mj-button',
  'mj-divider',
  'mj-spacer',
  'mj-social',
  'mj-social-element',
  'mj-hero',
  'mj-wrapper',
  'mj-table',
  'mj-navbar',
  'mj-navbar-link',
]);

/** HTML inocuo permitido dentro de `mj-text`, `mj-table` y `mj-button`. */
const ALLOWED_HTML_TAGS: ReadonlySet<string> = new Set([
  'a', 'b', 'strong', 'i', 'em', 'u', 's', 'br', 'p', 'span', 'div', 'small',
  'sub', 'sup', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'hr', 'center',
  'blockquote', 'font',
]);

/**
 * Variables válidas: el catálogo único de correo (QUI-1199 S7), el mismo que
 * valida «Guardar» (`customer.first_name`, `store.logo_url`…).
 */
export const EMAIL_TOKEN_KEYS: readonly string[] = [...catalogKeys(buildEmailVariableCatalog())];

const MAX_SUBJECT = 200;

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) =>
      String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)),
    )
    .replace(/&#(\d+);?/g, (_m, dec: string) =>
      String.fromCodePoint(Math.min(parseInt(dec, 10), 0x10ffff)),
    )
    .replace(/&colon;/gi, ':')
    .replace(/&tab;|&newline;/gi, '');
}

/**
 * Valida el MJML que propone Vex. Devuelve la lista de problemas (vacía si el
 * documento es aceptable). Es deliberadamente más estricto que el editor
 * manual: la lista blanca de etiquetas y los esquemas de URL no se negocian.
 *
 * `baseline` are the variable problems the STORED template already had (read
 * server-side, never from the client draft): like Guardar, the same variable
 * with the same problem does not block, only new ones do.
 */
export function validateEmailMjml(
  mjml: unknown,
  subject?: unknown,
  baseline?: readonly VexVariableIssueRef[],
): VexEmailDesignIssue[] {
  const issues: VexEmailDesignIssue[] = [];
  const add = (code: string, message: string) => issues.push({ code, message });

  if (typeof mjml !== 'string' || !mjml.trim()) {
    return [{ code: 'MJML_EMPTY', message: 'Envía el documento MJML completo en «mjml».' }];
  }
  if (Buffer.byteLength(mjml, 'utf8') > VEX_EMAIL_DESIGN_MAX_BYTES) {
    return [
      {
        code: 'MJML_TOO_LARGE',
        message: `El documento supera el máximo de ${VEX_EMAIL_DESIGN_MAX_BYTES / 1024} KB.`,
      },
    ];
  }

  const doc = mjml.trim();
  if (!/^(?:<!--[\s\S]*?-->\s*)*<mjml[\s>]/i.test(doc) || !/<\/mjml>\s*$/i.test(doc)) {
    add('MJML_ROOT', 'El documento debe empezar con <mjml> y terminar con </mjml>.');
  }
  if (!/<mj-body[\s>]/i.test(doc)) {
    add('MJML_NO_BODY', 'El documento debe contener <mj-body>.');
  }

  const disallowed = new Set<string>();
  for (const match of doc.matchAll(/<\/?\s*([a-zA-Z][\w:-]*)/g)) {
    const tag = match[1].toLowerCase();
    if (ALLOWED_MJML_TAGS.has(tag) || ALLOWED_HTML_TAGS.has(tag)) continue;
    disallowed.add(tag);
  }
  for (const tag of disallowed) {
    add(
      'TAG_NOT_ALLOWED',
      `La etiqueta <${tag}> no está permitida (nunca mj-raw, script ni iframe). Usa solo componentes MJML de la lista permitida.`,
    );
  }

  if (/[\s/"']on[a-z]+\s*=/i.test(doc)) {
    add('ATTR_EVENT_HANDLER', 'Los atributos de eventos (onclick, onload…) no están permitidos.');
  }

  const normalized = decodeEntities(doc).replace(/[\u0000- \u007f-\u009f]+/g, '');
  if (/(?:javascript|vbscript|livescript):/i.test(normalized)) {
    add('URL_SCHEME', 'Las URL con javascript: o vbscript: no están permitidas.');
  }
  if (/data:(?:text\/html|application|image\/svg)/i.test(normalized)) {
    add('URL_SCHEME', 'Las URL data: con HTML, aplicaciones o SVG no están permitidas.');
  }
  if (/@import|expression\(|url\(\s*["']?\s*(?:javascript|data:text)/i.test(normalized)) {
    add('CSS_FORBIDDEN', 'En mj-style no se permite @import, expression() ni url(javascript:).');
  }

  // QUI-1199 (S7): la misma regla de variables que el guardado de la
  // plantilla (`findInvalidEmailVariables`): lo que Vex propone siempre se
  // puede guardar.
  const foundVariables = findInvalidEmailVariables([
    { field: 'mjml', text: doc },
    { field: 'subject', text: typeof subject === 'string' ? subject : '' },
  ]);
  const variableIssues = (
    baseline?.length
      ? markLegacyIssues(
          foundVariables,
          baseline.map((item) => ({ ...item, field: '', index: 0, line: 1, column: 1 })),
        )
      : foundVariables
  ).filter((item) => !item.legacy);
  if (variableIssues.length) {
    const invalid = [...new Set(variableIssues.map((item) => (item.key.startsWith('{{') ? item.key : `{{${item.key}}}`)))];
    const reasons = [...new Set(variableIssues.map((item) => item.message))];
    add(
      'TOKEN_INVALID',
      `Variables no válidas: ${invalid.join(', ')}. ${reasons.join(' ')} Usa solo: ${EMAIL_TOKEN_KEYS.map((k) => `{{${k}}}`).join(', ')}.`,
    );
  }

  if (subject !== undefined) {
    if (typeof subject !== 'string') {
      add('SUBJECT_INVALID', 'El asunto debe ser texto.');
    } else if (subject.length > MAX_SUBJECT || /[\r\n]/.test(subject)) {
      add('SUBJECT_INVALID', `El asunto debe ser una sola línea de máximo ${MAX_SUBJECT} caracteres.`);
    }
  }

  return issues;
}

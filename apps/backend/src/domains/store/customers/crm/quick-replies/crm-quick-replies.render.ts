/**
 * QUI-1218 · Variables of a quick reply. The body keeps them as `{{name}}`;
 * the inbox inserts the text with the data of the open conversation.
 */
export const CRM_QUICK_REPLY_VARIABLES = [
  { key: 'cliente', label: 'Nombre del cliente' },
  { key: 'tienda', label: 'Nombre de la tienda' },
  { key: 'ultimo_pedido', label: 'Número del último pedido' },
] as const;

export type CrmQuickReplyVariable =
  (typeof CRM_QUICK_REPLY_VARIABLES)[number]['key'];

export type CrmQuickReplyValues = Partial<
  Record<CrmQuickReplyVariable, string | null | undefined>
>;

const VARIABLE_PATTERN = /\{\{\s*([a-z_]+)\s*\}\}/gi;
const KNOWN = new Set<string>(CRM_QUICK_REPLY_VARIABLES.map((v) => v.key));

/** Marks where a variable without data was; never part of a stored body. */
const EMPTY = '\u0000';

/**
 * Replaces the known variables. A variable without data becomes empty and only
 * the spaces around it are cleaned, so «Hola {{cliente}}, …» reads «Hola, …»
 * and never shows the placeholder. The rest of the store's text (indentation,
 * double spaces, «Precio : 5») is left exactly as written. Unknown `{{…}}`
 * are left as written (they are not ours).
 */
export function renderQuickReply(
  body: string,
  values: CrmQuickReplyValues,
): string {
  const replaced = body
    .replace(/\u0000/g, '')
    .replace(VARIABLE_PATTERN, (match, raw: string) => {
      const key = raw.toLowerCase();
      if (!KNOWN.has(key)) return match;
      const value = values[key as CrmQuickReplyVariable];
      const text = value == null ? '' : String(value).trim();
      return text || EMPTY;
    });
  return replaced
    .split('\n')
    .map((line) =>
      line
        // Consecutive empty variables count as one.
        .replace(/\u0000(?:[ \t]*\u0000)+/g, EMPTY)
        // Before punctuation: «Hola {{cliente}}, …» → «Hola, …».
        .replace(/[ \t]*\u0000[ \t]*(?=[,.;:!?])/g, '')
        // At the start or end of the line: no dangling space.
        .replace(/^([ \t]*)\u0000[ \t]*/, '$1')
        .replace(/[ \t]*\u0000[ \t]*$/, '')
        // Between words: a single space where the variable was.
        .replace(/[ \t]+\u0000[ \t]+/g, ' ')
        .replace(/\u0000/g, ''),
    )
    .join('\n')
    .trim();
}

/** Shortcuts are stored without the leading `/` and in lowercase. */
export function normalizeShortcut(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

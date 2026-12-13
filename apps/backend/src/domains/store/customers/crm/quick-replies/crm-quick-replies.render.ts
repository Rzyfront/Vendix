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

/**
 * Replaces the known variables. A variable without data becomes empty and the
 * spaces it leaves are collapsed, so «Hola {{cliente}}, …» never shows the
 * placeholder. Unknown `{{…}}` are left as written (they are not ours).
 */
export function renderQuickReply(
  body: string,
  values: CrmQuickReplyValues,
): string {
  const replaced = body.replace(VARIABLE_PATTERN, (match, raw: string) => {
    const key = raw.toLowerCase();
    if (!KNOWN.has(key)) return match;
    const value = values[key as CrmQuickReplyVariable];
    return value == null ? '' : String(value).trim();
  });
  return replaced
    .split('\n')
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/[ \t]+([,.;:!?])/g, '$1')
        .replace(/[ \t]+$/g, ''),
    )
    .join('\n')
    .trim();
}

/** Shortcuts are stored without the leading `/` and in lowercase. */
export function normalizeShortcut(raw: string): string {
  return raw.trim().replace(/^\/+/, '').toLowerCase();
}

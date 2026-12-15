import {
  WORKFLOW_SECRET_INPUTS,
  WORKFLOW_TOKEN_PATTERN,
  WorkflowTokenContext,
  WorkflowVendixActionName,
  resolveTokens,
} from '@common/workflows/contract';

/** A `{{secrets.NAME}}` token written by the designer (split keeps the name). */
const DESIGNER_SECRET = /\{\{\s*secrets\.([A-Z][A-Z0-9_]{0,59})\s*\}\}/;
/** Opening of anything that reads as a secret token. */
const SECRET_OPENING = /\{\{(?=\s*secrets\.)/g;
const BROKEN_BRACES = '{\u200b{';

/**
 * Resolves the `map` of an action that may carry secrets (`vendix.http.request`,
 * `vendix.webhook.send`) against the instance data for the outbox (or against
 * sample data for "Probar esta acción").
 *
 * - `{{secrets.NAME}}` survives untouched in the inputs that may carry it
 *   (`WORKFLOW_SECRET_INPUTS`): it is replaced only when the call runs, so no
 *   secret value ever reaches the outbox, the history or the timeline.
 * - A resolved `{{fields.*}}` / `{{instance.*}}` value can never inject a
 *   secret token (its braces are broken, also when two values next to each
 *   other would form one) nor a new header line (CR/LF are replaced by spaces
 *   in `headers`).
 */
export function resolveHttpActionMap(
  map: Record<string, unknown> | undefined,
  ctx: WorkflowTokenContext,
  action: WorkflowVendixActionName = 'vendix.http.request',
): Record<string, string> {
  const secretInputs = WORKFLOW_SECRET_INPUTS[action] ?? [];
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map ?? {})) {
    if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = String(value);
      continue;
    }
    if (typeof value !== 'string') continue;
    if (!secretInputs.includes(key)) {
      out[key] = resolveTokens(value, ctx);
      continue;
    }
    // Odd parts are the names of the designer's own secrets; the rest is text.
    out[key] = value
      .split(DESIGNER_SECRET)
      .map((part, i) => (i % 2 === 1 ? `{{secrets.${part}}}` : resolveText(part, key, ctx)))
      .join('');
  }
  return out;
}

function resolveText(text: string, key: string, ctx: WorkflowTokenContext): string {
  return text
    .replace(new RegExp(WORKFLOW_TOKEN_PATTERN.source, 'g'), (token: string) => {
      const resolved = resolveTokens(token, ctx).replace(/\{\{/g, BROKEN_BRACES);
      return key === 'headers' ? resolved.replace(/[\r\n]+/g, ' ') : resolved;
    })
    .replace(SECRET_OPENING, BROKEN_BRACES);
}

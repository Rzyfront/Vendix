import type { CrmQuickReply } from './crm-inbox.interface';

/**
 * QUI-1218 · «/» in the composer. The token being typed at the end of the
 * draft (`/env`, at the start or after a space or line break) opens the list;
 * null when the draft does not end in one.
 */
export interface SlashToken {
  /** Text after the `/`, as typed. */
  query: string;
  /** Index of the `/` in the draft. */
  start: number;
}

const SLASH_TOKEN = /(^|\s)\/([^\s/]*)$/;

export function slashToken(draft: string): SlashToken | null {
  const match = SLASH_TOKEN.exec(draft);
  if (!match) return null;
  return { query: match[2], start: match.index + match[1].length };
}

export function fold(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

/** Active replies whose shortcut, title or category contain the query (no accents). */
export function filterQuickReplies(
  replies: CrmQuickReply[],
  query: string,
): CrmQuickReply[] {
  const q = fold(query.trim());
  const active = replies.filter((reply) => reply.is_active);
  if (!q) return active;
  return active.filter(
    (reply) =>
      fold(reply.shortcut).includes(q) ||
      fold(reply.title).includes(q) ||
      fold(reply.category).includes(q),
  );
}

/** Replaces the `/token` at the end of the draft with the rendered reply. */
export function insertQuickReply(
  draft: string,
  token: SlashToken,
  text: string,
): string {
  return `${draft.slice(0, token.start)}${text}`;
}

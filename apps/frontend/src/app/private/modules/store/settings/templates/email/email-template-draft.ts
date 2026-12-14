/**
 * QUI-1222 S10 · Automatic draft of the email editor.
 *
 * While there are unsaved changes the editor keeps a copy in this browser
 * (`localStorage`), per store, user and template, so closing the tab or a
 * lost connection does not lose the work: the next time the template opens,
 * the editor offers «Recuperar borrador». Saving the template removes it.
 * The draft never reaches the server: it is not a version and sends nothing.
 * A draft older than `EMAIL_DRAFT_MAX_AGE_DAYS` is dropped when read (r1 H9).
 */

export interface EmailTemplateDraft {
  v: 1;
  name: string;
  subject: string;
  preheader: string;
  /** Blocks of the visual design; null for a template edited as HTML. */
  mjml: string | null;
  html: string;
  /** ISO date of the last automatic save. */
  saved_at: string;
}

export const EMAIL_DRAFT_DEBOUNCE_MS = 1500;
/** Days a draft is kept in the browser before it is dropped. */
export const EMAIL_DRAFT_MAX_AGE_DAYS = 30;
const KEY_PREFIX = 'vx:email-template-draft';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One draft per store, user and template (`new` for a template not saved
 * yet). Null while the store or the user is unknown: a shared `0` would mix
 * the drafts of different stores (r1 H9).
 */
export function emailDraftKey(
  storeId: number | string | null | undefined,
  userId: number | string | null | undefined,
  templateId: number | null,
): string | null {
  if (storeId === null || storeId === undefined || storeId === '' || userId === null || userId === undefined || userId === '') {
    return null;
  }
  return `${KEY_PREFIX}:${storeId}:${userId}:${templateId ?? 'new'}`;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    // Private mode or blocked storage: the editor works without drafts.
    return null;
  }
}

export function readEmailDraft(key: string, now: number = Date.now()): EmailTemplateDraft | null {
  const raw = storage()?.getItem(key);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<EmailTemplateDraft>;
    const valid =
      value?.v === 1 &&
      typeof value.name === 'string' &&
      typeof value.subject === 'string' &&
      typeof value.preheader === 'string' &&
      (value.mjml === null || typeof value.mjml === 'string') &&
      typeof value.html === 'string' &&
      typeof value.saved_at === 'string';
    if (!valid) return null;
    const savedAt = new Date(value.saved_at as string).getTime();
    if (Number.isNaN(savedAt) || now - savedAt > EMAIL_DRAFT_MAX_AGE_DAYS * DAY_MS) {
      clearEmailDraft(key);
      return null;
    }
    return value as EmailTemplateDraft;
  } catch {
    return null;
  }
}

/** False when the browser refused it (storage full or blocked). */
export function writeEmailDraft(key: string, draft: EmailTemplateDraft): boolean {
  try {
    const store = storage();
    if (!store) return false;
    store.setItem(key, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

export function clearEmailDraft(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Nothing to clean when the storage is blocked.
  }
}

/** Same content as what the editor has open: offering it would change nothing. */
export function sameEmailDraftContent(
  draft: EmailTemplateDraft,
  current: Pick<EmailTemplateDraft, 'name' | 'subject' | 'preheader' | 'mjml' | 'html'>,
): boolean {
  return (
    draft.name === current.name &&
    draft.subject === current.subject &&
    draft.preheader === current.preheader &&
    (draft.mjml ?? '') === (current.mjml ?? '') &&
    (draft.mjml ? true : draft.html === current.html)
  );
}

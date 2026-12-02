/**
 * Plan terms and conditions (PR A planes).
 *
 * A plan's terms are free text. Blank text means "no terms": checkout asks for
 * nothing. Every change of the text bumps `terms_version` by one so each
 * acceptance records exactly which version the buyer agreed to.
 */

/** Blank or missing text is stored as NULL ("no terms"). */
export function normalizeTermsText(text: string | null | undefined): string | null {
  if (text == null) return null;
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Terms columns for a plan update. `undefined` text keeps the stored terms and
 * version (returns `{}`); an unchanged text keeps the version; a different
 * text (including clearing it) bumps the version by one.
 */
export function resolveTermsUpdate(
  existing: { terms_text: string | null; terms_version: number },
  nextText: string | null | undefined,
): { terms_text?: string | null; terms_version?: number } {
  if (nextText === undefined) return {};
  const normalized = normalizeTermsText(nextText);
  const current = normalizeTermsText(existing.terms_text);
  if (normalized === current) return {};
  return {
    terms_text: normalized,
    terms_version: (existing.terms_version ?? 0) + 1,
  };
}

/** Terms columns for a new plan: version 1 when it has text, 0 otherwise. */
export function resolveTermsCreate(text: string | null | undefined): {
  terms_text: string | null;
  terms_version: number;
} {
  const normalized = normalizeTermsText(text);
  return { terms_text: normalized, terms_version: normalized ? 1 : 0 };
}

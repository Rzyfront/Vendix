/** Canonical representation for identity emails, including non-HTTP callers. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Match legacy mixed-case records as well as newly normalized emails. */
export function emailEquals(email: string) {
  // PostgreSQL implements Prisma's insensitive equality with ILIKE. Email
  // characters such as '_' and '%' must stay literal, never act as wildcards.
  const literalEmail = escapeLikePattern(normalizeEmail(email));
  return { equals: literalEmail, mode: 'insensitive' as const };
}

/**
 * Escapes the ILIKE wildcards (`%`, `_`) and the escape character (`\\`) so
 * Prisma's `contains` / `equals` with `mode: 'insensitive'` match the text
 * literally (r9 H7).
 */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

/** Characters of a search text that are not ILIKE wildcards (r9 H7). */
export function literalSearchLength(text: string): number {
  return text.replace(/[%_\\\s]/g, '').length;
}

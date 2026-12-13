/** QUI-1198: address helpers shared by the outbound email log. */

/** Same max length as `crm_conversations.contact_address`. */
export const CONTACT_ADDRESS_MAX_LENGTH = 160;

const EMAIL_PATTERN = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

/**
 * Splits a `to` header value into normalized addresses (lowercase, no
 * spaces, display names removed), deduplicated, in order.
 */
export function parseRecipientAddresses(to: string): string[] {
  if (typeof to !== 'string') return [];
  const seen = new Set<string>();
  for (const part of to.split(/[,;]/)) {
    const angle = part.match(/<([^>]+)>/);
    const address = (angle ? angle[1] : part).replace(/\s+/g, '').toLowerCase();
    if (address) seen.add(address);
  }
  return [...seen];
}

export function isValidEmailAddress(address: string): boolean {
  return EMAIL_PATTERN.test(address);
}

/** `juan.perez@x.co` -> `ju***@x.co`; logs never carry a full address. */
export function maskEmail(address: string): string {
  if (typeof address !== 'string') return '***';
  const at = address.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${address.slice(0, Math.min(2, at))}***${address.slice(at)}`;
}

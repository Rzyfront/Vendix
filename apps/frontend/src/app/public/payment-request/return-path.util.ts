/**
 * QUI-1063 — where the store's payment page (`/pagar/<token>`) may send the
 * customer back ("Ver mi reserva"). Only relative routes of the same
 * storefront from a short allow-list: never an absolute URL, `//host`, a
 * backslash or a scheme, so the page cannot become an open redirect.
 */
const RETURN_PATH_PATTERNS: readonly RegExp[] = [
  // The traveler's hotel reservation status (H6.6).
  /^\/hotel\/reserva\/\d{1,10}$/,
];

/** Query param of the payment page that carries the return path. */
export const RETURN_PATH_PARAM = 'volver';

/** The return path when it is allowed, else null. */
export function safeReturnPath(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const path = value.trim();
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  return RETURN_PATH_PATTERNS.some((pattern) => pattern.test(path)) ? path : null;
}

/** `/pagar/<token>?volver=<path>` (the path only when it is allowed). */
export function paymentPageUrl(paymentPath: string, returnPath: string | null | undefined): string {
  const back = safeReturnPath(returnPath);
  return back ? `${paymentPath}?${RETURN_PATH_PARAM}=${encodeURIComponent(back)}` : paymentPath;
}

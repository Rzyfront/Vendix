/**
 * Aliado de Vendix Factura API (S14, K1, K2): la organización `API_PARTNER`
 * y sus comercios quedan fuera de todas las apps de Vendix salvo la app del
 * aliado (`API_PARTNER_ADMIN`). Literales de string a propósito: el enum se
 * agrega en el schema, y esta regla se evalúa igual con o sin el cliente
 * Prisma regenerado.
 */
export const API_PARTNER_ACCOUNT_TYPE = 'API_PARTNER';
export const API_PARTNER_APP_TYPE = 'API_PARTNER_ADMIN';

/** Apps de Vendix a las que una cuenta aliada NO entra. */
export const API_PARTNER_BLOCKED_APP_TYPES: readonly string[] = [
  'STORE_ADMIN',
  'ORG_ADMIN',
  'STORE_DELIVERY',
];

export const API_PARTNER_STORE_BLOCKED_MESSAGE =
  'Este comercio se administra desde el panel de aliado';
export const API_PARTNER_APP_ONLY_MESSAGE =
  'Esta app es solo para aliados de Vendix Factura API';

export function isApiPartnerOrg(
  org: { account_type?: string | null } | null | undefined,
): boolean {
  return org?.account_type === API_PARTNER_ACCOUNT_TYPE;
}

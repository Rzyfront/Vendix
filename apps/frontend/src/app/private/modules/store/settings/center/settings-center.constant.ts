/** Home of the new Configuración; each section is a segment under it. */
export const SETTINGS_CENTER_ROUTE = '/admin/configuracion';

/** Vendix Print: Plantillas → Impresoras. */
export const PRINTERS_ROUTE = `${SETTINGS_CENTER_ROUTE}/plantillas/impresoras`;

/**
 * QUI-1228 (P10) · Whether `url` is the screen of `route`, also when `route` is an
 * old address of Configuración, which opens in its new place without a notice.
 */
export function arrivedAt(route: string, url: string): boolean {
  return (
    url.startsWith(route) ||
    (route.startsWith('/admin/settings') && url.startsWith(SETTINGS_CENTER_ROUTE))
  );
}

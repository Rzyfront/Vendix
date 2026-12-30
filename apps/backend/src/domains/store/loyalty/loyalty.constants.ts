/** QUI-1492 — tarjeta de fidelidad. */

/** Interruptores de Vendix en `platform_settings`. Sin fila, apagada. */
export const LOYALTY_PLATFORM_SETTINGS_KEY = 'loyalty';

export const LOYALTY_PERMISSION_PREFIX = 'store:loyalty:';
export const LOYALTY_ADMIN_PERMISSION = 'superadmin:loyalty:manage';

export const LOYALTY_READ_PERMISSION = 'store:loyalty:read';
export const LOYALTY_ADJUST_PERMISSION = 'store:loyalty:adjust';
export const LOYALTY_MANAGE_PERMISSION = 'store:loyalty:manage';

/** Página de la tarjeta en la tienda en línea; es la que lleva el QR propio. */
export const LOYALTY_PUBLIC_PATH = '/fidelidad';

/** Sellos que se pueden corregir a mano de una vez. */
export const LOYALTY_MAX_ADJUSTMENT = 3;
export const LOYALTY_MIN_REASON = 10;

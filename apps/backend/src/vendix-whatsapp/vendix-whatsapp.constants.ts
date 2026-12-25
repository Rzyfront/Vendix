/**
 * QUI-1380 — WhatsApp propio de Vendix: un número de Vendix para las personas
 * que trabajan en una tienda. No comparte número, entrada, cola, tablas ni
 * llaves con el WhatsApp de las tiendas (`social_channels`, `crm-inbound`), y
 * nunca se usa uno como reemplazo del otro.
 */
export const VENDIX_WHATSAPP_SETTINGS_KEY = 'vendix_whatsapp:channel';
export const VENDIX_WHATSAPP_INBOUND_QUEUE = 'vendix-whatsapp-inbound';

export const VENDIX_WHATSAPP_DEFAULT_GRAPH_VERSION = 'v23.0';
/** Mensajes al mes por tienda mientras el súper administrador no fije otro. */
export const VENDIX_WHATSAPP_DEFAULT_MONTHLY_LIMIT = 1000;
/** Aviso «utility» para Colombia desde el 1-ene-2027, en dólares. */
export const VENDIX_WHATSAPP_DEFAULT_PRICE = 0.002;

export const LINK_CODE_TTL_MINUTES = 10;
export const LINK_CODES_PER_HOUR = 5;
export const PASSWORD_ATTEMPTS = 5;
export const PASSWORD_WINDOW_SECONDS = 15 * 60;
/** Códigos que no sirven, por celular y hora, antes de dejar de responder. */
export const INVALID_CODES_PER_HOUR = 5;
/** Tras conectar, CANCELAR en el chat todavía desconecta el celular. */
export const LINK_CANCEL_HOURS = 24;
/** Sin uso durante este tiempo se pide conectar otra vez (número reasignado). */
export const LINK_STALE_DAYS = 180;
/** Vida de los botones de un mensaje. */
export const BUTTON_LINK_TTL_DAYS = 7;

export const MY_NOTIFICATIONS_PATH = '/admin/my-notifications';

/**
 * Texto que la persona acepta. Cambiarlo exige una versión nueva: la prueba
 * guarda el texto y la versión (Ley 1581 de 2012, Decreto 1377 de 2013).
 */
export const CONSENT_VERSION = '2026-12-24';
export const CONSENT_TEXT =
  'Autorizo a Vendix a enviarme por WhatsApp los avisos de mis tiendas que yo elija y a tratar mi número de celular solo para ese fin. Los mensajes viajan por WhatsApp, un servicio de Meta fuera de Colombia. Puedo dejar de recibirlos cuando quiera: escribo BAJA en el chat o los apago en Mis notificaciones.';

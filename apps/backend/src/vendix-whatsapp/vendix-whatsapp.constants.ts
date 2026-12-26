/**
 * QUI-1380 — WhatsApp propio de Vendix: un número de Vendix para las personas
 * que trabajan en una tienda. No comparte número, entrada, cola, tablas ni
 * llaves con el WhatsApp de las tiendas (`social_channels`, `crm-inbound`), y
 * nunca se usa uno como reemplazo del otro.
 */
export const VENDIX_WHATSAPP_SETTINGS_KEY = 'vendix_whatsapp:channel';
export const VENDIX_WHATSAPP_INBOUND_QUEUE = 'vendix-whatsapp-inbound';
/** Consultas: aparte, para que una respuesta de Vex no demore BAJA ni ALTA. */
export const VENDIX_WHATSAPP_ASSISTANT_QUEUE = 'vendix-whatsapp-assistant';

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
/** Preguntas por persona y hora antes de pedirle que espere. */
export const ASSISTANT_QUESTIONS_PER_HOUR = 60;
/** Vida de un cambio propuesto por el chat. */
export const APPROVAL_TTL_MINUTES = 10;
/** Un cambio que esperaba su valor y venció hace menos de una hora: después, un número suelto ya es otra cosa. */
export const expiredAmount = (now: Date) => ({
  status: 'awaiting_amount' as const,
  expires_at: { lte: now, gt: new Date(now.getTime() - 3_600_000) },
});
/** Valores mal escritos antes de descartar el cambio. */
export const APPROVAL_AMOUNT_ATTEMPTS = 3;
/** Persona de soporte de Vendix: el mismo número que publica la web. */
export const VENDIX_SUPPORT_WHATSAPP_URL = 'https://wa.me/573234668500';
/** Vida de los botones de un mensaje. */
export const BUTTON_LINK_TTL_DAYS = 7;

export const MY_NOTIFICATIONS_PATH = '/admin/my-notifications';

/**
 * Texto que la persona acepta. Cambiarlo exige una versión nueva: la prueba
 * guarda el texto y la versión (Ley 1581 de 2012, Decreto 1377 de 2013).
 */
export const CONSENT_VERSION = '2026-12-24.3';
export const CONSENT_TEXT =
  'Autorizo a Vendix a enviarme por WhatsApp los avisos de mis tiendas que yo elija y las respuestas a lo que yo pregunte o apruebe por el chat, y a tratar mi número de celular solo para eso. Los mensajes viajan por WhatsApp, un servicio de Meta fuera de Colombia. Puedo dejar de recibirlos cuando quiera: escribo BAJA en el chat o los apago en Mis notificaciones.';

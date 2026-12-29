/**
 * QUI-1337 · Why a WhatsApp message failed and what to do, in Spanish. Meta's
 * own text is in English and stays in `error_message` for support.
 */
const RETRY_TEMPLATE = 'Vuelve a enviarla eligiéndola de la lista de plantillas.';
const RECONNECT = 'Pide a quien administra la tienda que vuelva a conectar WhatsApp.';
const TOO_MANY = 'WhatsApp recibió demasiados mensajes seguidos. Espera unos minutos y vuelve a enviarlo.';
/** The message may have arrived: Meta never answered. */
export const WHATSAPP_UNCONFIRMED =
  'WhatsApp no confirmó si lo recibió. Pregúntale al cliente si le llegó antes de volver a enviarlo.';
const TEMPORARY = 'WhatsApp tuvo una falla temporal. Vuelve a enviarlo en unos minutos.';

/** https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes */
const BY_META_CODE: Record<string, string> = {
  '130472': 'WhatsApp decidió no entregar este mensaje de marketing a este cliente. Escríbele cuando te responda.',
  '131026':
    'No se pudo entregar a este número. Confirma con el cliente que tenga WhatsApp activo y actualizado.',
  '131031': `Meta bloqueó la cuenta de WhatsApp de la tienda. Pide a quien la administra que la revise en Meta.`,
  '131042':
    'Meta tiene un problema con el pago de la cuenta de WhatsApp. Pide a quien la administra que revise el método de pago en Meta.',
  '131047':
    'Pasaron más de 24 horas desde el último mensaje del cliente. Envíale una plantilla aprobada.',
  '131049':
    'WhatsApp no lo entregó para no llenar al cliente de mensajes de marketing. Intenta otro día o espera a que te escriba.',
  '131050': 'El cliente pidió no recibir mensajes de marketing. Espera a que te escriba.',
  '131053': 'WhatsApp no pudo abrir el archivo del mensaje. Revisa la imagen, el video o el documento.',
  '132000': `Los datos no coinciden con las variables de la plantilla. ${RETRY_TEMPLATE}`,
  '132001': `WhatsApp no encontró esa plantilla aprobada en ese idioma. ${RETRY_TEMPLATE} Si no aparece, revisa su estado en Plantillas.`,
  '132005': 'El mensaje quedó demasiado largo con los datos que escribiste. Acórtalos y vuelve a enviarlo.',
  '132007': 'La plantilla incumple las políticas de WhatsApp. Usa otra o corrígela en Plantillas.',
  '132012': `Un dato no tiene el formato que pide la plantilla. ${RETRY_TEMPLATE}`,
  '132015': 'WhatsApp pausó esta plantilla por baja calidad. Usa otra mientras la reactiva.',
  '132016': 'WhatsApp deshabilitó esta plantilla por baja calidad. Usa otra.',
};

/** Normalized codes (`MessagingErrorCode`) and the ones Vendix writes itself. */
const BY_ERROR_CODE: Record<string, string> = {
  RATE_LIMITED: TOO_MANY,
  PROVIDER_ERROR: TEMPORARY,
  INVALID_RECIPIENT: BY_META_CODE['131026'],
  WINDOW_CLOSED: BY_META_CODE['131047'],
  OPTED_OUT: BY_META_CODE['131050'],
  AUTH: `La conexión de WhatsApp de la tienda venció. ${RECONNECT}`,
  CHANNEL_NOT_CONFIGURED: `WhatsApp no está conectado en la tienda. ${RECONNECT}`,
  TEMPLATE_INVALID: `WhatsApp no aceptó la plantilla. ${RETRY_TEMPLATE}`,
  INVALID_REQUEST: 'WhatsApp no aceptó el contenido del mensaje. Revísalo y vuelve a enviarlo.',
  TIMEOUT: WHATSAPP_UNCONFIRMED,
  ENQUEUE_FAILED: 'El mensaje no alcanzó a salir. Vuelve a enviarlo.',
};

export function whatsappFailureText(row: {
  status: string;
  error_code: string | null;
  error_message: string | null;
}): string | null {
  if (row.status !== 'failed') return null;
  const metaCode = /^\[(\d+)\]/.exec(row.error_message ?? '')?.[1];
  const known = (metaCode && BY_META_CODE[metaCode]) || BY_ERROR_CODE[row.error_code ?? ''];
  if (known) return known;
  if (metaCode) {
    return `WhatsApp no entregó el mensaje (código ${metaCode}). Vuelve a enviarlo; si falla otra vez, avisa a soporte con ese código.`;
  }
  if (!row.error_code || row.error_code === 'UNKNOWN') return BY_ERROR_CODE.TIMEOUT;
  // Reasons Vendix writes itself (a cancelled campaign...) are already in Spanish.
  return row.error_message;
}

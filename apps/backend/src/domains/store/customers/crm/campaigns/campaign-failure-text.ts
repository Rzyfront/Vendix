import {
  DELIVERY_REASON_TEXT,
  deliveryReasonText,
  type DeliveryReasonCode,
} from '../../../../../email/outbound-log/delivery-reason';
import { WHATSAPP_UNCONFIRMED, whatsappFailureText } from '../conversations/whatsapp-failure-text';
import { isUnconfirmedProviderError } from './campaign-retry';
import type { CampaignChannel } from './crm-campaign-audience';

/** QUI-1482 · Why a campaign never started, by the reason its audit row keeps. */
const CAMPAIGN_FAILURES: Record<string, string> = {
  crm_campaign_no_recipients:
    'Cuando iba a salir ya no quedaba nadie a quien enviarle: los clientes se dieron de baja o salieron de los segmentos.',
  crm_campaign_too_many_recipients:
    'Cuando iba a salir, los segmentos superaban el máximo de destinatarios por envío.',
  crm_campaign_cost_drift:
    'Cuando iba a salir costaba bastante más de lo que confirmaste, porque los segmentos crecieron. No se envió nada.',
  crm_campaign_prize_drift:
    'Cuando iba a salir, los premios les llegaban a más personas o costaban más de lo que confirmaste. No se entregó nada: revisa los clientes y el costo, y envíala de nuevo.',
  crm_campaign_unsubscribe_unavailable:
    'No se pudo crear el enlace para darse de baja. No se envió nada; avisa a soporte.',
  crm_campaign_template_unavailable:
    'La plantilla dejó de estar aprobada o disponible antes del envío. No se envió nada.',
  crm_campaign_template_media_unavailable:
    'No se pudo abrir la imagen, el video o el documento de la plantilla. No se envió nada.',
  crm_campaign_whatsapp_switch_off:
    '«Enviar este WhatsApp» estaba apagado cuando iba a salir. No se envió nada.',
};

/** Sends closed as «sent» with nobody left, before QUI-1482, kept no audit row with it. */
export const NO_RECIPIENTS_LEFT = CAMPAIGN_FAILURES.crm_campaign_no_recipients;

/** Plain reason of a campaign that failed before sending, or `null` for other audit rows. */
export function campaignFailureText(metadata: unknown): string | null {
  const data = (metadata ?? {}) as { reason?: unknown; detail?: unknown };
  const reason = typeof data.reason === 'string' ? data.reason : '';
  if (reason === 'crm_campaign_invalid') {
    const detail = typeof data.detail === 'string' ? data.detail.trim() : '';
    return `No se envió nada. ${detail || 'La campaña dejó de ser válida antes del envío.'}`;
  }
  return CAMPAIGN_FAILURES[reason] ?? null;
}

/**
 * Why «Reintentar fallidos» could not send again, by the reason a campaign
 * would record. Kept in the message: the inbox shows it as it is.
 */
export const RETRY_FAILURES = {
  crm_campaign_whatsapp_switch_off:
    '«Enviar este WhatsApp» estaba apagado al reintentar. No se volvió a enviar.',
  crm_campaign_template_unavailable:
    'La plantilla ya no estaba aprobada o disponible al reintentar. No se volvió a enviar.',
  crm_campaign_template_media_unavailable:
    'No se pudo abrir la imagen, el video o el documento de la plantilla al reintentar. No se volvió a enviar.',
} as const;

const CONNECT = 'Revísalo en Configuración → Conectores.';

/** SMS and email: normalized codes (`MessagingErrorCode`) and the ones Vendix writes. */
const MESSAGE_FAILURES: Record<string, string> = {
  RATE_LIMITED: 'El proveedor recibió demasiados mensajes seguidos y no lo aceptó.',
  PROVIDER_ERROR: 'El proveedor tuvo una falla temporal y no lo aceptó.',
  OPTED_OUT: 'El cliente se dio de baja y no recibe mensajes de campañas.',
  AUTH: `La conexión del canal venció. ${CONNECT}`,
  CHANNEL_NOT_CONFIGURED: `El canal no está conectado en la tienda. ${CONNECT}`,
  SPEND_LIMIT: 'Se llegó al tope mensual de SMS de la tienda.',
  INVALID_REQUEST: 'El proveedor no aceptó el contenido del mensaje.',
  template_unavailable: 'La plantilla de la campaña ya no estaba disponible.',
  ENQUEUE_FAILED: 'El mensaje no alcanzó a salir.',
  CAMPAIGN_CANCELLED: 'La campaña se canceló antes del envío.',
};
const UNCONFIRMED = 'El proveedor no confirmó si lo recibió. No se reenvió para no repetirlo.';

interface FailureRow {
  error_code: string | null;
  error_message?: string | null;
  status_reason_code?: string | null;
}

/** SMS and email share their codes; only the invalid address reads differently. */
const providerFailure =
  (invalidRecipient: string) =>
  (row: FailureRow): string => {
    const code = row.error_code ?? '';
    if (code === 'INVALID_RECIPIENT') return invalidRecipient;
    return MESSAGE_FAILURES[code] ?? UNCONFIRMED;
  };

const CARD_FAILURES: Record<string, string> = {
  NOTICE_FAILED: 'El beneficio quedó en la tarjeta, pero el aviso no sonó.',
  LOYALTY_OFF: 'La tarjeta de fidelidad estaba apagada en la tienda.',
  BENEFIT_ENDED: 'El beneficio terminó antes de entregarse.',
  CARD_CLOSED: 'La persona ya no tiene la tarjeta activa.',
  CARD_NOT_ELIGIBLE: 'La tarjeta debe sellos o ya entregó su único premio: no se le puede adelantar otro.',
  CHANNEL_NOT_CONFIGURED: 'La tarjeta de fidelidad no está disponible en la tienda.',
};
/** Not the text of the providers: nothing is ever charged here. */
const CARD_UNCONFIRMED = 'No se pudo confirmar si el aviso sonó. No se repitió para no molestar dos veces.';

/** Why the notice of a benefit did not sound, by the reason its campaign message keeps. */
const NOTICE_REASONS: Record<string, string> = {
  notice_ended: 'El beneficio terminó antes de poder avisarle.',
  notice_too_late: 'Pasó mucho tiempo sin poder avisarle.',
  notice_store_limit: 'Ya había recibido los avisos que permites por semana.',
  notice_muted: 'Apagó los avisos de su tarjeta.',
  notice_notices_off: 'Los avisos de la tarjeta están apagados en la tienda.',
  notice_opted_out: 'Se dio de baja de las promociones.',
  notice_no_consent: 'No aceptó promociones.',
  notice_no_wallet: 'No guardó la tarjeta en el celular.',
  notice_unconfirmed_link: 'No terminó de guardar la tarjeta en el celular.',
};

/** The benefit is on the card, but its notice did not sound; `null` when it did or still may. */
export function cardNoticeNote(row: { status: string; status_reason_code: string | null }): string | null {
  if (row.status !== 'sent' || !row.status_reason_code?.startsWith('notice_')) return null;
  return `El aviso no sonó. ${NOTICE_REASONS[row.status_reason_code] ?? 'No había cómo avisarle.'} El beneficio sigue en su tarjeta.`;
}

const FAILURE_OF: Record<CampaignChannel, (row: FailureRow) => string> = {
  whatsapp: (row) =>
    whatsappFailureText({
      status: 'failed',
      error_code: row.error_code,
      error_message: row.error_message ?? null,
    }) || UNCONFIRMED,
  sms: providerFailure('El número de teléfono no es válido o no recibe SMS.'),
  email: providerFailure('La dirección de correo no es válida.'),
  loyalty_card: (row) => CARD_FAILURES[row.error_code ?? ''] ?? CARD_UNCONFIRMED,
};

/** Plain reason of one recipient whose message failed or bounced (QUI-1482). */
export function campaignMessageFailureText(
  channel: string,
  row: FailureRow,
): string {
  if (isUnconfirmedProviderError(row)) return UNCONFIRMED;
  for (const code of [row.status_reason_code, row.error_code]) {
    if (code && Object.prototype.hasOwnProperty.call(DELIVERY_REASON_TEXT, code)) {
      return deliveryReasonText(code as DeliveryReasonCode);
    }
  }
  const code = row.error_code ?? '';
  // These two mean the same on every channel.
  if (code === 'CAMPAIGN_CANCELLED' || code === 'ENQUEUE_FAILED') return MESSAGE_FAILURES[code];
  return (FAILURE_OF[channel as CampaignChannel] ?? FAILURE_OF.sms)(row);
}

/**
 * The message may have left, and been charged, without the provider confirming
 * it. Read from the reason the screen shows, so the cost and the text agree.
 */
export function isUnconfirmedFailure(
  channel: string,
  row: {
    error_code?: string | null;
    error_message?: string | null;
    status_reason_code?: string | null;
  },
): boolean {
  if (row.error_code === 'TIMEOUT' || row.status_reason_code === 'send_unconfirmed') return true;
  const text = campaignMessageFailureText(channel, { ...row, error_code: row.error_code ?? null });
  return text === UNCONFIRMED || text === WHATSAPP_UNCONFIRMED;
}

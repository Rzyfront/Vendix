/**
 * QUI-1198: normalized reasons for an email that failed or bounced, with the
 * plain-language text the store sees in the inbox.
 */
export const DELIVERY_REASON_TEXT = {
  bounce_permanent: 'La dirección de correo no acepta mensajes o no existe.',
  bounce_no_email: 'La dirección de correo no existe.',
  bounce_suppressed:
    'No se envió porque esta dirección rebotó antes y está bloqueada.',
  bounce_mailbox_full: 'El buzón del cliente está lleno.',
  bounce_too_large:
    'El correo es demasiado grande: el proveedor o el buzón del cliente no lo aceptó.',
  bounce_content_rejected:
    'El servidor del cliente rechazó el contenido o el adjunto.',
  bounce_temporary:
    'El servidor del cliente no aceptó el correo por un problema temporal.',
  complaint: 'El cliente marcó el correo como correo no deseado.',
  rejected: 'El proveedor de correo bloqueó el envío por seguridad.',
  rendering_failure: 'No se pudo armar el correo con la plantilla.',
  provider_error: 'No se pudo enviar: el proveedor de correo rechazó o no aceptó el envío.',
  invalid_address: 'La dirección de correo no es válida.',
  // QUI-1279: sends of a flow with the store's own account (SMTP, Resend, SendGrid).
  store_account_error:
    'No se pudo enviar: revisa el remitente, el usuario y la credencial de la cuenta de correo de la tienda.',
  store_account_unavailable:
    'No se pudo enviar: el servicio de correo de la tienda no respondió o tuvo un problema temporal.',
  send_unconfirmed:
    'No se pudo confirmar si el correo salió: revisa en la cuenta de correo de la tienda antes de repetirlo.',
  plan_limit:
    'No se envió: la tienda llegó al límite de llamadas externas de su plan este mes.',
} as const;

export type DeliveryReasonCode = keyof typeof DELIVERY_REASON_TEXT;

export function deliveryReasonText(code: DeliveryReasonCode): string {
  return DELIVERY_REASON_TEXT[code];
}

/**
 * r10 H4: reason of a send the provider refused synchronously (`success:
 * false` with a valid address). Known SMTP/API refusals keep their meaning
 * (a suppressed address blocks resends like a permanent bounce); anything
 * else is a generic provider refusal. The raw error goes to the event, not
 * to the store.
 */
const PROVIDER_REFUSALS: ReadonlyArray<[RegExp, DeliveryReasonCode]> = [
  [/suppress|blacklist/i, 'bounce_suppressed'],
  [/too large|too big|size (limit|exceed)|exceeds? .*(size|limit)/i, 'bounce_too_large'],
  // Only a content block is «rejected» (its text speaks of security). Any
  // other refusal (`554 Message rejected: Email address is not verified`,
  // throttling, credentials) is the generic provider refusal.
  [/virus|malware/i, 'rejected'],
];

export function providerFailureReason(error: unknown): DeliveryReasonCode {
  const text = typeof error === 'string' ? error : '';
  for (const [pattern, code] of PROVIDER_REFUSALS) {
    if (pattern.test(text)) return code;
  }
  return 'provider_error';
}

const PERMANENT_BOUNCE_REASONS: Record<string, DeliveryReasonCode> = {
  NoEmail: 'bounce_no_email',
  Suppressed: 'bounce_suppressed',
  OnAccountSuppressionList: 'bounce_suppressed',
};

const TRANSIENT_BOUNCE_REASONS: Record<string, DeliveryReasonCode> = {
  MailboxFull: 'bounce_mailbox_full',
  MessageTooLarge: 'bounce_too_large',
  ContentRejected: 'bounce_content_rejected',
  AttachmentRejected: 'bounce_content_rejected',
};

/**
 * Reasons of a transient (soft) bounce. The receiving server may still
 * accept the email later, so a Delivery that arrives after one of these
 * bounces moves the message to «Entregado» (QUI-1198 r1 H10).
 */
export const TRANSIENT_BOUNCE_REASON_CODES: readonly DeliveryReasonCode[] = [
  ...new Set(Object.values(TRANSIENT_BOUNCE_REASONS)),
  'bounce_temporary',
];

/**
 * Reasons of a permanent (hard) bounce: the address does not exist or SES
 * suppresses it. Sending to it again hurts the reputation of the SES account
 * every store shares, so the inbox does not resend there (QUI-1198 r4 H1).
 */
export const PERMANENT_BOUNCE_REASON_CODES: readonly DeliveryReasonCode[] = [
  'bounce_permanent',
  ...new Set(Object.values(PERMANENT_BOUNCE_REASONS)),
];

/**
 * Reason of an SES bounce (`bounce.bounceType` / `bounce.bounceSubType`).
 * Unknown permanent subtypes fall back to `bounce_permanent`; any other
 * bounce (transient or undetermined) to `bounce_temporary`.
 */
export function sesBounceReason(
  bounceType: unknown,
  bounceSubType: unknown,
): DeliveryReasonCode {
  const subType = typeof bounceSubType === 'string' ? bounceSubType : '';
  if (bounceType === 'Permanent') {
    return ownReason(PERMANENT_BOUNCE_REASONS, subType) ?? 'bounce_permanent';
  }
  if (bounceType === 'Transient') {
    return ownReason(TRANSIENT_BOUNCE_REASONS, subType) ?? 'bounce_temporary';
  }
  return 'bounce_temporary';
}

function ownReason(
  table: Record<string, DeliveryReasonCode>,
  key: string,
): DeliveryReasonCode | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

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
    'El correo es demasiado grande para el buzón del cliente.',
  bounce_content_rejected:
    'El servidor del cliente rechazó el contenido o el adjunto.',
  bounce_temporary:
    'El servidor del cliente no aceptó el correo por un problema temporal.',
  complaint: 'El cliente marcó el correo como correo no deseado.',
  rejected: 'El proveedor de correo bloqueó el envío por seguridad.',
  rendering_failure: 'No se pudo armar el correo con la plantilla.',
  provider_error: 'No se pudo enviar: el proveedor de correo no respondió.',
  invalid_address: 'La dirección de correo no es válida.',
} as const;

export type DeliveryReasonCode = keyof typeof DELIVERY_REASON_TEXT;

export function deliveryReasonText(code: DeliveryReasonCode): string {
  return DELIVERY_REASON_TEXT[code];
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

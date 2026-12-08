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

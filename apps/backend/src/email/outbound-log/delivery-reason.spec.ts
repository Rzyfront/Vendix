import {
  DELIVERY_REASON_TEXT,
  PERMANENT_BOUNCE_REASON_CODES,
  TRANSIENT_BOUNCE_REASON_CODES,
  deliveryReasonText,
  providerFailureReason,
  sesBounceReason,
} from './delivery-reason';

describe('delivery reasons (QUI-1198 S6.3)', () => {
  it('keeps the plain-language text the store sees for every code', () => {
    expect(DELIVERY_REASON_TEXT).toEqual({
      bounce_permanent: 'La dirección de correo no acepta mensajes o no existe.',
      bounce_no_email: 'La dirección de correo no existe.',
      bounce_suppressed: 'No se envió porque esta dirección rebotó antes y está bloqueada.',
      bounce_mailbox_full: 'El buzón del cliente está lleno.',
      bounce_too_large: 'El correo es demasiado grande: el proveedor o el buzón del cliente no lo aceptó.',
      bounce_content_rejected: 'El servidor del cliente rechazó el contenido o el adjunto.',
      bounce_temporary: 'El servidor del cliente no aceptó el correo por un problema temporal.',
      complaint: 'El cliente marcó el correo como correo no deseado.',
      rejected: 'El proveedor de correo bloqueó el envío por seguridad.',
      rendering_failure: 'No se pudo armar el correo con la plantilla.',
      provider_error: 'No se pudo enviar: el proveedor de correo rechazó o no aceptó el envío.',
      invalid_address: 'La dirección de correo no es válida.',
      store_account_error: 'No se pudo enviar: revisa el remitente, el usuario y la credencial de la cuenta de correo de la tienda.',
      store_account_unavailable: 'No se pudo enviar: el servicio de correo de la tienda no respondió o tuvo un problema temporal.',
      send_unconfirmed: 'No se pudo confirmar si el correo salió: revisa en la cuenta de correo de la tienda antes de repetirlo.',
      plan_limit: 'No se envió: la tienda llegó al límite de llamadas externas de su plan este mes.',
    });
    expect(deliveryReasonText('bounce_no_email')).toBe('La dirección de correo no existe.');
  });

  it.each([
    ['Permanent', 'General', 'bounce_permanent'],
    ['Permanent', 'NoEmail', 'bounce_no_email'],
    ['Permanent', 'Suppressed', 'bounce_suppressed'],
    ['Permanent', 'OnAccountSuppressionList', 'bounce_suppressed'],
    ['Permanent', 'UnsubscribedRecipient', 'bounce_permanent'],
    ['Transient', 'MailboxFull', 'bounce_mailbox_full'],
    ['Transient', 'MessageTooLarge', 'bounce_too_large'],
    ['Transient', 'ContentRejected', 'bounce_content_rejected'],
    ['Transient', 'AttachmentRejected', 'bounce_content_rejected'],
    ['Transient', 'General', 'bounce_temporary'],
    ['Undetermined', 'Undetermined', 'bounce_temporary'],
    [undefined, undefined, 'bounce_temporary'],
  ])('maps SES bounce %s / %s to %s', (type, subType, expected) => {
    expect(sesBounceReason(type, subType)).toBe(expected);
  });

  it('never resolves prototype keys as reasons', () => {
    expect(sesBounceReason('Permanent', 'constructor')).toBe('bounce_permanent');
    expect(sesBounceReason('Transient', '__proto__')).toBe('bounce_temporary');
  });

  it('only soft-bounce reasons can be overcome by a later delivery (r1 H10)', () => {
    expect([...TRANSIENT_BOUNCE_REASON_CODES].sort()).toEqual(
      ['bounce_content_rejected', 'bounce_mailbox_full', 'bounce_temporary', 'bounce_too_large'],
    );
    for (const permanent of ['bounce_permanent', 'bounce_no_email', 'bounce_suppressed'] as const) {
      expect(TRANSIENT_BOUNCE_REASON_CODES).not.toContain(permanent);
    }
  });

  it('hard-bounce reasons, which block a resend from the inbox (r4 H1)', () => {
    expect([...PERMANENT_BOUNCE_REASON_CODES].sort()).toEqual(
      ['bounce_no_email', 'bounce_permanent', 'bounce_suppressed'],
    );
    for (const code of PERMANENT_BOUNCE_REASON_CODES) {
      expect(TRANSIENT_BOUNCE_REASON_CODES).not.toContain(code);
    }
  });

  // r10 H4: a synchronous refusal says what the provider answered.
  it.each([
    ['554 Message rejected: Address blacklisted.', 'bounce_suppressed'],
    ['The email address is on the account-level suppression list', 'bounce_suppressed'],
    ['552 Message size exceeds fixed limit', 'bounce_too_large'],
    ['Message too large', 'bounce_too_large'],
    ['554 Transaction failed: virus detected', 'rejected'],
    ['554 Message rejected: Email address is not verified.', 'provider_error'],
    ['connect ETIMEDOUT', 'provider_error'],
    [undefined, 'provider_error'],
  ])('a provider refusal %p is %p', (error, code) => {
    expect(providerFailureReason(error)).toBe(code);
  });
});

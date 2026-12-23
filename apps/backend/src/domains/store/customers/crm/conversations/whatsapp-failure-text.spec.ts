import { whatsappFailureText } from './whatsapp-failure-text';

const failed = (error_code: string | null, error_message: string | null) =>
  whatsappFailureText({ status: 'failed', error_code, error_message });

describe('QUI-1337 · motivo de un WhatsApp que no se entregó', () => {
  it('el caso reportado (132001) se lee en español y dice qué hacer', () => {
    const text = failed('TEMPLATE_INVALID', '[132001] template name (promo) does not exist in es');
    expect(text).toContain('no encontró esa plantilla aprobada en ese idioma');
    expect(text).toContain('eligiéndola de la lista');
    expect(text).not.toContain('does not exist');
  });

  it('sin código de Meta conocido usa el motivo general', () => {
    expect(failed('AUTH', '[190] Error validating access token')).toContain('vuelva a conectar WhatsApp');
    expect(failed('CHANNEL_NOT_CONFIGURED', 'The store has no connected WhatsApp channel')).toContain(
      'no está conectado',
    );
  });

  it('un código desconocido se muestra con su número para soporte', () => {
    expect(failed('UNKNOWN', '[139999] Something odd')).toBe(
      'WhatsApp no entregó el mensaje (código 139999). Vuelve a enviarlo; si falla otra vez, avisa a soporte con ese código.',
    );
  });

  it('un envío interrumpido pide confirmar antes de repetirlo', () => {
    expect(failed('UNKNOWN', 'The send was interrupted after reaching the provider')).toContain(
      'Pregúntale al cliente',
    );
  });

  it('conserva los motivos que Vendix ya escribe en español y calla si no falló', () => {
    expect(failed('CAMPAIGN_CANCELLED', 'La campaña se canceló antes del envío')).toBe(
      'La campaña se canceló antes del envío',
    );
    expect(whatsappFailureText({ status: 'queued', error_code: 'RATE_LIMITED', error_message: 'x' })).toBeNull();
  });
});

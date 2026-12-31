import { prizesGrew } from './campaign-cost';
import { campaignFailureText, campaignMessageFailureText, cardNoticeNote, isUnconfirmedFailure } from './campaign-failure-text';
import { isRetryableFailure } from './campaign-retry';
import { campaignRecipientsSql } from './campaign-recipients.sql';
import {
  PROVIDER_BY_CAMPAIGN_CHANNEL,
  buildAudience,
  estimateCampaignCost,
  hasMarketingConsent,
  type CampaignChannel,
} from './crm-campaign-audience';

/**
 * QUI-1492 · Lo que WhatsApp, SMS y correo hacían antes del canal «Tarjeta de
 * fidelidad»: mismos destinatarios, mismo costo y mismos textos. Los valores
 * están escritos a mano y se tomaron del código anterior al cambio.
 */
const row = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  first_name: `C${id}`,
  last_name: 'L',
  email: `C${id}@Shop.co `,
  phone: `300123450${id}`,
  whatsapp_consent: 'opted_in',
  sms_consent: 'opted_in',
  email_consent: 'opted_in',
  ...overrides,
});
const ROWS = [
  row(1),
  row(2, { whatsapp_consent: 'opted_out' }),
  row(3, { sms_consent: 'opted_out' }),
  row(4, { email_consent: 'opted_out' }),
  row(5, { whatsapp_consent: 'unknown', sms_consent: 'unknown', email_consent: 'unknown' }),
  row(6, { phone: null }),
  row(7, { email: 'sin-correo' }),
  // El mismo teléfono y correo del cliente 1: un solo mensaje por dirección.
  row(8, { phone: '3001234501', email: 'c1@shop.co' }),
];

describe('canales de campaña · regresión de WhatsApp, SMS y correo', () => {
  it.each<[CampaignChannel, string[], Record<string, number>, number]>([
    [
      'whatsapp',
      ['+573001234501', '+573001234503', '+573001234504', '+573001234505', '+573001234507'],
      { no_consent: 1, no_address: 1, duplicate: 1 },
      0.1,
    ],
    [
      'sms',
      ['+573001234501', '+573001234502', '+573001234504', '+573001234505', '+573001234507'],
      { no_consent: 1, no_address: 1, duplicate: 1 },
      0.0375,
    ],
    [
      'email',
      ['c1@shop.co', 'c2@shop.co', 'c3@shop.co', 'c5@shop.co', 'c6@shop.co'],
      { no_consent: 1, no_address: 1, duplicate: 1 },
      0.005,
    ],
  ])('%s: mismos destinatarios, exclusiones y costo', (channel, addresses, excluded, cost) => {
    const audience = buildAudience(ROWS, channel);
    expect(audience.eligible.map((item) => item.address)).toEqual(addresses);
    expect(audience.eligible.filter((item) => item.unknown_consent).map((item) => item.customer_id)).toEqual([5]);
    expect({
      no_consent: audience.excluded_no_consent,
      no_address: audience.excluded_no_address,
      duplicate: audience.excluded_duplicate,
    }).toEqual(excluded);
    expect(audience.excluded_opted_out).toBe(1);
    expect(
      estimateCampaignCost(audience.eligible, { channel, body: 'Hola {first_name}' }, 'Tienda Sol', {
        sms_price_table: { '57': 0.0075 },
        whatsapp_price_table: { '57': 0.02 },
        email_price_usd: 0.001,
      }),
    ).toBe(cost);
  });

  it('la baja manda en los tres canales; sin respuesta registrada sí recibe (decisión 7C)', () => {
    for (const channel of ['whatsapp', 'sms', 'email'] as const) {
      expect(hasMarketingConsent(channel, 'opted_out')).toBe(false);
      expect(hasMarketingConsent(channel, 'opted_in')).toBe(true);
      expect(hasMarketingConsent(channel, 'unknown')).toBe(true);
    }
    expect(hasMarketingConsent('sms', null)).toBe(true);
    expect(hasMarketingConsent('email', undefined)).toBe(true);
  });

  it('cada canal conserva su proveedor', () => {
    expect(PROVIDER_BY_CAMPAIGN_CHANNEL).toMatchObject({
      whatsapp: 'meta_cloud',
      sms: 'sns_sms',
      email: 'ses_email',
    });
  });

  it.each([
    ['sms', 'INVALID_RECIPIENT', 'El número de teléfono no es válido o no recibe SMS.'],
    ['email', 'INVALID_RECIPIENT', 'La dirección de correo no es válida.'],
    ['sms', 'SPEND_LIMIT', 'Se llegó al tope mensual de SMS de la tienda.'],
    ['email', 'OPTED_OUT', 'El cliente se dio de baja y no recibe mensajes de campañas.'],
    ['whatsapp', 'CAMPAIGN_CANCELLED', 'La campaña se canceló antes del envío.'],
    ['sms', 'UNKNOWN', 'El proveedor no confirmó si lo recibió. No se reenvió para no repetirlo.'],
  ])('%s: el motivo de %s se lee igual', (channel, error_code, text) => {
    expect(campaignMessageFailureText(channel, { error_code })).toBe(text);
    expect(isUnconfirmedFailure(channel, { error_code })).toBe(error_code === 'UNKNOWN');
  });

  it('la baja se lee del permiso de cada canal; solo WhatsApp mira el texto «BAJA»', () => {
    const sql = (channel: string) =>
      campaignRecipientsSql(1, 2, channel, { offset: 0, limit: 10 }).sql.replace(/\s+/g, ' ');
    expect(sql('whatsapp')).toContain('su."whatsapp_consent"');
    expect(sql('sms')).toContain('su."sms_consent"');
    expect(sql('email')).toContain('su."email_consent"');
    expect(sql('whatsapp')).toContain('WHERE TRUE AND w."status"');
    expect(sql('sms')).toContain('WHERE FALSE AND w."status"');
    expect(sql('email')).toContain('WHERE FALSE AND w."status"');
  });

  it('la tarjeta de fidelidad explica cada falla y por qué no sonó un aviso', () => {
    const failed = (error_code: string) => ({ error_code, error_message: null, status_reason_code: null });
    expect(campaignMessageFailureText('loyalty_card', failed('NOTICE_FAILED'))).toBe(
      'El beneficio quedó en la tarjeta, pero el aviso no sonó.',
    );
    expect(campaignMessageFailureText('loyalty_card', failed('LOYALTY_OFF'))).toContain('apagada');
    expect(campaignMessageFailureText('loyalty_card', failed('UNKNOWN'))).not.toContain('cobr');
    expect(['NOTICE_FAILED', 'LOYALTY_OFF', 'BENEFIT_ENDED', 'CARD_CLOSED', 'UNKNOWN'].map((code) => isRetryableFailure({ status: 'failed', ...failed(code) }))).toEqual(
      [true, true, false, false, false],
    );

    const note = (status: string, status_reason_code: string | null) => cardNoticeNote({ status, status_reason_code });
    expect(note('sent', 'notice_store_limit')).toBe(
      'El aviso no sonó. Ya había recibido los avisos que permites por semana. El beneficio sigue en su tarjeta.',
    );
    expect(note('sent', 'notice_algo_nuevo')).toContain('No había cómo avisarle.');
    expect(note('sent', null)).toBeNull();
    expect(note('delivered', 'notice_muted')).toBeNull();
  });

  it('los premios confirmados admiten hasta 10 % más; sin costo se comparan las personas', () => {
    const grew = (was: [number, number | null], now: [number, number | null]) =>
      prizesGrew({ recipients: was[0], prize_cost: was[1] }, { recipients: now[0], prize_cost: now[1] });
    expect(grew([50, 250_000], [55, 275_000])).toBe(false);
    expect(grew([50, 250_000], [40, 200_000])).toBe(false);
    expect(grew([50, 250_000], [400, 2_000_000])).toBe(true);
    expect(grew([50, 250_000], [50, 300_000])).toBe(true);
    expect(grew([50, 250_000], [56, 250_000])).toBe(true);
    expect(grew([50, null], [50, 250_000])).toBe(false);
    expect(grew([50, null], [400, null])).toBe(true);
    expect(grew([50, 250_000], [400, null])).toBe(true);
    expect(campaignFailureText({ reason: 'crm_campaign_prize_drift' })).toContain('No se entregó nada');
  });
});

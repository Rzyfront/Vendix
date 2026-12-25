import { createHmac } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { quietUntil } from '../domains/store/notifications/vendix-whatsapp/quiet-hours.util';
import {
  digestText,
  noticeFactKey,
  noticeOfFlow,
} from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-notices';
import { inboundJobId, parseWebhook, readIntent } from './inbound/vendix-whatsapp-inbound.parser';
import { VendixWhatsappWebhookService } from './inbound/vendix-whatsapp-webhook.service';
import { findLinkCode, hashLinkCode, linkMessage, newLinkCode } from './links/link-code.util';
import {
  VENDIX_WHATSAPP_TEMPLATES,
  templateVariable,
  toMetaComponents,
} from './templates/vendix-whatsapp-templates';

const OWN = { phone_number_id: '111', waba_id: '222' };
const messages = (phone_number_id: string, ...items: object[]) => ({
  entry: [{ id: '222', changes: [{ field: 'messages', value: { metadata: { phone_number_id }, messages: items } }] }],
});

describe('Código para conectar el celular', () => {
  it('se lee del mensaje que WhatsApp abre escrito, aunque cambien las mayúsculas', () => {
    const code = newLinkCode();
    expect(findLinkCode(linkMessage(code))).toBe(code);
    expect(findLinkCode(linkMessage(code).toLowerCase())).toBe(code);
    expect(findLinkCode(code)).toBe(code);
    expect(hashLinkCode(code.toLowerCase())).toBe(hashLinkCode(code));
  });

  it('no confunde un mensaje cualquiera con un código', () => {
    expect(findLinkCode('Quiero hablar con ventas')).toBeNull();
    expect(findLinkCode('Tengo ABCDE FGHJK dudas')).toBeNull();
  });
});

describe('Entrada del número de Vendix', () => {
  it('entiende las palabras del chat con o sin tildes y mayúsculas', () => {
    expect(readIntent('baja')).toEqual({ kind: 'stop' });
    expect(readIntent(' Alta. ')).toEqual({ kind: 'start' });
    expect(readIntent('desvincular')).toEqual({ kind: 'unlink' });
    expect(readIntent('Cancelar')).toEqual({ kind: 'cancel' });
    expect(readIntent('No soy yo')).toEqual({ kind: 'not_me' });
    expect(readIntent('la venta está a la baja')).toEqual({ kind: 'other' });
  });

  it('solo toma los mensajes de su número y nunca deja el código a la vista', () => {
    const code = newLinkCode();
    const message = { id: 'wamid.1', from: '573001112233', text: { body: linkMessage(code) } };
    const [job, ...rest] = parseWebhook(messages('111', message), OWN);
    expect(rest).toEqual([]);
    expect(job).toEqual({
      type: 'message',
      message_id: 'wamid.1',
      from: { phone: '+573001112233', meta_user_id: null },
      intent: { kind: 'code', code_hash: hashLinkCode(code) },
    });
    expect(JSON.stringify(job)).not.toContain(code);
    expect(parseWebhook(messages('999', message), OWN)).toEqual([]);
  });

  it('reconoce a quien oculta su número', () => {
    const [job] = parseWebhook(
      messages('111', { id: 'w', from_user_id: 'CO.123abc', text: { body: 'hola' } }),
      OWN,
    );
    expect(job).toMatchObject({ from: { phone: null, meta_user_id: 'CO.123abc' } });
  });

  it('lee los cambios de plantilla solo de su cuenta', () => {
    const update = (id: string) => ({
      entry: [
        {
          id,
          changes: [
            {
              field: 'template_category_update',
              value: { message_template_name: 'x', message_template_language: 'es', new_category: 'MARKETING' },
            },
          ],
        },
      ],
    });
    expect(parseWebhook(update('222'), OWN)).toEqual([
      { type: 'template', name: 'x', language: 'es', status: null, category: 'MARKETING' },
    ]);
    expect(parseWebhook(update('333'), OWN)).toEqual([]);
  });

  it('distingue un fallo pasajero de uno definitivo', () => {
    const failed = (code: number) =>
      parseWebhook(
        {
          entry: [
            {
              id: '222',
              changes: [
                {
                  field: 'messages',
                  value: {
                    metadata: { phone_number_id: '111' },
                    statuses: [{ id: 'w1', status: 'failed', errors: [{ code, title: 'x' }] }],
                  },
                },
              ],
            },
          ],
        },
        OWN,
      )[0];
    expect(failed(131016)).toMatchObject({ status: 'failed', retryable: true });
    expect(failed(131026)).toMatchObject({ status: 'failed', retryable: false });
  });

  it('un mensaje repetido por Meta tiene el mismo trabajo, sin «:»', () => {
    const [a] = parseWebhook(messages('111', { id: 'w1', from: '573001112233' }), OWN);
    expect(inboundJobId(a)).toBe(inboundJobId({ ...a }));
    expect(inboundJobId(a)).not.toContain(':');
  });

  describe('firma', () => {
    const enqueue = jest.fn();
    const service = (runtime: object) =>
      new VendixWhatsappWebhookService({ runtime: async () => runtime } as never, { enqueue } as never);
    const runtime = { app_secret: 's3cret', verify_token: 'token', phone_number_id: '111', waba_id: '222' };
    const raw = JSON.stringify(messages('111', { id: 'w', from: '573001112233' }));
    const sign = (secret: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

    beforeEach(() => enqueue.mockClear());

    it('acepta la de Meta y rechaza una falsa o ausente', async () => {
      await service(runtime).ingest(JSON.parse(raw), raw, sign('s3cret'));
      expect(enqueue).toHaveBeenCalledTimes(1);
      await expect(service(runtime).ingest({}, raw, sign('otro'))).rejects.toThrow(ForbiddenException);
      await expect(service(runtime).ingest({}, raw)).rejects.toThrow(ForbiddenException);
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it('sin configurar no recibe nada, en ningún ambiente', async () => {
      const empty = service({ app_secret: null, verify_token: null, phone_number_id: null });
      await expect(empty.ingest({}, raw, sign(''))).rejects.toThrow(ForbiddenException);
      await expect(empty.verify('subscribe', undefined, 'x')).rejects.toThrow(ForbiddenException);
      await expect(service(runtime).verify('subscribe', 'token', 'x')).resolves.toBe('x');
    });
  });
});

describe('Horario sin mensajes', () => {
  const night = { quiet_enabled: true, quiet_start: '21:00', quiet_end: '07:00' };
  const bogota = (value: string) => new Date(`${value}-05:00`);
  const until = (now: string, quiet = night) =>
    quietUntil(quiet, 'America/Bogota', bogota(now))?.toISOString() ?? null;

  it('cruza la medianoche en la hora de la tienda', () => {
    expect(until('2026-12-31T22:30:00')).toBe(bogota('2027-01-01T07:00:00').toISOString());
    expect(until('2027-01-01T06:59:00')).toBe(bogota('2027-01-01T07:00:00').toISOString());
    expect(until('2027-01-01T07:00:00')).toBeNull();
    expect(until('2027-01-01T20:59:00')).toBeNull();
  });

  it('también sirve dentro del mismo día, y apagado no retiene nada', () => {
    const siesta = { quiet_enabled: true, quiet_start: '13:00', quiet_end: '15:00' };
    expect(until('2027-01-01T14:00:00', siesta)).toBe(bogota('2027-01-01T15:00:00').toISOString());
    expect(until('2027-01-01T15:00:00', siesta)).toBeNull();
    expect(until('2026-12-31T22:30:00', { ...night, quiet_enabled: false })).toBeNull();
  });
});

describe('Avisos', () => {
  it('el cierre simple no sale por aquí: va con el detalle de QUI-1379', () => {
    expect(noticeOfFlow('cash_session_closed')).toBeUndefined();
  });

  it('«Pedidos nuevos» no incluye las ventas de mostrador', () => {
    expect(noticeOfFlow('new_order')).toBeUndefined();
    for (const flow of ['new_order_ecommerce', 'new_order_whatsapp', 'new_order_agent']) {
      expect(noticeOfFlow(flow)?.key).toBe('new_order');
    }
  });

  it('repetir el mismo hecho da la misma clave; otro día u otro comprobante, no', () => {
    expect(noticeFactKey('new_order', { order_id: 7 }, 'd')).toBe('order:7');
    expect(noticeFactKey('low_stock', { product_id: 3, location_id: 2 }, '2026-12-24')).toBe('low_stock:3:2:2026-12-24');
    expect(noticeFactKey('payment_pending', { payment_request_id: 5 }, 'd')).toBeNull();
    expect(noticeFactKey('cash_discrepancy', { session_id: 9 }, 'd')).toBe('cash_session:9');
  });

  it('resume lo que esperó', () => {
    expect(digestText(['new_order', 'low_stock', 'new_order', 'cash_discrepancy'])).toBe(
      '2 pedidos nuevos, 1 producto con poco inventario y 1 diferencia de caja',
    );
  });

  it('cumple las reglas de Meta para plantillas', () => {
    expect(templateVariable(' Hola\n\n mundo. ')).toBe('Hola mundo');
    expect(templateVariable('')).toBe('-');
    for (const template of Object.values(VENDIX_WHATSAPP_TEMPLATES)) {
      expect(template.body).not.toMatch(/^\{\{|\}\}[.\s]*$/);
      expect(template.body.match(/\{\{\d\}\}/g)).toHaveLength(template.examples.length);
      const components = toMetaComponents(template, 'https://x.co/r/', 'h');
      expect(components.at(-1)).toMatchObject({
        buttons: [
          { type: 'URL', text: 'Ver detalle', url: 'https://x.co/r/{{1}}' },
          { type: 'URL', text: template.settings_label ?? 'Configurar avisos', url: 'https://x.co/r/{{1}}' },
        ],
      });
      expect(components.filter((c) => c.type === 'HEADER')).toEqual(
        template.document ? [{ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['h'] } }] : [],
      );
    }
  });
});

import { MetaCloudMessagingProvider } from '../../messaging/providers/meta-cloud.provider';
import { parseWebhook } from '../inbound/vendix-whatsapp-inbound.parser';
import { isMetaUrl } from './vendix-whatsapp-media.service';

const own = { phone_number_id: '111', waba_id: '222' };
const webhook = (message: object) => ({
  entry: [
    {
      id: '222',
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '111' },
            messages: [{ id: 'wamid.1', from: '573001112233', ...message }],
          },
        },
      ],
    },
  ],
});
const parse = (message: object, assistant = true) => parseWebhook(webhook(message), { ...own, assistant })[0] as any;

describe('preguntas en la entrada del canal', () => {
  it('con las consultas apagadas el texto no viaja, como siempre', () => {
    expect(parse({ text: { body: '¿Cuánto vendí hoy?' } }, false)).toEqual({
      type: 'message',
      message_id: 'wamid.1',
      from: { phone: '+573001112233', meta_user_id: null },
      intent: { kind: 'other' },
    });
  });

  it('encendidas, lleva la pregunta, la opción o el audio', () => {
    expect(parse({ text: { body: '¿Cuánto vendí hoy?' } }).input).toEqual({ type: 'text', text: '¿Cuánto vendí hoy?' });
    expect(parse({ text: { body: 'a'.repeat(5000) } }).input.text).toHaveLength(1000);
    expect(
      parse({ interactive: { type: 'list_reply', list_reply: { id: 'wa:store:3', title: 'Norte' } } }).input,
    ).toEqual({ type: 'choice', id: 'wa:store:3' });
    expect(parse({ audio: { id: '987' } }).input).toEqual({ type: 'audio', media_id: '987' });
    expect(parse({ image: { id: '987' } }).input).toBeUndefined();
  });

  it('BAJA y un código nunca se tratan como pregunta', () => {
    expect(parse({ text: { body: 'BAJA' } })).toMatchObject({ intent: { kind: 'stop' } });
    expect(parse({ text: { body: 'BAJA' } }).input).toBeUndefined();
  });

  it('el audio solo se descarga de Meta', () => {
    expect(isMetaUrl('https://lookaside.fbsbx.com/whatsapp/?mid=1')).toBe(true);
    for (const url of ['http://lookaside.fbsbx.com/a', 'https://fbsbx.com.evil.co/a', 'https://127.0.0.1/a', 'x']) {
      expect(isMetaUrl(url)).toBe(false);
    }
  });
});

describe('botones y listas de WhatsApp', () => {
  const provider = new MetaCloudMessagingProvider({ get: () => undefined } as never) as any;
  const base = { store_id: 0, channel: 'whatsapp', to: '+573001112233', idempotency_key: 'k', body: 'Hola' };

  it('arma los dos formatos de Meta y deja igual el texto', () => {
    const row = { id: 'a', title: 'A' };
    expect(
      provider.buildPayload({ ...base, interactive: { type: 'buttons', buttons: [row] } }).body.interactive,
    ).toEqual({ type: 'button', body: { text: 'Hola' }, action: { buttons: [{ type: 'reply', reply: row }] } });
    expect(
      provider.buildPayload({ ...base, interactive: { type: 'list', button: 'Ver', rows: [row] } }).body.interactive,
    ).toEqual({ type: 'list', body: { text: 'Hola' }, action: { button: 'Ver', sections: [{ rows: [row] }] } });
    expect(provider.buildPayload(base).body).toMatchObject({ type: 'text', text: { body: 'Hola' } });
  });
});

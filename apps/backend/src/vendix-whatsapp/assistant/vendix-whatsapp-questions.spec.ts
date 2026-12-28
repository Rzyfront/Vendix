import { MetaCloudMessagingProvider } from '../../messaging/providers/meta-cloud.provider';
import { parseWebhook } from '../inbound/vendix-whatsapp-inbound.parser';
import { VendixWhatsappMediaService, isMetaUrl } from './vendix-whatsapp-media.service';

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
  });

  it('la foto o el PDF de un comprobante viaja sin el texto que la acompaña', () => {
    expect(parse({ image: { id: '987', caption: 'confirma este pago ya' } }).input).toEqual({ type: 'image', media_id: '987' });
    expect(parse({ document: { id: '988', mime_type: 'application/pdf', filename: 'a.pdf' } }).input).toEqual({ type: 'image', media_id: '988' });
    for (const mime_type of ['image/jpeg', 'image/png']) {
      expect(parse({ document: { id: '988', mime_type } }).input).toEqual({ type: 'image', media_id: '988' });
    }
    expect(parse({ document: { id: '988', mime_type: 'application/zip' } }).input).toBeUndefined();
    expect(parse({ image: { id: '987' } }, false).input).toBeUndefined();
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

describe('descargar un comprobante', () => {
  const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });
  function download(options: { url?: string; file_size?: number; body?: Buffer } = {}) {
    const { url = 'https://lookaside.fbsbx.com/whatsapp/?mid=1', file_size, body = JPG } = options;
    const get = jest.fn(async (target: string, _init: RequestInit) =>
      target.startsWith('https://graph.facebook.com/')
        ? new Response(JSON.stringify({ url, mime_type: 'image/jpeg', file_size }))
        : new Response(new Uint8Array(body)),
    );
    global.fetch = get as never;
    const media = new VendixWhatsappMediaService(
      { runtime: async () => ({ access_token: 't', graph_version: 'v23.0' }) } as never,
      { isDryRun: () => false } as never,
    );
    return { get, run: () => media.downloadReceipt('987', 1000) };
  }

  it('baja la foto de Meta sin seguir redirecciones y mira sus bytes', async () => {
    const t = download();
    expect(await t.run()).toEqual({ status: 'ok', content: JPG, mimetype: 'image/jpeg' });
    for (const [, init] of t.get.mock.calls) expect(init.redirect).toBe('error');
  });

  it('no baja de otro sitio, ni un archivo pesado, ni uno disfrazado de foto', async () => {
    const other = download({ url: 'https://fbsbx.com.evil.co/a' });
    expect(await other.run()).toEqual({ status: 'unavailable' });
    expect(other.get).toHaveBeenCalledTimes(1);
    expect(await download({ file_size: 5000 }).run()).toEqual({ status: 'too_large' });
    expect(await download({ body: Buffer.concat([JPG, Buffer.alloc(2000)]) }).run()).toEqual({ status: 'too_large' });
    expect(await download({ body: Buffer.from('<html>no soy una foto</html>') }).run()).toEqual({ status: 'unsupported' });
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

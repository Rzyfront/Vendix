import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { MetaCloudMessagingProvider } from './meta-cloud.provider';
import {
  OutboundMessage,
  ResolvedChannel,
} from '../interfaces/messaging.interface';

const TOKEN = 'EAAG-secret-token';

const channel: ResolvedChannel = {
  id: 5,
  store_id: 10,
  channel_type: 'whatsapp',
  provider: 'meta_cloud',
  phone_number_id: '1234567890',
  waba_id: 'waba-1',
  access_token: TOKEN,
  graph_version: 'v23.0',
};

function message(overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    store_id: 10,
    channel: 'whatsapp',
    to: '+57 300 123 4567',
    body: 'Hola',
    idempotency_key: '77',
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function metaError(status: number, code: number, extra: object = {}) {
  return jsonResponse(status, {
    error: {
      message: 'Meta error',
      type: 'OAuthException',
      code,
      fbtrace_id: 'trace',
      ...extra,
    },
  });
}

function createProvider(env: Record<string, string> = {}) {
  const config = {
    get: jest.fn(
      (key: string) =>
        ({
          MESSAGING_HTTP_TIMEOUT_MS: '50',
          MESSAGING_RETRY_BASE_MS: '0',
          ...env,
        })[key],
    ),
  } as unknown as ConfigService;
  return new MetaCloudMessagingProvider(config);
}

describe('MetaCloudMessagingProvider', () => {
  let fetchSpy: jest.SpyInstance;
  let logSpies: jest.SpyInstance[];

  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch');
    logSpies = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined),
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function loggedText(): string {
    return logSpies
      .flatMap((spy) => spy.mock.calls.flat())
      .map((arg) => String(arg))
      .join('\n');
  }

  it('sends free-form text to the Graph messages endpoint and returns the wamid', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(200, {
        messaging_product: 'whatsapp',
        contacts: [{ input: '573001234567', wa_id: '573001234567' }],
        messages: [{ id: 'wamid.HBgM' }],
      }),
    );

    const result = await createProvider().send(message(), channel);

    expect(result).toEqual({
      status: 'sent',
      provider: 'meta_cloud',
      provider_message_id: 'wamid.HBgM',
      retryable: false,
    });
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v23.0/1234567890/messages');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '573001234567',
      type: 'text',
      text: { body: 'Hola', preview_url: false },
    });
    expect(loggedText()).not.toContain(TOKEN);
  });

  it('builds a template payload with body variables and header media', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(200, { messages: [{ id: 'wamid.T' }] }),
    );

    await createProvider().send(
      message({
        body: undefined,
        template: {
          name: 'order_ready',
          language: 'es_CO',
          variables: ['Ana', '#1042'],
          header_media: { type: 'image', url: 'https://cdn.test/a.png' },
        },
      }),
      channel,
    );

    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '573001234567',
      type: 'template',
      template: {
        name: 'order_ready',
        language: { code: 'es_CO' },
        components: [
          {
            type: 'header',
            parameters: [
              { type: 'image', image: { link: 'https://cdn.test/a.png' } },
            ],
          },
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Ana' },
              { type: 'text', text: '#1042' },
            ],
          },
        ],
      },
    });
  });

  it('adjunta un archivo ya subido a Meta por su id, sin enlace (QUI-1380)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.D' }] }));
    await createProvider().send(
      message({
        body: undefined,
        template: {
          name: 'cierre',
          language: 'es',
          variables: [],
          header_media: { type: 'document', url: '', media_id: '987', filename: 'cierre.pdf' },
        },
      }),
      channel,
    );
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).template.components).toEqual([
      { type: 'header', parameters: [{ type: 'document', document: { id: '987', filename: 'cierre.pdf' } }] },
    ]);
  });

  it('QUI-1132 · P2-3 · arma el carrusel con archivo, variables y botones de cada tarjeta', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.C' }] }));

    await createProvider().send(
      message({
        body: undefined,
        template: {
          name: 'catalogo',
          language: 'es',
          variables: ['Ana'],
          carousel: [0, 1].map((card_index) => ({
            card_index,
            header_media: { type: 'video' as const, url: `https://cdn.test/${card_index}.mp4` },
            body: card_index === 0 ? ['Luisa'] : [],
            buttons: [
              { index: 0, sub_type: 'quick_reply' as const, value: 'Lo quiero' },
              { index: 1, sub_type: 'url' as const, value: `p/${card_index}` },
            ],
          })),
        },
      }),
      channel,
    );

    const components = JSON.parse(fetchSpy.mock.calls[0][1].body).template.components;
    expect(components).toEqual([
      { type: 'body', parameters: [{ type: 'text', text: 'Ana' }] },
      {
        type: 'carousel',
        cards: [0, 1].map((card_index) => ({
          card_index,
          components: [
            {
              type: 'header',
              parameters: [{ type: 'video', video: { link: `https://cdn.test/${card_index}.mp4` } }],
            },
            ...(card_index === 0 ? [{ type: 'body', parameters: [{ type: 'text', text: 'Luisa' }] }] : []),
            {
              type: 'button',
              sub_type: 'quick_reply',
              index: '0',
              parameters: [{ type: 'payload', payload: 'Lo quiero' }],
            },
            { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: `p/${card_index}` }] },
          ],
        })),
      },
    ]);
  });

  it('sends the payload of a quick reply button of a template (QUI-1380)', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.1' }] }));
    await createProvider().send(
      message({
        body: undefined,
        template: {
          name: 'aviso',
          language: 'es',
          variables: [],
          buttons: [{ index: 0, sub_type: 'quick_reply', value: 'BAJA' }],
        },
      }),
      channel,
    );
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).template.components).toEqual([
      {
        type: 'button',
        sub_type: 'quick_reply',
        index: '0',
        parameters: [{ type: 'payload', payload: 'BAJA' }],
      },
    ]);
  });

  it('QUI-1132 · P2-3 · manda el vencimiento de la oferta por tiempo limitado con su cupón', async () => {
    fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.O' }] }));

    await createProvider().send(
      message({
        body: undefined,
        template: {
          name: 'oferta',
          language: 'es',
          variables: ['Ana'],
          header_media: { type: 'image', url: 'https://cdn.test/o.png' },
          buttons: [{ index: 0, sub_type: 'copy_code', value: 'DIC20' }],
          limited_time_offer: { expiration_time_ms: 1_800_000_000_000 },
        },
      }),
      channel,
    );

    const components = JSON.parse(fetchSpy.mock.calls[0][1].body).template.components;
    expect(components.map((c: { type: string }) => c.type)).toEqual([
      'header',
      'body',
      'limited_time_offer',
      'button',
    ]);
    expect(components[2]).toEqual({
      type: 'limited_time_offer',
      parameters: [{ type: 'limited_time_offer', limited_time_offer: { expiration_time_ms: 1_800_000_000_000 } }],
    });
    expect(components[3]).toEqual({
      type: 'button',
      sub_type: 'copy_code',
      index: '0',
      parameters: [{ type: 'coupon_code', coupon_code: 'DIC20' }],
    });
  });

  it('QUI-1524 · an audio has no caption, and a voice note goes marked as one', async () => {
    const audio = { type: 'audio' as const, url: 'https://cdn.test/n.ogg', filename: 'n.ogg' };
    const sentWith = async (media: typeof audio & { voice?: boolean }) => {
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.V' }] }));
      await createProvider().send(message({ body: 'Hola', media: [media] }), channel);
      return JSON.parse(fetchSpy.mock.calls[0][1].body);
    };
    expect(await sentWith({ ...audio, voice: true })).toMatchObject({
      type: 'audio',
      audio: { link: audio.url, voice: true },
    });
    expect((await sentWith(audio)).audio).toEqual({ link: audio.url });
  });

  it('QUI-1524 · a video goes with its caption and a sticker with nothing but its link', async () => {
    const sentAs = async (type: 'video' | 'sticker', url: string) => {
      fetchSpy.mockClear();
      fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.S' }] }));
      await createProvider().send(message({ body: 'Hola', media: [{ type, url, filename: 'x' }] }), channel);
      return JSON.parse(fetchSpy.mock.calls[0][1].body);
    };
    const video = await sentAs('video', 'https://cdn.test/v.mp4');
    expect(video).toMatchObject({ type: 'video' });
    expect(video.video).toEqual({ link: 'https://cdn.test/v.mp4', caption: 'Hola' });
    const sticker = await sentAs('sticker', 'https://cdn.test/s.webp');
    expect(sticker).toMatchObject({ type: 'sticker' });
    expect(sticker.sticker).toEqual({ link: 'https://cdn.test/s.webp' });
  });

  it('sends a document with caption and filename', async () => {
    fetchSpy.mockResolvedValue(
      jsonResponse(200, { messages: [{ id: 'wamid.D' }] }),
    );

    await createProvider().send(
      message({
        body: 'Tu factura',
        media: [
          {
            type: 'document',
            url: 'https://cdn.test/f.pdf',
            filename: 'factura.pdf',
          },
        ],
      }),
      channel,
    );

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.type).toBe('document');
    expect(body.document).toEqual({
      link: 'https://cdn.test/f.pdf',
      caption: 'Tu factura',
      filename: 'factura.pdf',
    });
  });

  it.each([
    [400, 131047, 'WINDOW_CLOSED', false],
    [400, 131026, 'INVALID_RECIPIENT', false],
    [401, 190, 'AUTH', false],
    [400, 131050, 'OPTED_OUT', false],
    [400, 132001, 'TEMPLATE_INVALID', false],
    [400, 100, 'INVALID_REQUEST', false],
  ])(
    'maps HTTP %s Meta error %s to %s without retrying',
    async (http, code, normalized, retryable) => {
      fetchSpy.mockResolvedValue(metaError(http, code));

      const result = await createProvider().send(message(), channel);

      expect(result).toMatchObject({
        status: 'failed',
        provider: 'meta_cloud',
        error_code: normalized,
        provider_error_code: String(code),
        retryable,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('retries rate limits with backoff and succeeds', async () => {
    fetchSpy
      .mockResolvedValueOnce(metaError(429, 130429))
      .mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(
        jsonResponse(200, { messages: [{ id: 'wamid.OK' }] }),
      );

    const result = await createProvider().send(message(), channel);

    expect(result.status).toBe('sent');
    expect(result.provider_message_id).toBe('wamid.OK');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('returns a retryable RATE_LIMITED failure after exhausting in-call retries', async () => {
    fetchSpy.mockResolvedValue(metaError(429, 130429));

    const result = await createProvider({ MESSAGING_HTTP_RETRIES: '1' }).send(
      message(),
      channel,
    );

    expect(result).toMatchObject({
      status: 'failed',
      error_code: 'RATE_LIMITED',
      provider_error_code: '130429',
      retryable: true,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('aborts on timeout and does not resend (Meta may have accepted it)', async () => {
    fetchSpy.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    );

    const result = await createProvider().send(message(), channel);

    expect(result).toMatchObject({
      status: 'failed',
      error_code: 'TIMEOUT',
      retryable: false,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  function networkError(code: string) {
    return Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code }),
    });
  }

  it('does not resend after a connection reset (the request may have reached Meta)', async () => {
    fetchSpy.mockRejectedValue(networkError('ECONNRESET'));

    const result = await createProvider().send(message(), channel);

    // Unconfirmed, like a timeout: a campaign retry must not repeat it (QUI-1482).
    expect(result).toMatchObject({
      status: 'failed',
      error_code: 'TIMEOUT',
      retryable: false,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('retries a network error raised before the connection was made', async () => {
    fetchSpy
      .mockRejectedValueOnce(networkError('ECONNREFUSED'))
      .mockResolvedValueOnce(
        jsonResponse(200, { messages: [{ id: 'wamid.NET' }] }),
      );

    const result = await createProvider().send(message(), channel);

    expect(result.provider_message_id).toBe('wamid.NET');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('fails with CHANNEL_NOT_CONFIGURED when the channel lacks token or phone id', async () => {
    const result = await createProvider().send(message(), {
      ...channel,
      access_token: null,
    });

    expect(result).toMatchObject({
      status: 'failed',
      error_code: 'CHANNEL_NOT_CONFIGURED',
      retryable: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('person without a visible phone (QUI-1257)', () => {
    const USER_ID = 'CO.13491208655302741918';
    const sentBody = () => JSON.parse(fetchSpy.mock.calls[0][1].body as string);

    beforeEach(() =>
      fetchSpy.mockResolvedValue(jsonResponse(200, { messages: [{ id: 'wamid.U' }] })),
    );

    it.each([
      ['text', {}, 'text'],
      ['a template', { body: undefined, template: { name: 'hola', language: 'es', variables: [] } }, 'template'],
    ])('sends %s to the user id in `recipient`, whole and without `to`', async (_name, extra, type) => {
      const result = await createProvider().send(message({ to: USER_ID, ...extra }), channel);
      expect(result.status).toBe('sent');
      expect(sentBody()).toMatchObject({ recipient: USER_ID, type });
      expect(sentBody()).not.toHaveProperty('to');
    });

    it('with a phone the request is the same as always', async () => {
      await createProvider().send(message(), channel);
      expect(sentBody()).toMatchObject({ to: '573001234567' });
      expect(sentBody()).not.toHaveProperty('recipient');
    });

    it('maps 131062 (type not allowed for a user id) to INVALID_RECIPIENT', async () => {
      fetchSpy.mockResolvedValue(metaError(400, 131062));
      await expect(
        createProvider().send(message({ to: USER_ID }), channel),
      ).resolves.toMatchObject({ status: 'failed', error_code: 'INVALID_RECIPIENT', retryable: false });
    });
  });
});

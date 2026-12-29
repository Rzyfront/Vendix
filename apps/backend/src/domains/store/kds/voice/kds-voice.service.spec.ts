import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { VexiSpeechCache } from '../../vexi/vexi-speech.cache';
import { VexiSpeechService } from '../../vexi/vexi-speech.service';
import { KDS_VOICE_TEXT_MAX_LENGTH, SpeakKdsPhraseDto } from './kds-voice.dto';
import { KdsVoiceService } from './kds-voice.service';

/**
 * QUI-1272 — motor de voz y caché REALES; solo se simulan el proveedor, la base
 * y las compuertas del plan. Así se comprueba lo que de verdad cuesta dinero:
 * cuántas veces se llama al proveedor y qué se descuenta.
 */
describe('KdsVoiceService', () => {
  const STORE = 10;
  let storeId: number | undefined;
  let restaurant: Record<string, unknown> | undefined;
  let runSpeech: jest.Mock;
  let access: { canUseAIFeature: jest.Mock };
  let quota: { checkAgentVoice: jest.Mock; consumeAgentVoice: jest.Mock };
  let gate: { isEnforce: jest.Mock };
  let prisma: { store_settings: { findFirst: jest.Mock } };
  let service: KdsVoiceService;

  const expectCode = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).errorCode).toBe(code);
  };

  beforeEach(() => {
    storeId = STORE;
    restaurant = { kds_voice_enabled: true };
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockImplementation(() => ({ store_id: storeId }) as any);

    runSpeech = jest.fn(async () => ({
      success: true,
      audioBase64: Buffer.from('audio').toString('base64'),
      contentType: 'audio/ogg',
    }));
    const globalPrisma = {
      ai_agents: { findUnique: jest.fn().mockResolvedValue(null) },
      ai_engine_applications: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const speech = new VexiSpeechService(
      globalPrisma as any,
      { runSpeech } as any,
      new VexiSpeechCache(),
      {} as any,
    );
    prisma = {
      store_settings: {
        findFirst: jest.fn(async () => ({ settings: { restaurant } })),
      },
    };
    access = { canUseAIFeature: jest.fn().mockResolvedValue({ mode: 'allow' }) };
    quota = {
      checkAgentVoice: jest.fn().mockResolvedValue({ status: 'ok' }),
      consumeAgentVoice: jest.fn().mockResolvedValue(undefined),
    };
    gate = { isEnforce: jest.fn().mockReturnValue(true) };
    service = new KdsVoiceService(
      prisma as any,
      speech,
      access as any,
      quota as any,
      gate as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('genera la frase y descuenta los segundos del cupo de voz de la tienda', async () => {
    const audio = await service.speak('Listo, mesa 4');

    expect(audio.audioBase64).toBeTruthy();
    expect(runSpeech).toHaveBeenCalledTimes(1);
    expect(runSpeech.mock.calls[0][1]).toEqual({ text: 'Listo, mesa 4' });
    const [store, agent, ms] = quota.consumeAgentVoice.mock.calls[0];
    expect([store, agent]).toEqual([STORE, 'vexi']);
    expect(ms).toBeGreaterThan(0);
    expect(prisma.store_settings.findFirst.mock.calls[0][0].where).toEqual({
      store_id: STORE,
    });
  });

  it('la misma frase otra vez sale de la caché: ni genera ni descuenta', async () => {
    await service.speak('Listo, mesa 4');
    await service.speak('Listo, mesa 4');

    expect(runSpeech).toHaveBeenCalledTimes(1);
    expect(quota.consumeAgentVoice).toHaveBeenCalledTimes(1);
  });

  it('dos pantallas que piden el mismo aviso a la vez pagan una sola generación', async () => {
    const [a, b] = await Promise.all([
      service.speak('Nuevo, Ana: un café'),
      service.speak('Nuevo, Ana: un café'),
    ]);

    expect(a).toEqual(b);
    expect(runSpeech).toHaveBeenCalledTimes(1);
    expect(quota.consumeAgentVoice).toHaveBeenCalledTimes(1);
  });

  it('la caché no cruza tiendas aunque la frase sea idéntica', async () => {
    await service.speak('Listo, Ana');
    storeId = 11;
    await service.speak('Listo, Ana');

    expect(runSpeech).toHaveBeenCalledTimes(2);
    expect(quota.consumeAgentVoice.mock.calls.map((c) => c[0])).toEqual([STORE, 11]);
  });

  it.each([
    ['sin la clave', {}],
    ['apagada', { kds_voice_enabled: false }],
    ['con un valor que no es true', { kds_voice_enabled: 'true' }],
    ['con cocina física', { kds_voice_enabled: true, kitchen_mode: 'physical' }],
    ['sin sección restaurant', undefined],
  ])('interruptor %s: rechaza sin tocar al proveedor', async (_label, value) => {
    restaurant = value;
    await expectCode(service.speak('Listo, mesa 4'), 'KDS_VOICE_DISABLED');
    expect(runSpeech).not.toHaveBeenCalled();
  });

  it.each([
    ['encendida', { kds_voice_enabled: true, qr_auto_fire: true }, true],
    ['apagada', { kds_voice_enabled: false }, false],
    ['sin sección restaurant', undefined, false],
    ['con cocina física', { kds_voice_enabled: true, kitchen_mode: 'physical' }, false],
    // QUI-1301 — la cocina híbrida tiene tablero: la voz funciona como en virtual.
    ['con cocina híbrida', { kds_voice_enabled: true, kitchen_mode: 'hybrid' }, true],
  ])('status %s: el interruptor y la voz de la tienda del contexto', async (_label, value, enabled) => {
    restaurant = value;
    expect(await service.status()).toEqual({ enabled, mode: 'device' });
    expect(prisma.store_settings.findFirst.mock.calls[0][0].where).toEqual({ store_id: STORE });
    expect(access.canUseAIFeature).not.toHaveBeenCalled();
  });

  it.each([['vendix', 'vendix'], ['auto', 'auto'], ['otra', 'device']])(
    'status dice la voz de la tienda (%s → %s)',
    async (saved, mode) => {
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { restaurant, voice: { default_mode: saved } },
      });
      expect((await service.status()).mode).toBe(mode);
    },
  );

  it.each([
    ['SUBSCRIPTION_005', 'KDS_VOICE_NOT_IN_PLAN'],
    ['SUBSCRIPTION_006', 'KDS_VOICE_QUOTA_EXHAUSTED'],
    ['SUBSCRIPTION_INTERNAL_ERROR', 'KDS_VOICE_UNAVAILABLE'],
  ])('la compuerta del plan (%s) responde %s', async (reason, code) => {
    access.canUseAIFeature.mockResolvedValue({ mode: 'block', reason });
    await expectCode(service.speak('Listo, mesa 4'), code);
    expect(access.canUseAIFeature).toHaveBeenCalledWith(STORE, 'realtime_voice');
    expect(runSpeech).not.toHaveBeenCalled();
  });

  it.each([
    ['exhausted', 'KDS_VOICE_QUOTA_EXHAUSTED'],
    ['disabled', 'KDS_VOICE_NOT_IN_PLAN'],
  ])('cupo de voz %s responde %s', async (status, code) => {
    quota.checkAgentVoice.mockResolvedValue({ status });
    await expectCode(service.speak('Listo, mesa 4'), code);
    expect(runSpeech).not.toHaveBeenCalled();
  });

  it('si el proveedor falla avisa, no descuenta y la siguiente vez reintenta', async () => {
    runSpeech.mockResolvedValueOnce({ success: false, error: 'bad voice', statusCode: 400 });
    await expectCode(service.speak('Listo, mesa 4'), 'KDS_VOICE_UNAVAILABLE');
    expect(quota.consumeAgentVoice).not.toHaveBeenCalled();

    await service.speak('Listo, mesa 4');
    expect(runSpeech).toHaveBeenCalledTimes(2);
  });

  it('sin tienda en la sesión no hace nada', async () => {
    storeId = undefined;
    await expectCode(service.speak('Listo, mesa 4'), 'STORE_CONTEXT_001');
    await expectCode(service.status(), 'STORE_CONTEXT_001');
    expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
  });
});

describe('SpeakKdsPhraseDto', () => {
  const errors = (text: unknown) =>
    validateSync(plainToInstance(SpeakKdsPhraseDto, { text })).length;

  it('acepta una frase corta y colapsa los espacios', () => {
    expect(errors('Listo, mesa 4')).toBe(0);
    expect(plainToInstance(SpeakKdsPhraseDto, { text: '  Listo,\n mesa  4 ' }).text).toBe(
      'Listo, mesa 4',
    );
  });

  it('rechaza vacío, sin letras, no texto y por encima del tope', () => {
    expect(errors('   ')).toBeGreaterThan(0);
    expect(errors('12 ...')).toBeGreaterThan(0);
    expect(errors(undefined)).toBeGreaterThan(0);
    expect(errors({ a: 1 })).toBeGreaterThan(0);
    expect(errors('a'.repeat(KDS_VOICE_TEXT_MAX_LENGTH))).toBe(0);
    expect(errors('a'.repeat(KDS_VOICE_TEXT_MAX_LENGTH + 1))).toBeGreaterThan(0);
  });
});

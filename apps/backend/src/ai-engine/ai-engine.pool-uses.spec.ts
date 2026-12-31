import { AIEngineService, transcribedSeconds } from './ai-engine.service';
import { RequestContextService } from '../common/context/request-context.service';

/**
 * QUI-1477 — images, voice and dictation spend the store's single AI balance:
 * once, only when they were delivered, and checked before they are created.
 */
describe('AIEngineService: images and voice in the AI balance (QUI-1477)', () => {
  const STORE = 7;

  const build = (key: string, category: string, provider: Record<string, unknown>) => {
    const service = new AIEngineService(
      {
        ai_engine_applications: {
          findUnique: jest.fn().mockResolvedValue({
            key,
            is_active: true,
            config_id: 5,
            model_type: 'image',
            ai_feature_category: category,
            prompt_template: '{{text}}',
            metadata: null,
          }),
        },
      } as any,
      { get: jest.fn() } as any,
      { on: jest.fn() } as any,
      { calculateCost: jest.fn().mockReturnValue(0), logRequest: jest.fn() } as any,
      { emit: jest.fn() } as any,
      { canUseAIFeature: jest.fn().mockResolvedValue({ allowed: true }), consumeAIQuota: jest.fn() } as any,
      { isEnforce: jest.fn().mockReturnValue(false) } as any,
    );
    const pool = {
      assertAvailable: jest.fn().mockResolvedValue(undefined),
      consume: jest.fn().mockResolvedValue(undefined),
      consumeUse: jest.fn().mockResolvedValue(1),
    };
    (service as any).aiPool = pool;
    (service as any).providers.set(5, provider);
    return { service, pool };
  };
  const inStore = <T>(work: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { is_super_admin: false, is_owner: false, store_id: STORE, user_id: 3, request_id: 'req-1' },
      work,
    );
  const IMAGE = { success: true, imageBase64: 'QUJD', model: 'm' };

  describe('images', () => {
    const image = (generateImage: jest.Mock, extra = {}) =>
      build('product_image_generator', 'async_queue', { generateImage, ...extra });

    it('checks that the image fits before calling the provider', async () => {
      const generateImage = jest.fn();
      const { service, pool } = image(generateImage);
      pool.assertAvailable.mockRejectedValue(new Error('no alcanza'));
      await expect(inStore(() => service.runImage('x'))).rejects.toThrow('no alcanza');
      expect(pool.assertAvailable).toHaveBeenCalledWith(STORE, { images: 1 });
      expect(generateImage).not.toHaveBeenCalled();
      expect(pool.consumeUse).not.toHaveBeenCalled();
    });

    it('charges one image after it was saved, with the id of the job', async () => {
      const { service, pool } = image(jest.fn().mockResolvedValue(IMAGE));
      const deliver = jest.fn(async () => {
        expect(pool.consumeUse).not.toHaveBeenCalled();
      });
      await inStore(() => service.runImage('x', {}, undefined, { deliver, chargeId: 'job:9' }));
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(pool.consumeUse.mock.calls).toEqual([[STORE, 'image', 1, 'job:9', { userId: 3 }]]);
      expect(pool.consume).not.toHaveBeenCalled();
    });

    it('an image that failed or could not be saved is not charged', async () => {
      const failed = image(jest.fn().mockResolvedValue({ success: false, error: 'x' }));
      await inStore(() => failed.service.runImage('x'));
      expect(failed.pool.consumeUse).not.toHaveBeenCalled();

      const unsaved = image(jest.fn().mockResolvedValue(IMAGE));
      const deliver = jest.fn().mockRejectedValue(new Error('S3'));
      await expect(
        inStore(() => unsaved.service.runImage('x', {}, undefined, { deliver })),
      ).rejects.toThrow('S3');
      expect(unsaved.pool.consumeUse).not.toHaveBeenCalled();
    });

    const stream = () =>
      image(jest.fn(), {
        generateImageStream: async function* () {
          yield { type: 'partial_image', imageBase64: 'QQ' };
          yield { type: 'completed', imageBase64: 'QUJD' };
          yield { type: 'done' };
        },
      });

    it('stream: charged once although the reader stops at done', async () => {
      const { service, pool } = stream();
      await inStore(async () => {
        for await (const chunk of service.runImageStream('x')) if (chunk.type === 'done') return;
      });
      expect(pool.consumeUse).toHaveBeenCalledTimes(1);
      expect(pool.consumeUse).toHaveBeenCalledWith(STORE, 'image', 1, expect.any(String), expect.anything());
    });

    it('stream: not charged when the reader could not save the image', async () => {
      const { service, pool } = stream();
      await expect(
        inStore(async () => {
          for await (const chunk of service.runImageStream('x'))
            if (chunk.type === 'completed') throw new Error('S3');
        }),
      ).rejects.toThrow('S3');
      expect(pool.consumeUse).not.toHaveBeenCalled();
    });
  });

  describe('voice', () => {
    /** One second of silence, 8 kHz 16-bit mono WAV. */
    const wav = () => {
      const data = 16_000;
      const buffer = Buffer.alloc(44 + data);
      buffer.write('RIFF', 0);
      buffer.writeUInt32LE(36 + data, 4);
      buffer.write('WAVEfmt ', 8);
      buffer.writeUInt32LE(16, 16);
      buffer.writeUInt16LE(1, 20);
      buffer.writeUInt16LE(1, 22);
      buffer.writeUInt32LE(8_000, 24);
      buffer.writeUInt32LE(16_000, 28);
      buffer.writeUInt16LE(2, 32);
      buffer.writeUInt16LE(16, 34);
      buffer.write('data', 36);
      buffer.writeUInt32LE(data, 40);
      return buffer.toString('base64');
    };
    const speech = (response: object) =>
      build('vexi_voice_tts', 'realtime_voice', {
        generateSpeech: jest.fn().mockResolvedValue(response),
      });

    it('charges the real length of the audio', async () => {
      const { service, pool } = speech({ success: true, audioBase64: wav(), contentType: 'audio/wav' });
      await inStore(() => service.runSpeech('x', { text: 'hola' }));
      expect(pool.assertAvailable).toHaveBeenCalledWith(STORE);
      expect(pool.consumeUse.mock.calls).toEqual([
        [STORE, 'voice', 1, expect.stringMatching(/^req-1:.+:pool$/), { userId: 3 }],
      ]);
    });

    it('charges nothing without audio nor for the shared audio of the platform', async () => {
      const silent = speech({ success: true });
      await inStore(() => silent.service.runSpeech('x', { text: 'hola' }));
      expect(silent.pool.consumeUse).not.toHaveBeenCalled();

      const filler = speech({ success: true, audioBase64: wav(), contentType: 'audio/wav' });
      await inStore(() =>
        filler.service.runSpeech('x', { text: 'hola' }, undefined, { platformAudio: true }),
      );
      expect(filler.pool.consumeUse).not.toHaveBeenCalled();
    });
  });

  describe('delivered audio (QUI-1477)', () => {
    const AUDIO = { success: true, audioBase64: 'QUJD', contentType: 'audio/mpeg' };
    const speech = () =>
      build('vexi_voice_tts', 'realtime_voice', {
        generateSpeech: jest.fn().mockResolvedValue(AUDIO),
      });

    it('charges after it was saved, with the id of the job', async () => {
      const { service, pool } = speech();
      const deliver = jest.fn(async () => {
        expect(pool.consumeUse).not.toHaveBeenCalled();
      });
      await inStore(() =>
        service.runSpeech('x', { text: 'hola' }, undefined, { deliver, chargeId: 'step:1' }),
      );
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(pool.consumeUse).toHaveBeenCalledTimes(1);
      expect(pool.consumeUse.mock.calls[0][3]).toBe('step:1');
    });

    it('charges nothing when it could not be saved or nobody hears it', async () => {
      const unsaved = speech();
      await expect(
        inStore(() =>
          unsaved.service.runSpeech('x', { text: 'hola' }, undefined, {
            deliver: () => Promise.reject(new Error('S3')),
          }),
        ),
      ).rejects.toThrow('S3');
      expect(unsaved.pool.consumeUse).not.toHaveBeenCalled();

      const cut = speech();
      await expect(
        inStore(() =>
          cut.service.runSpeech('x', { text: 'hola' }, undefined, { deliver: () => false }),
        ),
      ).resolves.toMatchObject({ success: true });
      expect(cut.pool.consumeUse).not.toHaveBeenCalled();
    });
  });

  describe('audio generated ahead of the voice (QUI-1541)', () => {
    it('charges when it sounds, and nothing when it never does', async () => {
      for (const sounded of [true, false]) {
        const { service, pool } = build('vexi_voice_tts', 'realtime_voice', {
          generateSpeech: jest
            .fn()
            .mockResolvedValue({ success: true, audioBase64: 'QUJD', contentType: 'audio/mpeg' }),
        });
        let sound!: (heard: boolean) => void;
        const heard = new Promise<boolean>((resolve) => (sound = resolve));
        // The audio is handed over at once: only the charge waits.
        await inStore(() =>
          service.runSpeech('x', { text: 'hola' }, undefined, { deliver: () => true, heard }),
        );
        expect(pool.consumeUse).not.toHaveBeenCalled();
        sound(sounded);
        await new Promise((resolve) => setImmediate(resolve));
        expect(pool.consumeUse).toHaveBeenCalledTimes(sounded ? 1 : 0);
      }
    });
  });

  describe('balance check with voice that has not sounded (QUI-1541)', () => {
    it('counts it until it sounds or is silenced', async () => {
      const { service, pool } = build('vexi_voice_tts', 'realtime_voice', {
        generateSpeech: jest
          .fn()
          .mockResolvedValue({ success: true, audioBase64: 'QUJD', contentType: 'audio/mpeg' }),
      });
      const sounds: Array<(heard: boolean) => void> = [];
      const speak = () =>
        inStore(() =>
          service.runSpeech('x', { text: 'hola' }, undefined, {
            heard: new Promise<boolean>((resolve) => sounds.push(resolve)),
          }),
        );
      const settled = () => new Promise((resolve) => setImmediate(resolve));

      await speak();
      expect(pool.assertAvailable).toHaveBeenLastCalledWith(STORE);
      await speak();
      const [, options] = pool.assertAvailable.mock.lastCall;
      expect(options.unheardSeconds).toBeGreaterThan(0);
      await speak();
      expect(pool.assertAvailable.mock.lastCall[1].unheardSeconds).toBeCloseTo(
        options.unheardSeconds * 2,
      );

      sounds[0](true);
      sounds[1](false);
      sounds[2](false);
      await settled();
      await speak();
      expect(pool.assertAvailable).toHaveBeenLastCalledWith(STORE);
    });
  });

  describe('dictation', () => {
    const options = { inputAudio: { data: 'QUJD', format: 'webm' } };
    const dictate = (response: object) =>
      build('vexi_voice_stt', 'realtime_voice', {
        transcribeAudio: jest.fn().mockResolvedValue(response),
      });

    it('charges its seconds and no tokens on top', async () => {
      const { service, pool } = dictate({
        success: true,
        text: 'vende dos cafés',
        usage: { seconds: 12, totalTokens: 900 },
      });
      await inStore(() => service.runTranscription('x', options));
      expect(pool.consumeUse.mock.calls[0].slice(0, 3)).toEqual([STORE, 'dictation', 12]);
      expect(pool.consumeUse).toHaveBeenCalledTimes(1);
      expect(pool.consume).not.toHaveBeenCalled();
    });

    it('the retries of one job carry the same id', async () => {
      const { service, pool } = dictate({ success: true, text: 'hola', usage: { seconds: 2 } });
      await inStore(() => service.runTranscription('x', options, undefined, 'step:2'));
      expect(pool.consumeUse.mock.calls[0][3]).toBe('step:2');
    });

    it('silence is not charged', async () => {
      const { service, pool } = dictate({ success: true, text: '  ' });
      await inStore(() => service.runTranscription('x', options));
      expect(pool.consumeUse).not.toHaveBeenCalled();
    });

    it('estimates the length from the text when the provider does not say it', () => {
      expect(transcribedSeconds({ text: 'a'.repeat(30) }, options)).toBe(2);
    });
  });
});

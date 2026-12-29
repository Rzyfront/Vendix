import { AIChatService } from './ai-chat.service';
import { ChatStreamReplay } from './chat-stream-replay';
import { RequestContextService } from '../../../common/context/request-context.service';
import { VendixHttpException } from '../../../common/errors';

/**
 * T14 — cupos por agente en el chat.
 *
 * - La voz de lectura se decide por agente: sin voz en el plan o con el cupo
 *   agotado la respuesta llega en texto con su aviso; cada segmento generado
 *   se mide en milisegundos con dedup por stream y segmento.
 * - Con una ventana de la bolsa de IA de la tienda agotada (cuotas-ia-planes),
 *   el asistente lo dice al crear el turno (HTTP con mensaje claro), nunca
 *   al reconectar el stream.
 */
const context = {
  store_id: 1,
  organization_id: 2,
  user_id: 3,
  is_super_admin: false,
  is_owner: true,
  roles: ['owner'],
};

type Internals = {
  resolveTurnVoice(
    agentKey: string | null,
    streamId: string,
    streamStartedAt: number,
  ): Promise<{
    speak: boolean;
    agentKey: string | null;
    notice?: { type: string; code: string; message: string };
    meter?: (seconds: number, index: number) => void;
  }>;
  assertTurnAiPool(finishing?: boolean): Promise<void>;
  turnPoolNotice(
    errorCode?: string,
  ): Promise<{ key: string; message: string } | undefined>;
};

/**
 * `AIChatService & Internals` collapses to `never` because both methods are
 * private on the class; the mapped `Omit` keeps only the public surface.
 */
type TestableChatService = Omit<AIChatService, keyof Internals> & Internals;

function serviceWith(fields: Record<string, unknown>): TestableChatService {
  return Object.assign(
    Object.create(AIChatService.prototype) as AIChatService,
    { logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() } },
    fields,
  ) as unknown as TestableChatService;
}

async function collect(generator: AsyncGenerator<unknown>): Promise<unknown[]> {
  const result: unknown[] = [];
  for await (const frame of generator) result.push(frame);
  return result;
}

describe('AIChatService — voz por agente (T14)', () => {
  const quota = (status: string) => ({
    checkAgentVoice: jest
      .fn()
      .mockResolvedValue({ status, cap: 3600, used: 0 }),
    consumeAgentVoice: jest.fn().mockResolvedValue(undefined),
  });

  it('cupo de voz agotado: la respuesta va en texto con «Tu tienda se quedó sin saldo de IA para la voz»', async () => {
    const agentQuota = quota('exhausted');
    const service = serviceWith({ agentQuota });

    const gate = await RequestContextService.run(context, () =>
      service.resolveTurnVoice('vexi', 'stream-1', 1000),
    );

    expect(agentQuota.checkAgentVoice).toHaveBeenCalledWith(1, 'vexi');
    expect(gate).toEqual({
      speak: false,
      agentKey: 'vexi',
      notice: {
        type: 'voice_notice',
        code: 'voice_quota_exhausted',
        message: 'Tu tienda se quedó sin saldo de IA para la voz',
      },
    });
  });

  it('voz fuera del plan de ese agente: texto con el aviso del agente', async () => {
    const service = serviceWith({ agentQuota: quota('disabled') });

    const gate = await RequestContextService.run(context, () =>
      service.resolveTurnVoice('vex', 'stream-1', 1000),
    );

    expect(gate.speak).toBe(false);
    expect(gate.notice).toEqual({
      type: 'voice_notice',
      code: 'voice_not_in_plan',
      message: 'Tu plan no incluye la lectura en voz de Vex.',
    });
  });

  it('con voz: mide cada segmento generado en ms con dedup por stream y segmento', async () => {
    const agentQuota = quota('ok');
    const service = serviceWith({ agentQuota });

    const gate = await RequestContextService.run(context, () =>
      service.resolveTurnVoice('vex', 'stream-9', 1234),
    );
    expect(gate.speak).toBe(true);
    expect(gate.notice).toBeUndefined();

    gate.meter?.(2.6124, 3);
    expect(agentQuota.consumeAgentVoice).toHaveBeenCalledWith(
      1,
      'vex',
      2612,
      'stream-9:tts:1234:3',
    );
  });

  it('un fallo del medidor no rompe el turno', async () => {
    const agentQuota = quota('ok');
    agentQuota.consumeAgentVoice.mockRejectedValue(new Error('redis down'));
    const service = serviceWith({ agentQuota });

    const gate = await RequestContextService.run(context, () =>
      service.resolveTurnVoice('vexi', 'stream-1', 1),
    );

    expect(() => gate.meter?.(1, 0)).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('decisión no disponible: habla como antes de T14, sin aviso falso', async () => {
    const service = serviceWith({ agentQuota: quota('unavailable') });

    const gate = await RequestContextService.run(context, () =>
      service.resolveTurnVoice('vexi', 'stream-1', 1),
    );

    expect(gate.speak).toBe(true);
    expect(gate.notice).toBeUndefined();
  });

  it('sin servicio de cupos o con un agente sin cupo propio: comportamiento previo', async () => {
    const withoutQuota = serviceWith({});
    const other = quota('disabled');
    const withOtherAgent = serviceWith({ agentQuota: other });

    await RequestContextService.run(context, async () => {
      await expect(
        withoutQuota.resolveTurnVoice('vexi', 's', 1),
      ).resolves.toEqual({ speak: true, agentKey: 'vexi' });
      await expect(
        withOtherAgent.resolveTurnVoice('support_bot', 's', 1),
      ).resolves.toEqual({ speak: true, agentKey: 'support_bot' });
    });
    expect(other.checkAgentVoice).not.toHaveBeenCalled();
  });
});

describe('AIChatService — bolsa de IA antes del turno (cuotas-ia-planes)', () => {
  it('ventana llena: corta con el error de la bolsa, para Vex y Vexi', async () => {
    const paused = new Error('Tu tienda alcanzó el tope de IA de 5 horas de su plan.');
    const assertAvailable = jest.fn().mockRejectedValue(paused);
    const service = serviceWith({ aiPool: { assertAvailable } });

    const error = await RequestContextService.run(context, () =>
      service.assertTurnAiPool().catch((e: unknown) => e),
    );

    expect(error).toBe(paused);
    expect(assertAvailable).toHaveBeenCalledWith(context.store_id);
  });

  it('sin tienda en contexto o sin bolsa no chequea', async () => {
    await expect(serviceWith({}).assertTurnAiPool()).resolves.toBeUndefined();
    const assertAvailable = jest.fn();
    await RequestContextService.run({ ...context, store_id: undefined }, () =>
      expect(
        serviceWith({ aiPool: { assertAvailable } }).assertTurnAiPool(),
      ).resolves.toBeUndefined(),
    );
    expect(assertAvailable).not.toHaveBeenCalled();
  });

  it('el prechequeo corre al crear el turno y no deja crear el intent', async () => {
    const create = jest.fn().mockResolvedValue('stream-1');
    const assertTurnAiPool = jest
      .fn()
      .mockRejectedValue(new Error('cupo agotado'));
    const service = serviceWith({
      getConversation: jest
        .fn()
        .mockResolvedValue({ id: 7, metadata: { agent_key: 'vex' }, status: 'active' }),
      assertVexTurnAccess: jest.fn().mockResolvedValue(undefined),
      assertTurnAiPool,
      streamIntents: { create },
    });

    await expect(
      RequestContextService.run(context, () =>
        service.createStreamIntent(7, { content: 'hola' } as never),
      ),
    ).rejects.toThrow('cupo agotado');
    expect(assertTurnAiPool).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('QUI-1473: solo la continuación automática de una tarea sigue como el mismo mensaje', async () => {
    const assertAvailable = jest.fn().mockResolvedValue(undefined);
    const service = serviceWith({
      aiPool: { assertAvailable },
      getConversation: jest
        .fn()
        .mockResolvedValue({ id: 7, metadata: { agent_key: 'vex' }, status: 'active' }),
      assertVexTurnAccess: jest.fn().mockResolvedValue(undefined),
      assertConversationFree: jest.fn().mockResolvedValue(undefined),
      streamIntents: { create: jest.fn().mockResolvedValue('stream-1') },
    });
    await RequestContextService.run(context, async () => {
      await service.createStreamIntent(7, { continuation: 'resume' } as never);
      await service.createStreamIntent(7, { content: 'otra cosa' } as never);
    });
    expect(assertAvailable.mock.calls).toEqual([
      [context.store_id, { finishing: true }],
      [context.store_id],
    ]);
  });

  it('QUI-1473: el aviso acompaña el cierre y nunca lo rompe', async () => {
    const notice = { key: 'k', message: 'Se renueva en 2 h.' };
    const noticeAfterMessage = jest.fn().mockResolvedValue(notice);
    const service = serviceWith({ aiPool: { noticeAfterMessage } });
    await RequestContextService.run(context, async () => {
      await expect(service.turnPoolNotice()).resolves.toEqual(notice);
      // El turno que se cortó por el tope ya lo dijo en su texto.
      await expect(service.turnPoolNotice('AI_POOL_001')).resolves.toBeUndefined();
      noticeAfterMessage.mockRejectedValue(new Error('redis'));
      await expect(service.turnPoolNotice()).resolves.toBeUndefined();
    });
    expect(noticeAfterMessage).toHaveBeenCalledTimes(2);
  });

  it('reconectar el stream no vuelve a chequear el cupo (el turno que gastó el último mensaje sigue vivo)', async () => {
    const assertTurnAiPool = jest.fn();
    const service = serviceWith({
      streamReplay: new ChatStreamReplay(),
      executeMessageStream: jest.fn(async function* () {
        yield { type: 'done' };
      }),
      getConversation: jest
        .fn()
        .mockResolvedValue({ id: 7, metadata: { agent_key: 'vex' }, status: 'active' }),
      assertVexTurnAccess: jest.fn().mockResolvedValue(undefined),
      assertTurnAiPool,
    });

    await RequestContextService.run(context, async () => {
      await collect(service.sendMessageStream(7, 'opaque'));
      await collect(
        service.sendMessageStream(7, 'opaque', undefined, {
          after_sequence: 1,
        }),
      );
    });
    expect(assertTurnAiPool).not.toHaveBeenCalled();
  });
});

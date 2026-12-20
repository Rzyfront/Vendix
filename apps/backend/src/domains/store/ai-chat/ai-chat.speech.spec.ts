import { GUARDS_METADATA } from '@nestjs/common/constants';
import { RequestContextService } from '@common/context/request-context.service';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { VexEnabledGuard } from '../vex/guards/vex-enabled.guard';
import { AiAccessGuard } from '../subscriptions/guards/ai-access.guard';
import { AIChatController } from './ai-chat.controller';
import { AIChatService } from './ai-chat.service';

/**
 * QUI-1298 (M3) — `POST /store/ai-chat/speech`:
 * permite probar/leer la voz Vendix de Vexi con los mismos permisos del chat
 * (cualquier usuario de la tienda, sin exigir `@Roles(OWNER, ADMIN)` ni
 * `VexEnabledGuard`), respetando `AiAccessGuard('realtime_voice')` y el cupo
 * mensual compartido de voz.
 */
describe('AIChatController & AIChatService — speech de Vexi (QUI-1298 M3)', () => {
  const staffContext = {
    store_id: 11,
    organization_id: 4,
    user_id: 22,
    is_super_admin: false,
    is_owner: false,
    roles: ['cashier'],
  };

  it('el endpoint /store/ai-chat/speech no exige OWNER/ADMIN ni VexEnabledGuard y sí AiAccessGuard', () => {
    const classRoles = Reflect.getMetadata(ROLES_KEY, AIChatController);
    const methodRoles = Reflect.getMetadata(
      ROLES_KEY,
      AIChatController.prototype.synthesizeSpeech,
    );
    const classGuards =
      (Reflect.getMetadata(GUARDS_METADATA, AIChatController) as unknown[]) ?? [];
    const methodGuards =
      (Reflect.getMetadata(
        GUARDS_METADATA,
        AIChatController.prototype.synthesizeSpeech,
      ) as unknown[]) ?? [];

    expect(classRoles).toBeUndefined();
    expect(methodRoles).toBeUndefined();
    expect(classGuards).not.toContain(VexEnabledGuard);
    expect(methodGuards).not.toContain(VexEnabledGuard);
    expect(methodGuards).toContain(AiAccessGuard);
  });

  function makeService(voiceStatus: 'ok' | 'exhausted' | 'disabled') {
    const speech = {
      synthesizeText: jest.fn(async (_text: string, opts: any) => {
        opts?.meter?.(1.75, 0);
        return {
          frames: [
            { index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' },
          ],
          complete: true,
        };
      }),
    };
    const agentQuota = {
      checkAgentVoice: jest.fn(async () => ({
        status: voiceStatus,
        cap: 1800,
        used: voiceStatus === 'exhausted' ? 1800 : 0,
      })),
      consumeAgentVoice: jest.fn(async () => undefined),
    };
    // Instancia mínima con solo los colaboradores que usa `synthesizeVexiSpeech`.
    const service = Object.create(AIChatService.prototype) as AIChatService;
    (service as any).speech = speech;
    (service as any).agentQuota = agentQuota;
    (service as any).logger = { warn: jest.fn(), log: jest.fn(), debug: jest.fn() };
    return { service, speech, agentQuota };
  }

  it('sintetiza y mide con agente vexi para un usuario no dueño/admin', async () => {
    const { service, speech, agentQuota } = makeService('ok');
    const controller = new AIChatController(
      service,
      { success: (data: unknown) => ({ success: true, data }) } as any,
      {} as any,
    );

    const res: any = await RequestContextService.run(staffContext, () =>
      controller.synthesizeSpeech({ text: 'Así suena la lectura en voz.' }),
    );

    expect(agentQuota.checkAgentVoice).toHaveBeenCalledWith(11, 'vexi');
    expect(speech.synthesizeText).toHaveBeenCalledWith(
      'Así suena la lectura en voz.',
      expect.objectContaining({ agentKey: 'vexi' }),
    );
    expect(agentQuota.consumeAgentVoice).toHaveBeenCalledWith(
      11,
      'vexi',
      1750,
      expect.stringContaining('chat-speech-'),
    );
    expect(res.data).toEqual({
      segments: [{ index: 0, audio_base64: 'QUJD', content_type: 'audio/mpeg' }],
      complete: true,
    });
  });

  it('cupo agotado: responde 429 voice_quota_exhausted y no llama al modelo de voz', async () => {
    const { service, speech } = makeService('exhausted');

    await expect(
      RequestContextService.run(staffContext, () =>
        service.synthesizeVexiSpeech('Hola'),
      ),
    ).rejects.toMatchObject({
      errorCode: 'voice_quota_exhausted',
      status: 429,
    });
    expect(speech.synthesizeText).not.toHaveBeenCalled();
  });

  it('voz fuera del plan: responde 403 voice_not_in_plan y no llama al modelo de voz', async () => {
    const { service, speech } = makeService('disabled');

    await expect(
      RequestContextService.run(staffContext, () =>
        service.synthesizeVexiSpeech('Hola'),
      ),
    ).rejects.toMatchObject({
      errorCode: 'voice_not_in_plan',
      status: 403,
    });
    expect(speech.synthesizeText).not.toHaveBeenCalled();
  });
});

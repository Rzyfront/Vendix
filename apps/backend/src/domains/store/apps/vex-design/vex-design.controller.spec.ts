jest.mock('../../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { BadRequestException } from '@nestjs/common';
import { firstValueFrom, toArray } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  APP_PAGE_SCHEMA_VERSION,
  AppPageDocument,
} from '../shared/app-page.contract';
import { VexDesignController } from './vex-design.controller';
import { VexDesignService } from './vex-design.service';

function sampleDraft(): AppPageDocument {
  return {
    schema_version: APP_PAGE_SCHEMA_VERSION,
    hero: { title: 'Producto estrella' },
    blocks: [],
  };
}

describe('VexDesignController (F4 endpoint y SSE)', () => {
  const ctx = {
    store_id: 22,
    organization_id: 5,
    user_id: 88,
    roles: ['owner'],
    permissions: ['store:apps:manage'],
  } as any;

  let service: VexDesignService;
  let chatService: {
    createConversation: jest.Mock;
    getConversation: jest.Mock;
    createDesignStreamIntent: jest.Mock;
    sendMessageStream: jest.Mock;
  };
  let responseService: { success: jest.Mock };
  let controller: VexDesignController;

  beforeEach(() => {
    const prisma = {
      store_apps: { findFirst: jest.fn().mockResolvedValue(null) },
      store_app_media: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    service = new VexDesignService(prisma as any);
    chatService = {
      createConversation: jest.fn().mockResolvedValue({ id: 901 }),
      getConversation: jest.fn().mockResolvedValue({
        id: 901,
        metadata: { agent_key: 'vex', surface: 'apps_design' },
      }),
      createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
      sendMessageStream: jest.fn(),
    };
    responseService = {
      success: jest.fn((data, message) => ({ success: true, data, message })),
    };
    controller = new VexDesignController(
      service,
      chatService as any,
      responseService as any,
    );
  });

  it('rechaza apps sin chat de diseño en createStreamIntent, streamDesignChat, discardLast y resetConversation', async () => {
    await RequestContextService.run(ctx, async () => {
      await expect(
        controller.createStreamIntent('ecommerce', {
          content: 'Cambia el fondo',
          draft: sampleDraft() as any,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(() =>
        controller.streamDesignChat('ecommerce', '901', 'stream-xyz'),
      ).toThrow(BadRequestException);

      await expect(
        controller.discardLast('ecommerce', 901),
      ).rejects.toThrow(BadRequestException);

      await expect(
        controller.resetConversation('ecommerce', 901),
      ).rejects.toThrow(BadRequestException);
    });
  });

  it('crea conversación Vex marcada como superficie de diseño, sincroniza el borrador y acota las herramientas', async () => {
    await RequestContextService.run(ctx, async () => {
      const res = await controller.createStreamIntent('product_page', {
        content: 'Pon el fondo oscuro',
        draft: sampleDraft() as any,
      });

      expect(chatService.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({ agent_key: 'vex' }),
        expect.objectContaining({
          surface: 'apps_design',
          app_kind: 'product_page',
        }),
      );
      expect(chatService.createDesignStreamIntent).toHaveBeenCalledWith(
        901,
        'Pon el fondo oscuro',
        expect.objectContaining({
          app_kind: 'product_page',
          allowed_tools: [
            'vex_design_read',
            'vex_design_patch',
            'vex_design_discard',
            'vex_design_propose_store_logo',
            'get_store_settings',
            'finish_turn',
          ],
        }),
      );
      expect(res.data.conversation_id).toBe(901);
      expect(res.data.stream_id).toBe('stream-xyz');
    });
  });

  it('QUI-1091: acepta landing en la ruta :kind (borrador CrmLandingDocument) y sigue rechazando ecommerce', async () => {
    await RequestContextService.run(ctx, async () => {
      const res = await controller.createStreamIntent('landing', {
        content: 'Pon el formulario antes de las preguntas frecuentes',
        draft: {
          schema_version: 1,
          blocks: [
            { id: 'faq', type: 'faq', props: {} },
            { id: 'contact', type: 'contact', props: {} },
          ],
        },
      });
      expect(chatService.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({ agent_key: 'vex' }),
        expect.objectContaining({ surface: 'apps_design', app_kind: 'landing' }),
      );
      expect(chatService.createDesignStreamIntent).toHaveBeenCalledWith(
        901,
        expect.any(String),
        expect.objectContaining({
          app_kind: 'landing',
          prompt_context: expect.stringContaining('Landing page (landing)'),
        }),
      );
      expect(res.data.draft.blocks.map((b: any) => b.id)).toEqual(['faq', 'contact']);

      await expect(
        controller.createStreamIntent('ecommerce', { content: 'x' }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  it('media_ids: solo fotos de la tienda llegan al contexto del turno', async () => {
    const mediaFindMany = (service as any).prisma.store_app_media.findMany as jest.Mock;
    mediaFindMany.mockImplementation(({ where }: any) =>
      Promise.resolve(where.id ? [{ id: 31, alt: 'Mi logo' }] : []),
    );
    await RequestContextService.run(ctx, async () => {
      await controller.createStreamIntent('product_page', {
        content: 'Usa esta foto como logo',
        draft: sampleDraft() as any,
        media_ids: [31, 777],
      });
      const context = chatService.createDesignStreamIntent.mock.calls[0][2];
      expect(context.prompt_context).toContain('media_id=31 (Mi logo)');
      expect(context.prompt_context).not.toContain('media_id=777');
      expect(mediaFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [31, 777] }, store_id: 22 }),
        }),
      );
    });
  });

  it('rechaza reutilizar un conversation_id que pertenece a otro agente (ej. vexi)', async () => {
    chatService.getConversation.mockResolvedValueOnce({
      id: 777,
      metadata: { agent_key: 'vexi' },
    });

    await RequestContextService.run(ctx, async () => {
      await expect(
        controller.createStreamIntent('product_page', {
          conversation_id: 777,
          content: 'Cambia el color',
          draft: sampleDraft() as any,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('rechaza un hilo del chat general de Vex o de otra app aunque el agente sea vex', async () => {
    chatService.getConversation.mockResolvedValueOnce({
      id: 778,
      metadata: { agent_key: 'vex', surface: 'admin_chat' },
    });
    await RequestContextService.run(ctx, async () => {
      await expect(
        controller.createStreamIntent('product_page', {
          conversation_id: 778,
          content: 'Cambia el color',
          draft: sampleDraft() as any,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    chatService.getConversation.mockResolvedValueOnce({
      id: 779,
      metadata: {
        agent_key: 'vex',
        surface: 'apps_design',
        app_kind: 'booking',
      },
    });
    await RequestContextService.run(ctx, async () => {
      await expect(
        controller.createStreamIntent('product_page', {
          conversation_id: 779,
          content: 'Cambia el color',
          draft: sampleDraft() as any,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('rechaza un mensaje vacío antes de crear el turno', async () => {
    await RequestContextService.run(ctx, async () => {
      await expect(
        controller.createStreamIntent('product_page', {
          content: '   ',
          draft: sampleDraft() as any,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('emite el frame design_draft tras un tool_result exitoso de vex_design_patch y exige expectedDesignAppKind', async () => {
    await service.initOrSyncSession({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      appKind: 'product_page',
      draft: sampleDraft(),
    });
    await service.patchDraft(ctx.store_id, 901, {
      op: 'set_theme',
      tokens: { surface_color: '#0F172A' },
    });

    chatService.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'tool_result',
        tool: {
          id: 'tc-1',
          name: 'vex_design_patch',
          summary: 'ok',
          failed: false,
        },
      };
      yield { type: 'text', content: 'Listo.' };
      yield { type: 'done' };
    });

    const events = await RequestContextService.run(ctx, () =>
      firstValueFrom(
        controller
          .streamDesignChat('product_page', '901', 'stream-xyz')
          .pipe(toArray()),
      ),
    );

    expect(chatService.sendMessageStream).toHaveBeenCalledWith(
      901,
      'stream-xyz',
      expect.any(AbortSignal),
      {},
      { expectedDesignAppKind: 'product_page' },
    );

    const payloads = events
      .filter((e) => e.type === 'ai-chunk')
      .map((e) => JSON.parse(String(e.data)));

    const designFrame = payloads.find((p) => p.type === 'design_draft');
    expect(designFrame).toBeDefined();
    expect(designFrame.app_kind).toBe('product_page');
    expect(designFrame.document.theme.surface_color).toBe('#0F172A');
    expect(designFrame.history_depth).toBe(1);
    expect(designFrame.can_discard).toBe(true);
  });

  it('QUI-1091: tras proponer el logo emite la tarjeta de confirmación y solo el endpoint de confirmar aplica', async () => {
    const prisma = (service as any).prisma;
    prisma.store_app_media.findFirst.mockResolvedValue({
      id: 31,
      alt: 'Logo',
      s3_key: 'stores/22/apps/logo.png',
      public_token: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    });
    prisma.stores = { findFirst: jest.fn().mockResolvedValue({ logo_url: null }) };
    await service.initOrSyncSession({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      appKind: 'store_home',
      draft: sampleDraft(),
    });
    await service.proposeStoreLogo(ctx.store_id, 901, 31);

    chatService.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'tool_result',
        tool: { id: 'tc-9', name: 'vex_design_propose_store_logo', summary: 'ok', failed: false },
      };
      yield { type: 'done' };
    });
    const events = await RequestContextService.run(ctx, () =>
      firstValueFrom(controller.streamDesignChat('store_home', '901', 'stream-xyz').pipe(toArray())),
    );
    const frame = events
      .filter((e) => e.type === 'ai-chunk')
      .map((e) => JSON.parse(String(e.data)))
      .find((p) => p.type === 'design_store_logo_proposal');
    expect(frame).toEqual(
      expect.objectContaining({ app_kind: 'store_home', media_id: 31, proposal_id: expect.any(String) }),
    );

    const confirm = jest
      .spyOn(service, 'confirmStoreLogo')
      .mockResolvedValue({ ok: true, media_id: 31, summary: 'Logo de la tienda en línea' });
    const res = await RequestContextService.run(ctx, () =>
      controller.confirmStoreLogo('store_home', 901, { proposal_id: frame.proposal_id }),
    );
    expect(confirm).toHaveBeenCalledWith({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      proposalId: frame.proposal_id,
    });
    expect(res).toEqual(expect.objectContaining({ success: true }));

    confirm.mockResolvedValue({ ok: false, error: 'No hay un cambio de logo pendiente de confirmar.' });
    await expect(
      RequestContextService.run(ctx, () =>
        controller.confirmStoreLogo('store_home', 901, { proposal_id: 'x' }),
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('no emite design_draft cuando el tool_result viene con failed: true', async () => {
    await service.initOrSyncSession({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      appKind: 'product_page',
      draft: sampleDraft(),
    });

    chatService.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'tool_result',
        tool: {
          id: 'tc-err',
          name: 'vex_design_patch',
          summary: 'Propiedad no permitida',
          failed: true,
        },
      };
      yield { type: 'done' };
    });

    const events = await RequestContextService.run(ctx, () =>
      firstValueFrom(
        controller
          .streamDesignChat('product_page', '901', 'stream-xyz')
          .pipe(toArray()),
      ),
    );

    const payloads = events
      .filter((e) => e.type === 'ai-chunk')
      .map((e) => JSON.parse(String(e.data)));
    expect(payloads.some((p) => p.type === 'design_draft')).toBe(false);
  });

  it('tras vex_design_discard propaga el touched_block_id de la entrada descartada y no del tope restante', async () => {
    await service.initOrSyncSession({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      appKind: 'product_page',
      draft: {
        schema_version: APP_PAGE_SCHEMA_VERSION,
        hero: { title: 'Producto estrella' },
        blocks: [
          {
            id: 'benefits',
            type: 'benefits',
            enabled: true,
            props: { title: 'Beneficios' },
          },
        ],
      },
    });
    // Cambio 1 toca `benefits` (quedará como tope restante).
    await service.patchDraft(ctx.store_id, 901, {
      op: 'set_block_prop',
      block_id: 'benefits',
      prop: 'title',
      value: 'Beneficios editados',
    });
    // Cambio 2 toca `hero` (será la entrada descartada).
    await service.patchDraft(ctx.store_id, 901, {
      op: 'set_block_prop',
      block_id: 'hero',
      prop: 'title',
      value: 'Portada editada',
    });
    // El tool descartó el cambio 2 antes de emitir su `tool_result`.
    await service.discardLast(ctx.store_id, 901, 'product_page');

    chatService.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'tool_result',
        tool: {
          id: 'tc-undo',
          name: 'vex_design_discard',
          summary: 'descartado',
          failed: false,
        },
      };
      yield { type: 'done' };
    });

    const events = await RequestContextService.run(ctx, () =>
      firstValueFrom(
        controller
          .streamDesignChat('product_page', '901', 'stream-xyz')
          .pipe(toArray()),
      ),
    );

    const payloads = events
      .filter((e) => e.type === 'ai-chunk')
      .map((e) => JSON.parse(String(e.data)));
    const discardFrame = payloads.find((p) => p.type === 'design_draft');
    expect(discardFrame).toBeDefined();
    expect(discardFrame.op).toBe('discard');
    expect(discardFrame.touched_block_id).toBe('hero');
    expect(discardFrame.history_depth).toBe(1);
    expect(discardFrame.document.hero.title).toBe('Producto estrella');
  });

  it('corta con error y no emite design_draft en cruce de app (cross-app)', async () => {
    // Sesión creada para `product_page`, pero el stream se abre por `:kind = booking`.
    await service.initOrSyncSession({
      storeId: ctx.store_id,
      userId: ctx.user_id,
      conversationId: 901,
      appKind: 'product_page',
      draft: sampleDraft(),
    });

    chatService.sendMessageStream.mockImplementation(async function* (
      _convId: number,
      _streamId: string,
      _signal: AbortSignal,
      _replay: unknown,
      opts: { expectedDesignAppKind?: string },
    ) {
      if (opts?.expectedDesignAppKind !== 'product_page') {
        yield {
          type: 'error',
          error:
            'El stream no corresponde a una sesión de diseño válida para esta app.',
        };
        return;
      }
      yield { type: 'done' };
    });

    const events = await RequestContextService.run(ctx, () =>
      firstValueFrom(
        controller
          .streamDesignChat('booking', '901', 'stream-xyz')
          .pipe(toArray()),
      ),
    );

    const payloads = events
      .filter((e) => e.type === 'ai-chunk')
      .map((e) => JSON.parse(String(e.data)));
    expect(payloads).toEqual([
      {
        type: 'error',
        error:
          'El stream no corresponde a una sesión de diseño válida para esta app.',
      },
    ]);
  });

  describe('QUI-1092: interruptor vex_editor_enabled del plan', () => {
    it('plan sin Vex en editores: el handshake responde 403 con el paywall y no crea conversación', async () => {
      const denied = new VendixHttpException(
        ErrorCodes.PLAN_MODULE_NOT_INCLUDED,
        'sin Vex',
        { reason: 'vex_editor' },
      );
      const planFeatures = { assertIncludes: jest.fn().mockRejectedValue(denied) };
      const gated = new VexDesignController(
        service,
        chatService as any,
        responseService as any,
        planFeatures as any,
      );
      await RequestContextService.run(ctx, async () => {
        await expect(
          gated.createStreamIntent('product_page', {
            content: 'Pon el fondo oscuro',
            draft: sampleDraft() as any,
          }),
        ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });
      });
      expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', ctx.store_id);
      expect(chatService.createConversation).not.toHaveBeenCalled();
      expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
    });

    it('plan con Vex en editores: el handshake sigue igual', async () => {
      const planFeatures = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
      const gated = new VexDesignController(
        service,
        chatService as any,
        responseService as any,
        planFeatures as any,
      );
      await RequestContextService.run(ctx, async () => {
        await gated.createStreamIntent('product_page', {
          content: 'Pon el fondo oscuro',
          draft: sampleDraft() as any,
        });
      });
      expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', ctx.store_id);
      expect(chatService.createDesignStreamIntent).toHaveBeenCalled();
    });
  });
});

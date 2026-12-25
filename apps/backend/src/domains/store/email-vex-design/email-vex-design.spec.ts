jest.mock('../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { firstValueFrom, toArray } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { EmailVexDesignController } from './email-vex-design.controller';
import { EmailVexDesignService } from './email-vex-design.service';
import {
  VEX_EMAIL_DESIGN_CONVERSATION_SURFACE,
  emailDesignKind,
} from './email-vex-design.types';

const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:email_templates:write'],
} as any;
const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

const A = '<mjml><mj-body><mj-section><mj-column><mj-text>A</mj-text></mj-column></mj-section></mj-body></mjml>';
const B = '<mjml><mj-body><mj-section><mj-column><mj-text>B {{store.name}}</mj-text></mj-column></mj-section></mj-body></mjml>';

describe('EmailVexDesignService (borrador de «Diseñar con Vex»)', () => {
  const init = (service: EmailVexDesignService, over: Record<string, unknown> = {}) =>
    service.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 1, templateKey: 'new',
      draft: { subject: 'S', mjml: A }, ...over,
    } as any);

  it('aplicar y luego deshacer devuelve el borrador previo', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    const applied = await service.apply(22, 1, B, 'Nuevo asunto', 'Cambié el texto');
    expect(applied).toEqual(expect.objectContaining({ ok: true, mjml: B, subject: 'Nuevo asunto', history_depth: 1 }));

    const undone = await service.discardLast(22, 1);
    expect(undone).toEqual(expect.objectContaining({ ok: true, mjml: A, subject: 'S', history_depth: 0, can_discard: false }));
  });

  it('limita la pila de deshacer a 20 cambios', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    for (let i = 0; i < 25; i++) await service.apply(22, 1, B.replace('B', `B${i}`), undefined, `c${i}`);
    expect((await service.getState(22, 1))?.history_depth).toBe(20);
  });

  it('una edición manual entre turnos limpia la pila y Deshacer con otro borrador conserva el del diseñador', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    await service.apply(22, 1, B, undefined, 'x');
    const kept = await service.discardLast(22, 1, { subject: 'Manual', mjml: A });
    expect(kept).toEqual(expect.objectContaining({ ok: true, kept_editor_draft: true, mjml: A, subject: 'Manual', history_depth: 0 }));

    await service.apply(22, 1, B, undefined, 'y');
    const synced = await init(service, { draft: { subject: 'Otro', mjml: A } });
    expect(synced.history).toEqual([]);
  });

  it('aísla sesiones por tienda y bloquea otra plantilla u otro usuario', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    expect(await service.getState(99, 1)).toBeNull();
    await expect(init(service, { templateKey: '7' })).rejects.toThrow('otra plantilla');
    await expect(init(service, { userId: 1 })).rejects.toThrow('otro usuario');
  });

  it('reset borra la sesión', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    await service.reset(22, 1);
    expect(await service.getState(22, 1)).toBeNull();
  });

  it('el contexto del turno lista las variables del catálogo y las reglas de MJML', async () => {
    const service = new EmailVexDesignService();
    await init(service);
    const context = (await service.buildPromptContext(22, 1))!;
    expect(context).toContain('{{store.logo_url}}');
    expect(context).toContain('{{store.url}}');
    expect(context).toContain('mj-raw');
    expect(context).toContain('600 px');
  });
});

describe('EmailVexDesignController (alcance del turno)', () => {
  const build = () => {
    const service = new EmailVexDesignService();
    const chatService = {
      assertAiPoolAvailable: jest.fn().mockResolvedValue(undefined),
      createConversation: jest.fn().mockResolvedValue({ id: 901 }),
      getConversation: jest.fn().mockResolvedValue({
        id: 901,
        metadata: { agent_key: 'vex', surface: VEX_EMAIL_DESIGN_CONVERSATION_SURFACE, app_kind: emailDesignKind('new') },
      }),
      createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
      sendMessageStream: jest.fn(),
    };
    const planFeatures = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
    const responseService = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const templates = { storedVariableBaseline: jest.fn().mockResolvedValue([]) };
    const controller = new EmailVexDesignController(
      service,
      chatService as any,
      responseService as any,
      templates as any,
      planFeatures as any,
    );
    return { controller, chatService, planFeatures, service };
  };
  const draft = { subject: 'S', mjml: A };

  it('arma el contexto con el borrador y limita el turno a vex_email_*', async () => {
    const { controller, chatService, planFeatures } = build();
    const res: any = await inContext(() =>
      controller.createStreamIntent('new', { content: 'Haz una promo de Navidad', draft } as any),
    );
    expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', 22);
    expect(chatService.createConversation).toHaveBeenCalledWith(
      expect.objectContaining({ agent_key: 'vex' }),
      expect.objectContaining({ surface: VEX_EMAIL_DESIGN_CONVERSATION_SURFACE, app_kind: 'email_template:new' }),
    );
    const [convId, content, designContext] = chatService.createDesignStreamIntent.mock.calls[0];
    expect(convId).toBe(901);
    expect(content).toBe('Haz una promo de Navidad');
    expect(designContext.app_kind).toBe('email_template:new');
    expect(designContext.prompt_context).toContain('Asunto actual: «S»');
    const nonEmail = designContext.allowed_tools.filter((t: string) => !t.startsWith('vex_email_'));
    expect(nonEmail).toEqual(['get_store_settings', 'finish_turn']);
    expect(designContext.allowed_tools).toEqual(
      expect.arrayContaining(['vex_email_read', 'vex_email_apply', 'vex_email_discard']),
    );
    expect(res.data).toEqual(expect.objectContaining({ conversation_id: 901, stream_id: 'stream-xyz', can_discard: false }));
  });

  it('rechaza un hilo de otra plantilla', async () => {
    const { controller } = build();
    await expect(
      inContext(() =>
        controller.createStreamIntent('12', { content: 'x', draft, conversationId: 901 } as any),
      ),
    ).rejects.toThrow('no pertenece');
  });

  it('el SSE emite design_draft con subject, mjml y summary tras vex_email_apply', async () => {
    const { controller, chatService } = build();
    await inContext(() => controller.createStreamIntent('new', { content: 'x', draft } as any));
    const service = (controller as any).design as EmailVexDesignService;
    chatService.sendMessageStream.mockImplementation(async function* () {
      await service.apply(22, 901, B, 'Navidad', 'Promo lista');
      yield { type: 'tool_result', tool: { name: 'vex_email_apply', execution: { status: 'ok' } } };
      // r9 H2 · a rejected proposal (recoverable error, no `failed`) emits no draft.
      yield { type: 'tool_result', tool: { name: 'vex_email_apply', execution: { status: 'recoverable_error' } } };
      yield { type: 'done' };
    });
    const events = await inContext(async () =>
      firstValueFrom(controller.streamDesignChat('new', '901', 'stream-xyz').pipe(toArray())),
    );
    const frames = events.map((e) => JSON.parse(String(e.data)));
    expect(chatService.sendMessageStream).toHaveBeenCalledWith(
      901, 'stream-xyz', expect.anything(), {}, { expectedDesignAppKind: 'email_template:new' },
    );
    const drafts = frames.filter((f) => f.type === 'design_draft');
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toEqual(expect.objectContaining({ subject: 'Navidad', mjml: B, summary: 'Promo lista' }));
  });

  it('descartar revierte el último cambio y reiniciar borra la sesión', async () => {
    const { controller, service } = build();
    await inContext(() => controller.createStreamIntent('new', { content: 'x', draft } as any));
    await service.apply(22, 901, B, undefined, 'c');
    const res: any = await inContext(() => controller.discardLast('new', { conversationId: 901, draft: { subject: 'S', mjml: B } } as any));
    expect(res.data.mjml).toBe(A);
    await inContext(() => controller.resetConversation('new', { conversationId: 901 } as any));
    expect(await service.getState(22, 901)).toBeNull();
  });
});

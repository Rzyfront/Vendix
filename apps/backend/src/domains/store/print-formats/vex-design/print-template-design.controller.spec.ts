jest.mock('../../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { firstValueFrom, toArray } from 'rxjs';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { PrintTemplateDesignStreamIntentDto } from './print-template-design.dto';
import { PRINT_DEFINITION_MAX_SERIALIZED_LENGTH } from '../dto/print-template.dto';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PrintTemplateDesignController } from './print-template-design.controller';
import {
  PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE,
  PrintTemplateDesignResult,
  PrintTemplateDesignState,
} from './print-template-design.types';

/**
 * QUI-1199 (S9, P12) — alcance del turno de «Diseñar con Vex» de impresión:
 * plan `vex_editor`, hilo ligado al formato, solo las herramientas
 * `vex_print_template_*` y cobro por `createDesignStreamIntent` (la bolsa de
 * IA de la tienda; su `assertTurnAiPool` está probado en
 * `ai-chat.vex-design.spec.ts`).
 */
const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:templates:manage'],
} as any;
const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

const DEFINITION = { v: 2, paper: { format: 'thermal_80' }, sections: [] };
const PROPOSED = { ...DEFINITION, styles: { compact_mode: true } };
const KIND = 'print_template:pos_sale_ticket';

const state = (over: Partial<PrintTemplateDesignState> = {}): PrintTemplateDesignState => ({
  format_type: 'pos_sale_ticket',
  document: { definition: PROPOSED },
  summary: 'Ticket compacto',
  history_depth: 1,
  can_discard: true,
  ...over,
});

function build() {
  const design = {
    assertCanDesign: jest.fn().mockResolvedValue({ incoming: { definition: DEFINITION }, storedTemplate: null }),
    initOrSyncSession: jest.fn().mockResolvedValue({
      current_document: { definition: DEFINITION },
      history: [],
    }),
    buildPromptContext: jest.fn().mockResolvedValue('[CONTEXTO DE IMPRESIÓN]'),
    getState: jest.fn().mockResolvedValue(state()),
    discardLast: jest.fn<Promise<PrintTemplateDesignResult>, [number, number]>(),
    resetToInitial: jest.fn<Promise<PrintTemplateDesignResult>, [number, number]>(),
  };
  const chatService = {
    createConversation: jest.fn().mockResolvedValue({ id: 901 }),
    getConversation: jest.fn().mockResolvedValue({
      id: 901,
      metadata: { agent_key: 'vex', surface: PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE, app_kind: KIND },
    }),
    assertAiPoolAvailable: jest.fn().mockResolvedValue(undefined),
    createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
    sendMessageStream: jest.fn(),
  };
  const planFeatures = { assertIncludes: jest.fn().mockResolvedValue(undefined) };
  const responseService = { success: jest.fn((data: unknown) => ({ success: true, data })) };
  const controller = new PrintTemplateDesignController(
    design as any,
    chatService as any,
    responseService as any,
    planFeatures as any,
  );
  return { controller, design, chatService, planFeatures };
}

const intent = (over: Record<string, unknown> = {}) => ({
  content: 'Hazme un ticket minimalista con el logo centrado',
  draft: { definition: DEFINITION },
  ...over,
});

describe('PrintTemplateDesignController (alcance y cobro del turno)', () => {
  it('abre el turno con el plan, el hilo del formato y solo las herramientas de impresión', async () => {
    const { controller, design, chatService, planFeatures } = build();
    const res: any = await inContext(() => controller.createStreamIntent('pos_sale_ticket', intent() as any));

    expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', 22);
    expect(chatService.createConversation).toHaveBeenCalledWith(
      expect.objectContaining({ agent_key: 'vex' }),
      { surface: PRINT_TEMPLATE_DESIGN_CONVERSATION_SURFACE, app_kind: KIND },
    );
    expect(design.initOrSyncSession).toHaveBeenCalledWith({
      storeId: 22,
      organizationId: 5,
      userId: 88,
      conversationId: 901,
      formatType: 'pos_sale_ticket',
      draft: { definition: DEFINITION },
    });
    expect(chatService.createDesignStreamIntent).toHaveBeenCalledWith(
      901,
      'Hazme un ticket minimalista con el logo centrado',
      {
        app_kind: KIND,
        prompt_context: '[CONTEXTO DE IMPRESIÓN]',
        allowed_tools: [
          'vex_print_template_read',
          'vex_print_template_apply',
          'vex_print_template_discard',
          'vex_print_template_list_images',
          'finish_turn',
        ],
      },
    );
    expect(res.data).toEqual({
      conversation_id: 901,
      stream_id: 'stream-xyz',
      replay_enabled: true,
      draft: { definition: DEFINITION },
      history_depth: 0,
      can_discard: false,
    });
  });

  it('sin saldo de IA el 429 AI_POOL_001 llega al editor y no hay turno', async () => {
    const { controller, chatService } = build();
    chatService.createDesignStreamIntent.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001));
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent() as any)),
    ).rejects.toMatchObject({ errorCode: 'AI_POOL_001', status: 429 });
  });

  it('r5 NIT · sin saldo de IA no se crea la conversación (no quedan hilos vacíos)', async () => {
    const { controller, chatService } = build();
    chatService.assertAiPoolAvailable.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001));
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent() as any)),
    ).rejects.toMatchObject({ errorCode: 'AI_POOL_001', status: 429 });
    expect(chatService.createConversation).not.toHaveBeenCalled();
  });

  it('r9 H14 · un borrador que la sesión rechazaría (plantilla no editable) responde 400 sin abrir hilo', async () => {
    const { controller, chatService, design } = build();
    design.assertCanDesign.mockRejectedValue(
      new Error('Esta plantilla no se puede cambiar desde la tienda: duplícala para diseñar sobre tu copia.'),
    );
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent() as any)),
    ).rejects.toMatchObject({
      errorCode: 'TEMPLATE_DESIGN_INVALID_001',
      message: 'Esta plantilla no se puede cambiar desde la tienda: duplícala para diseñar sobre tu copia.',
    });
    expect(chatService.createConversation).not.toHaveBeenCalled();
    expect(chatService.assertAiPoolAvailable).not.toHaveBeenCalled();
  });

  it('sin el switch de plan responde el 403 del plan antes de crear hilo o cobrar', async () => {
    const { controller, chatService, planFeatures } = build();
    planFeatures.assertIncludes.mockRejectedValue(new VendixHttpException(ErrorCodes.PLAN_MODULE_NOT_INCLUDED));
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent() as any)),
    ).rejects.toMatchObject({ errorCode: 'PLAN_MODULE_NOT_INCLUDED' });
    expect(chatService.createConversation).not.toHaveBeenCalled();
    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('rechaza un hilo de otro formato, un formato que no se diseña aquí y un mensaje vacío', async () => {
    const { controller, chatService } = build();
    await expect(
      inContext(() => controller.createStreamIntent('quotation', intent({ conversation_id: 901 }) as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001' });
    await expect(
      inContext(() => controller.createStreamIntent('dispatch_route', intent() as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001' });
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent({ content: '   ' }) as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001' });
    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('un error del borrador (otro usuario) responde 400 con el motivo y no cobra', async () => {
    const { controller, design, chatService } = build();
    design.initOrSyncSession.mockRejectedValue(new Error('Esta conversación pertenece a otro usuario de la tienda.'));
    await expect(
      inContext(() => controller.createStreamIntent('pos_sale_ticket', intent({ conversation_id: 901 }) as any)),
    ).rejects.toMatchObject({ status: 400, message: 'Esta conversación pertenece a otro usuario de la tienda.' });
    expect(chatService.createDesignStreamIntent).not.toHaveBeenCalled();
  });

  it('el SSE emite design_draft con la definición validada tras vex_print_template_apply', async () => {
    const { controller, chatService } = build();
    chatService.sendMessageStream.mockImplementation(async function* () {
      yield { type: 'tool_result', tool: { name: 'vex_print_template_read', execution: { status: 'ok' } } };
      // r9 H2 · the frames the engine really sends: a proposal the save gate
      // rejected comes back as a recoverable error, never with `failed`.
      yield {
        type: 'tool_result',
        tool: { name: 'vex_print_template_apply', execution: { status: 'recoverable_error', error_code: 'TOOL_ERROR' } },
      };
      yield { type: 'tool_result', tool: { name: 'vex_print_template_discard', execution: { status: 'recoverable_error' } } };
      yield { type: 'tool_result', tool: { name: 'vex_print_template_apply', failed: true } };
      yield { type: 'tool_result', tool: { name: 'vex_print_template_apply', execution: { status: 'ok' } } };
      yield { type: 'done' };
    });
    const events = await inContext(async () =>
      firstValueFrom(controller.streamDesignChat('pos_sale_ticket', '901', 'stream-xyz').pipe(toArray())),
    );
    const frames = events.map((e) => JSON.parse(String(e.data)));

    expect(chatService.sendMessageStream).toHaveBeenCalledWith(
      901, 'stream-xyz', expect.anything(), {}, { expectedDesignAppKind: KIND },
    );
    const drafts = frames.filter((f) => f.type === 'design_draft');
    expect(drafts).toEqual([
      {
        type: 'design_draft',
        app_kind: KIND,
        op: 'apply',
        document: { definition: PROPOSED },
        summary: 'Ticket compacto',
        touched_block_id: null,
        history_depth: 1,
        can_discard: true,
      },
    ]);
  });

  it('descartar y restaurar devuelven el documento y exigen un borrador del mismo formato', async () => {
    const { controller, design } = build();
    design.discardLast.mockResolvedValue({ ok: true, ...state({ document: { definition: DEFINITION }, summary: 'Deshecho: Ticket compacto', history_depth: 0, can_discard: false }) });
    design.resetToInitial.mockResolvedValue({ ok: true, ...state({ document: { definition: DEFINITION }, history_depth: 0, can_discard: false }) });

    const discarded: any = await inContext(() => controller.discardLast('pos_sale_ticket', 901));
    expect(discarded.data).toEqual(
      expect.objectContaining({ document: { definition: DEFINITION }, discarded_summary: 'Deshecho: Ticket compacto', can_discard: false }),
    );
    const reset: any = await inContext(() => controller.resetConversation('pos_sale_ticket', 901));
    expect(reset.data).toEqual(expect.objectContaining({ document: { definition: DEFINITION }, discarded_summary: null }));

    await expect(inContext(() => controller.discardLast('quotation', 901))).rejects.toMatchObject({
      errorCode: 'TEMPLATE_DESIGN_INVALID_001',
    });
  });
});

describe('PrintTemplateDesignStreamIntentDto (r11 H10)', () => {
  const errorsOf = (definition: Record<string, unknown>) =>
    validateSync(plainToInstance(PrintTemplateDesignStreamIntentDto, { content: 'Hazlo más claro', draft: { definition } }));

  it('rejects a draft above the save cap before the service clones it', () => {
    const errors = errorsOf({ v: 2, custom_template: 'x'.repeat(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH) });
    expect(JSON.stringify(errors)).toContain('maxSerializedLength');
  });

  it('accepts a draft within the cap', () => {
    expect(errorsOf({ v: 2, custom_template: '<p>{{store.name}}</p>' })).toEqual([]);
  });
});

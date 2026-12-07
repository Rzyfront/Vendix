import { RequestContextService } from '@common/context/request-context.service';
import { createVexWaTemplateDesignTools } from '../../../../../../ai-engine/tools/domains/vex-wa-template-design.tools';
import {
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_TOKENS,
  type WaTemplateDesign,
} from '../whatsapp-templates';
import { WaTemplateDesignService } from './wa-template-design.service';
import {
  WA_TEMPLATE_DESIGN_TOOL_NAMES,
  waTemplateDesignKind,
  isWaTemplateDesignRef,
} from './wa-template-design.types';

const ctx = {
  store_id: 22,
  organization_id: 5,
  user_id: 88,
  roles: ['owner'],
  permissions: ['store:social_sales:manage'],
} as any;

function validDesign(overrides: Partial<WaTemplateDesign> = {}): WaTemplateDesign {
  return {
    name: 'confirmacion_pedido',
    language: 'es_CO',
    category: 'UTILITY',
    header: null,
    body: {
      text: 'Hola {{1}}, tu pedido {{2}} fue confirmado y ya lo estamos preparando.',
      examples: ['María', 'ORD-001245'],
    },
    footer: { text: 'Gracias por tu compra' },
    buttons: [],
    ...overrides,
  };
}

const blankDraft = {
  design: {
    name: '',
    language: 'es',
    category: 'MARKETING',
    header: null,
    body: { text: '', examples: [] },
    footer: null,
    buttons: [],
  },
  variable_bindings: { header: '', body: [], buttons: [] },
};

async function openSession(service: WaTemplateDesignService, conversationId = 1) {
  return service.initOrSyncSession({
    storeId: 22,
    userId: 88,
    conversationId,
    templateRef: 'new',
    draft: blankDraft,
  });
}

describe('WaTemplateDesignService (borrador de «Diseñar con Vex»)', () => {
  it('con un diseño inválido devuelve los problemas en español y no guarda borrador', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);

    const result = await service.apply(
      22,
      1,
      {
        design: validDesign({
          body: { text: '{{1}} te saluda y confirma tu pedido ahora', examples: [] },
        }),
        variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
      },
      'Confirmación',
    );

    expect(result.ok).toBe(false);
    const issues = (result as any).issues as { field: string; message: string }[];
    expect(issues.map((i) => i.message)).toEqual(
      expect.arrayContaining([
        'El cuerpo no puede empezar ni terminar con una variable.',
        'Escribe un ejemplo para la variable {{1}}.',
      ]),
    );
    const state = await service.getState(22, 1);
    expect(state?.document.design.name).toBe('');
    expect(state?.history_depth).toBe(0);
    expect(state?.can_discard).toBe(false);
  });

  it('rechaza datos de negocio fuera del catálogo y más datos que variables', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);

    const result = await service.apply(
      22,
      1,
      {
        design: validDesign(),
        variable_bindings: { header: '', body: ['customer.shoe_size', 'order.number', 'store.name'], buttons: [] },
      },
      'x',
    );

    expect(result.ok).toBe(false);
    const fields = ((result as any).issues as { field: string }[]).map((i) => i.field);
    expect(fields).toEqual(
      expect.arrayContaining(['variable_bindings.body.0', 'variable_bindings.body']),
    );
  });

  it('guarda un diseño válido, lo expone al leer y permite deshacerlo', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    const bindings = { header: '', body: ['customer.first_name', 'order.number'], buttons: [] };

    const applied = await service.apply(
      22,
      1,
      { design: validDesign(), variable_bindings: bindings },
      'Confirmación de pedido en Utilidad',
    );
    expect(applied).toEqual(
      expect.objectContaining({
        ok: true,
        summary: 'Confirmación de pedido en Utilidad',
        history_depth: 1,
        can_discard: true,
      }),
    );

    const read = await service.read(22, 1);
    expect(read).toEqual(expect.objectContaining({ ok: true, valid: true, issues: [] }));
    expect((read as any).document.design.name).toBe('confirmacion_pedido');
    expect((read as any).document.variable_bindings).toEqual(bindings);

    const undone = await service.discardLast(22, 1);
    expect(undone).toEqual(expect.objectContaining({ ok: true, history_depth: 0, can_discard: false }));
    expect((undone as any).document.design.name).toBe('');
    expect(await service.discardLast(22, 1)).toEqual(
      expect.objectContaining({ ok: false, error: 'No hay cambios de Vex para deshacer.' }),
    );
  });

  it('restaura el documento previo a la conversación y aísla las sesiones por tienda', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    await service.apply(22, 1, { design: validDesign(), variable_bindings: { header: '', body: ['', ''], buttons: [] } }, 'a');

    expect(await service.getState(23, 1)).toBeNull();
    const reset = await service.resetToInitial(22, 1);
    expect(reset).toEqual(expect.objectContaining({ ok: true, history_depth: 0 }));
    expect((reset as any).document.design.name).toBe('');
  });

  it('el borrador del editor manda y una conversación no cambia de plantilla ni de usuario', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    await service.apply(22, 1, { design: validDesign(), variable_bindings: { header: '', body: ['', ''], buttons: [] } }, 'a');

    const edited = { ...blankDraft, design: { ...blankDraft.design, name: 'editada_a_mano' } };
    const synced = await service.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 1, templateRef: 'new', draft: edited,
    });
    expect(synced.current_document.design.name).toBe('editada_a_mano');
    expect(synced.history).toEqual([]);

    await expect(
      service.initOrSyncSession({ storeId: 22, userId: 88, conversationId: 1, templateRef: '12', draft: edited }),
    ).rejects.toThrow('otra plantilla');
    await expect(
      service.initOrSyncSession({ storeId: 22, userId: 99, conversationId: 1, templateRef: 'new', draft: edited }),
    ).rejects.toThrow('otro usuario');
  });

  it('conserva el archivo del encabezado multimedia ya subido y no guarda la URL firmada', async () => {
    const service = new WaTemplateDesignService();
    const withMedia = {
      ...blankDraft,
      design: {
        ...blankDraft.design,
        header: { format: 'IMAGE', media_handle: 'h:1', media_key: 'k/1.png', media_url: 'https://signed' },
      },
    };
    await service.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 1, templateRef: '5', draft: withMedia,
    });
    const result = await service.apply(
      22, 1,
      { design: validDesign({ header: { format: 'IMAGE' } }), variable_bindings: { header: '', body: ['', ''], buttons: [] } },
      'Con imagen',
    );
    expect(result.ok).toBe(true);
    const header = (result as any).document.design.header;
    expect(header).toEqual(expect.objectContaining({ media_handle: 'h:1', media_key: 'k/1.png' }));
    expect(header.media_url).toBeUndefined();
  });

  it('el contexto del turno sale de las constantes del contrato', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    const prompt = (await service.buildPromptContext(22, 1)) as string;

    for (const needle of [
      `hasta ${WA_TEMPLATE_LIMITS.BODY_MAX} caracteres`,
      `hasta ${WA_TEMPLATE_LIMITS.BUTTONS_MAX} en total`,
      `hasta ${WA_TEMPLATE_LIMITS.FOOTER_MAX} caracteres`,
      `${WA_TEMPLATE_LIMITS.HEADER_TEXT_MAX} caracteres`,
      'INCORRECT_CATEGORY',
      'MARKETING',
      'UTILITY',
      'AUTHENTICATION',
      'vex_wa_template_apply',
      'no puede empezar ni terminar con una variable',
    ]) {
      expect(prompt).toContain(needle);
    }
    for (const t of WA_TEMPLATE_TOKENS) expect(prompt).toContain(t.token);
    expect(await service.buildPromptContext(22, 999)).toBeNull();
  });

  it('el app_kind y la referencia de plantilla son cerrados', () => {
    expect(waTemplateDesignKind('new')).toBe('wa_template:new');
    expect(isWaTemplateDesignRef('new')).toBe(true);
    expect(isWaTemplateDesignRef('12')).toBe(true);
    expect(isWaTemplateDesignRef('0')).toBe(false);
    expect(isWaTemplateDesignRef('12; drop')).toBe(false);
    expect(isWaTemplateDesignRef('product_page')).toBe(false);
  });
});

describe('vex_wa_template_* tools', () => {
  const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);
  const toolsFor = (service: WaTemplateDesignService, planFeatures?: any) =>
    Object.fromEntries(
      createVexWaTemplateDesignTools({ design: service, planFeatures }).map((t) => {
        if (!t.handler) throw new Error(`${t.name} no tiene handler`);
        return [t.name, { ...t, handler: t.handler }] as const;
      }),
    );
  const turn = { store_id: 22, conversation_id: 1 } as any;

  it('registra las tres herramientas con el permiso de gestión y la lista cerrada de nombres', () => {
    const tools = createVexWaTemplateDesignTools({ design: new WaTemplateDesignService() });
    expect(tools.map((t) => t.name)).toEqual([...WA_TEMPLATE_DESIGN_TOOL_NAMES]);
    for (const t of tools) expect(t.requiredPermissions).toEqual(['store:social_sales:manage']);
  });

  it('apply con un diseño inválido falla con los problemas y no emite borrador; uno válido sí', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    const tools = toolsFor(service);

    const bad = JSON.parse(
      await inContext(() =>
        tools.vex_wa_template_apply.handler(
          { design: validDesign({ name: 'Nombre Inválido' }), summary: 'x' },
          turn,
        ),
      ),
    );
    expect(bad.error).toContain('rechazó');
    expect(bad.data).toBeUndefined();
    expect(bad.issues[0].field).toBe('name');
    expect((await service.getState(22, 1))?.history_depth).toBe(0);

    const ok = JSON.parse(
      await inContext(() =>
        tools.vex_wa_template_apply.handler(
          {
            design: validDesign(),
            variable_bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [] },
            summary: 'Confirmación',
          },
          turn,
        ),
      ),
    );
    expect(ok.error).toBeUndefined();
    expect(ok.data.summary).toBe('Confirmación');
    expect((await service.getState(22, 1))?.history_depth).toBe(1);

    const read = JSON.parse(await inContext(() => tools.vex_wa_template_read.handler({}, turn)));
    expect(read.data.design.name).toBe('confirmacion_pedido');

    const discard = JSON.parse(await inContext(() => tools.vex_wa_template_discard.handler({}, turn)));
    expect(discard.error).toBeUndefined();
    expect((await service.getState(22, 1))?.history_depth).toBe(0);
  });

  it('usa la conversación del turno (nunca la del modelo) y exige una', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    const tools = toolsFor(service);

    const noConversation = JSON.parse(
      await inContext(() => tools.vex_wa_template_read.handler({ conversation_id: 1 }, { store_id: 22 } as any)),
    );
    expect(noConversation.error).toContain('conversación');
  });

  it('sin el switch vex_editor las herramientas fallan con el detalle del gate', async () => {
    const service = new WaTemplateDesignService();
    await openSession(service);
    const denial = {
      getResponse: () => ({
        message: 'Tu plan no incluye diseñar con Vex.',
        error_code: 'PLAN_MODULE_NOT_INCLUDED',
        details: { reason: 'vex_editor' },
      }),
    };
    const planFeatures = { assertIncludes: jest.fn().mockRejectedValue(denial) };
    const tools = toolsFor(service, planFeatures);

    const out = JSON.parse(await inContext(() => tools.vex_wa_template_read.handler({}, turn)));
    expect(out.error).toContain('plan');
    expect(out.error_code).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(planFeatures.assertIncludes).toHaveBeenCalledWith('vex_editor', 22);
  });
});

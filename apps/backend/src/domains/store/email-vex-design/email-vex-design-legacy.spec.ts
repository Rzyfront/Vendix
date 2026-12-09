jest.mock('../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { findInvalidEmailVariables } from '../templates/variables/template-variables.validator';
import { EmailVexDesignController } from './email-vex-design.controller';
import { EmailVexDesignService } from './email-vex-design.service';

/**
 * Como dueno de tienda con una plantilla de correo que ya tenia una variable
 * vieja invalida, quiero que Vex pueda hacer un ajuste puntual sin obligarme a
 * corregir lo que Guardar tolera, y que una variable nueva invalida siga
 * rechazada (QUI-1199 r8 H12 / H33).
 */
const ctx = { store_id: 22, organization_id: 5, user_id: 88, roles: ['owner'], permissions: [] } as any;
const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

const wrap = (text: string) =>
  `<mjml><mj-body><mj-section><mj-column><mj-text>${text}</mj-text></mj-column></mj-section></mj-body></mjml>`;
const LEGACY = '{{customer.nombre_viejo}}';
const STORED = wrap(`Hola ${LEGACY}`);
const storedBaseline = () =>
  findInvalidEmailVariables([{ field: 'body_html', text: `Hola ${LEGACY}` }]).map(({ key, message }) => ({ key, message }));

function build(stored: { key: string; message: string }[] | Error) {
  const chatService = {
    assertAiPoolAvailable: jest.fn(),
    createConversation: jest.fn(async () => ({ id: 901 })),
    getConversation: jest.fn(),
    createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
  };
  const templates = {
    storedVariableBaseline: jest.fn(async () => {
      if (stored instanceof Error) throw stored;
      return stored;
    }),
  };
  const design = new EmailVexDesignService();
  const controller = new EmailVexDesignController(
    design,
    chatService as any,
    { success: (data: unknown) => data } as any,
    templates as any,
  );
  return { controller, design, chatService, templates };
}

describe('correo · Vex tolera lo que la plantilla guardada ya tenia (QUI-1199 r8 H12)', () => {
  it('con una variable vieja invalida guardada, Vex aplica un cambio ajeno', async () => {
    const { controller, design } = build(storedBaseline());
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Cambia el color', draft: { subject: 'Hola', mjml: STORED } } as any),
    );
    const result = await design.apply(22, 901, wrap(`Hola ${LEGACY} <b>mas</b>`), undefined, 'Negrita');
    expect(result.ok).toBe(true);
  });

  it('una variable NUEVA invalida se rechaza aunque la vieja siga', async () => {
    const { controller, design } = build(storedBaseline());
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Cambia', draft: { subject: 'Hola', mjml: STORED } } as any),
    );
    const result = await design.apply(22, 901, wrap(`Hola ${LEGACY} {{customer.otra_mala}}`), undefined, 'x');
    expect(result).toMatchObject({ ok: false, issues: [{ code: 'TOKEN_INVALID' }] });
    expect((result as any).issues[0].message).toContain('customer.otra_mala');
    expect((result as any).issues[0].message).not.toContain('nombre_viejo');
  });

  it('una variable vieja que solo viene en el borrador del cliente se rechaza (la base es lo guardado)', async () => {
    const { controller, design } = build([]);
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Cambia', draft: { subject: 'Hola', mjml: STORED } } as any),
    );
    const result = await design.apply(22, 901, wrap(`Hola ${LEGACY}`), undefined, 'x');
    expect(result.ok).toBe(false);
  });

  it('una plantilla nueva no tiene base: la variable invalida se rechaza', async () => {
    const { controller, design, templates } = build(storedBaseline());
    await inContext(() =>
      controller.createStreamIntent('new', { content: 'Hola', draft: { subject: 'Hola', mjml: wrap('x') } } as any),
    );
    expect(templates.storedVariableBaseline).not.toHaveBeenCalled();
    expect((await design.apply(22, 901, wrap(`Hola ${LEGACY}`), undefined, 'x')).ok).toBe(false);
  });

  it('una sesion vieja de Redis sin el campo sigue funcionando (sin tolerancia)', async () => {
    const design = new EmailVexDesignService();
    const session = await design.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 5, templateKey: '7', draft: { subject: 'S', mjml: wrap('x') },
    });
    expect(session.baseline_variable_issues).toBeUndefined();
    expect((await design.apply(22, 5, wrap('Hola {{store.name}}'), undefined, 'ok')).ok).toBe(true);
    expect((await design.apply(22, 5, wrap(`Hola ${LEGACY}`), undefined, 'x')).ok).toBe(false);
  });
});

describe('correo · un solo error tipado (QUI-1199 r8 H33)', () => {
  it('mensaje vacio, plantilla inexistente y id invalido responden 400 TEMPLATE_DESIGN_INVALID_001', async () => {
    const empty = build([]);
    await expect(
      inContext(() => empty.controller.createStreamIntent('7', { content: '  ', draft: { subject: '', mjml: '' } } as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 });

    const missing = build(new Error('no existe'));
    await expect(
      inContext(() => missing.controller.createStreamIntent('7', { content: 'Hola', draft: { subject: '', mjml: '' } } as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 });
    expect(missing.chatService.createConversation).not.toHaveBeenCalled();

    await expect(
      inContext(() => empty.controller.createStreamIntent('abc', { content: 'Hola', draft: { subject: '', mjml: '' } } as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 });
  });

  it('un hilo de otra plantilla o un descartar sin borrador responden el mismo codigo', async () => {
    const { controller, chatService } = build([]);
    chatService.getConversation.mockResolvedValue({ metadata: { agent_key: 'vex', surface: 'x', app_kind: 'otra' } });
    await expect(
      inContext(() =>
        controller.createStreamIntent('7', { content: 'Hola', conversationId: 3, draft: { subject: '', mjml: '' } } as any),
      ),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 });
    chatService.getConversation.mockResolvedValue({});
    await expect(
      inContext(() => controller.discardLast('7', { conversationId: 3 } as any)),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 });
  });
});

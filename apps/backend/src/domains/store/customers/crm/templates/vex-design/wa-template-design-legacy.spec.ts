jest.mock('../../../../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { WaTemplateDesignController } from './wa-template-design.controller';
import { WaTemplateDesignService } from './wa-template-design.service';
import type { WaTemplateDesign } from '../whatsapp-templates';

/**
 * Como dueno de tienda con una plantilla de WhatsApp que ya tenia un dato
 * ligado invalido, quiero que Vex pueda hacer un ajuste puntual sin obligarme
 * a corregir lo que Guardar tolera, y que un dato nuevo invalido siga
 * rechazado (QUI-1199 r8 H12 / H33).
 */
const ctx = { store_id: 22, organization_id: 5, user_id: 88, roles: ['owner'], permissions: [] } as any;
const inContext = <T>(fn: () => Promise<T>) => RequestContextService.run(ctx, fn);

const design: WaTemplateDesign = {
  name: 'confirmacion_pedido',
  language: 'es_CO',
  category: 'UTILITY',
  header: null,
  body: {
    text: 'Hola {{1}}, tu pedido {{2}} fue confirmado y ya lo estamos preparando.',
    examples: ['Maria', 'ORD-001245'],
  },
  footer: { text: 'Gracias por tu compra' },
  buttons: [],
};
const bindings = (...body: string[]) => ({ header: '', body, buttons: [] });
const draft = (...body: string[]) => ({ design, variable_bindings: bindings(...body) });

function build(stored: string[] | Error) {
  const chatService = {
    assertAiPoolAvailable: jest.fn(),
    createConversation: jest.fn(async () => ({ id: 901 })),
    getConversation: jest.fn(),
    createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
  };
  const templates = {
    storedInvalidBindings: jest.fn(async () => {
      if (stored instanceof Error) throw stored;
      return stored;
    }),
  };
  const service = new WaTemplateDesignService();
  const controller = new WaTemplateDesignController(
    service,
    chatService as any,
    { success: (data: unknown) => data } as any,
    templates as any,
  );
  return { controller, service, chatService, templates };
}

describe('WhatsApp · Vex tolera lo que la plantilla guardada ya tenia (QUI-1199 r8 H12)', () => {
  it('con un dato viejo invalido guardado, Vex aplica un cambio ajeno', async () => {
    const { controller, service } = build(['customer.shoe_size']);
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Ajusta', draft: draft('customer.shoe_size', 'order.number') } as any),
    );
    const result = await service.apply(22, 901, draft('customer.shoe_size', 'store.name'), 'Cambio el dato');
    expect(result.ok).toBe(true);
    const read = await service.read(22, 901);
    expect(read).toMatchObject({ ok: true, valid: true });
    expect((read as any).issues.length).toBeGreaterThan(0);
  });

  it('un dato NUEVO invalido se rechaza aunque el viejo siga', async () => {
    const { controller, service } = build(['customer.shoe_size']);
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Ajusta', draft: draft('customer.shoe_size', 'order.number') } as any),
    );
    const result = await service.apply(22, 901, draft('customer.shoe_size', 'customer.waist'), 'x');
    expect(result.ok).toBe(false);
    expect(JSON.stringify((result as any).issues)).toContain('customer.waist');
    expect(JSON.stringify((result as any).issues)).not.toContain('customer.shoe_size');
  });

  it('un dato viejo que solo viene en el borrador del cliente se rechaza (la base es lo guardado)', async () => {
    const { controller, service } = build([]);
    await inContext(() =>
      controller.createStreamIntent('7', { content: 'Ajusta', draft: draft('customer.shoe_size', 'order.number') } as any),
    );
    expect((await service.apply(22, 901, draft('customer.shoe_size', 'order.number'), 'x')).ok).toBe(false);
  });

  it('una plantilla nueva no tiene base', async () => {
    const { controller, service, templates } = build(['customer.shoe_size']);
    await inContext(() =>
      controller.createStreamIntent('new', { content: 'Crea', draft: draft('order.number', 'store.name') } as any),
    );
    expect(templates.storedInvalidBindings).not.toHaveBeenCalled();
    expect((await service.apply(22, 901, draft('customer.shoe_size', 'store.name'), 'x')).ok).toBe(false);
  });

  it('una sesion vieja de Redis sin el campo sigue funcionando (sin tolerancia)', async () => {
    const service = new WaTemplateDesignService();
    const session = await service.initOrSyncSession({
      storeId: 22, userId: 88, conversationId: 5, templateRef: '7', draft: draft('order.number', 'store.name'),
    });
    expect(session.baseline_invalid_bindings).toBeUndefined();
    expect((await service.apply(22, 5, draft('order.number', 'store.name'), 'ok')).ok).toBe(true);
    expect((await service.apply(22, 5, draft('customer.shoe_size', 'store.name'), 'x')).ok).toBe(false);
  });
});

describe('WhatsApp · un solo error tipado (QUI-1199 r8 H33)', () => {
  it('mensaje vacio, plantilla inexistente, id invalido y hilo ajeno responden 400 TEMPLATE_DESIGN_INVALID_001', async () => {
    const typed = { errorCode: 'TEMPLATE_DESIGN_INVALID_001', status: 400 };
    const ok = build([]);
    await expect(inContext(() => ok.controller.createStreamIntent('7', { content: ' ', draft: draft() } as any))).rejects.toMatchObject(typed);
    await expect(inContext(() => ok.controller.createStreamIntent('abc', { content: 'Hola', draft: draft() } as any))).rejects.toMatchObject(typed);

    const missing = build(new Error('no existe'));
    await expect(inContext(() => missing.controller.createStreamIntent('7', { content: 'Hola', draft: draft() } as any))).rejects.toMatchObject(typed);
    expect(missing.chatService.createConversation).not.toHaveBeenCalled();

    ok.chatService.getConversation.mockResolvedValue({ metadata: { agent_key: 'vex', surface: 'x', app_kind: 'otra' } });
    await expect(
      inContext(() => ok.controller.createStreamIntent('7', { content: 'Hola', conversation_id: 3, draft: draft() } as any)),
    ).rejects.toMatchObject(typed);
    ok.chatService.getConversation.mockResolvedValue({});
    await expect(inContext(() => ok.controller.discardLast('7', 3))).rejects.toMatchObject(typed);
  });
});

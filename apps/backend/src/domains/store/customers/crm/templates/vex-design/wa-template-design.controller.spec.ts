jest.mock('../../../../ai-chat/ai-chat.service', () => ({
  AIChatService: class {},
}));

import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WaTemplateDesignController } from './wa-template-design.controller';

/**
 * QUI-1199 r6 H15 · Como dueño de tienda sin saldo de IA, quiero que pedirle a
 * Vex un diseño de WhatsApp me diga que no tengo saldo sin dejar conversaciones
 * vacías en mi historial.
 */
const ctx = { store_id: 22, organization_id: 5, user_id: 88, roles: ['owner'], permissions: [] } as any;

function build() {
  const order: string[] = [];
  const chatService = {
    assertAiPoolAvailable: jest.fn(async () => {
      order.push('pool');
    }),
    createConversation: jest.fn(async () => {
      order.push('conversation');
      return { id: 901 };
    }),
    getConversation: jest.fn(),
    createDesignStreamIntent: jest.fn().mockResolvedValue('stream-xyz'),
  };
  const design = {
    initOrSyncSession: jest.fn().mockRejectedValue(new Error('stop after the conversation')),
  };
  const controller = new WaTemplateDesignController(design as any, chatService as any, { success: jest.fn() } as any, { storedInvalidBindings: jest.fn() } as any);
  return { controller, chatService, order };
}

describe('WhatsApp · el saldo de IA se revisa antes de abrir la conversación (QUI-1199 r6 H15)', () => {
  it('sin saldo responde 429 AI_POOL_001 y no crea la conversación', async () => {
    const { controller, chatService } = build();
    chatService.assertAiPoolAvailable.mockRejectedValue(new VendixHttpException(ErrorCodes.AI_POOL_001));
    await expect(RequestContextService.run(ctx, () => controller.createStreamIntent('new', { content: 'Una plantilla de bienvenida' } as any))).rejects.toMatchObject({
      errorCode: 'AI_POOL_001',
      status: 429,
    });
    expect(chatService.createConversation).not.toHaveBeenCalled();
  });

  it('con saldo revisa la bolsa y solo después abre la conversación', async () => {
    const { controller, order } = build();
    await expect(RequestContextService.run(ctx, () => controller.createStreamIntent('new', { content: 'Una plantilla de bienvenida' } as any))).rejects.toBeDefined();
    expect(order).toEqual(['pool', 'conversation']);
  });
});

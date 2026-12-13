import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import {
  CrmChatActionsService,
  conversationIdFromPurpose,
  crmChatPaymentPurpose,
} from './crm-chat-actions.service';
import { CrmChatActionsController } from './crm-chat-actions.controller';
import { CrmChatPaymentListener } from './crm-chat-payment.listener';

const STORE = 10;

type Conversation = {
  id: number;
  channel: string;
  window_open: boolean;
  customer: { id: number; first_name: string; last_name: string } | null;
};

function setup(conversation: Partial<Conversation> = {}) {
  const conv: Conversation = {
    id: 5,
    channel: 'whatsapp',
    window_open: true,
    customer: { id: 7, first_name: 'Ana', last_name: 'Pérez' },
    ...conversation,
  };
  const tx = { tag: 'tx' };
  const prisma = {
    orders: {
      findMany: jest.fn(async () => [
        {
          id: 3,
          order_number: 'ORD-0003',
          grand_total: new Prisma.Decimal(100000),
          remaining_balance: new Prisma.Decimal(40000),
          currency: 'COP',
          created_at: new Date('2026-12-01T00:00:00Z'),
        },
      ]),
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 3 && where.customer_id === 7
          ? { order_number: 'ORD-0003', remaining_balance: new Prisma.Decimal(40000), currency: 'COP' }
          : null,
      ),
    },
    domain_settings: {
      findMany: jest.fn(async () => [
        { hostname: 'tienda.vendix.com', app_type: 'STORE_ECOMMERCE', is_primary: true },
      ]),
    },
    quotations: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 9
          ? {
              id: 9,
              quotation_number: 'COT-0009',
              status: 'draft',
              customer_id: 7,
              grand_total: new Prisma.Decimal(119000),
              valid_until: new Date('2026-12-31T00:00:00Z'),
              quotation_items: [
                { product_name: 'Camisa', quantity: 2, total_price: new Prisma.Decimal(119000) },
              ],
            }
          : null,
      ),
    },
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: { general: { currency: 'COP' } } })),
    },
    crm_messages: {
      findFirst: jest.fn(async () => ({ business_ref_id: 30 })),
    },
    $transaction: jest.fn(async (fn: (client: unknown) => unknown) => fn(tx)),
  };
  const conversations = {
    findOne: jest.fn(async (id: number) => {
      if (id !== 5) throw new VendixHttpException(ErrorCodes.CRM_INBOX_001);
      return conv;
    }),
    send: jest.fn(async (id: number, dto: { body: string }) => ({ id: 77, conversation_id: id, body: dto.body })),
  };
  const paymentRequests = {
    createInTx: jest.fn(async (_tx: unknown, input: any) => ({
      request: { id: 31, ...input },
      publicToken: 'tok_abc',
    })),
    cancel: jest.fn(async () => ({})),
  };
  const quotations = { send: jest.fn(async () => ({})) };
  const service = new CrmChatActionsService(
    prisma as any,
    conversations as any,
    paymentRequests as any,
    quotations as any,
  );
  return { service, prisma, conversations, paymentRequests, quotations, tx };
}

async function codeOf(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(VendixHttpException);
  return (error as VendixHttpException).errorCode;
}

beforeEach(() => {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: 1,
    is_super_admin: false,
    is_owner: true,
  });
});
afterEach(() => jest.restoreAllMocks());

describe('purpose of a chat payment link', () => {
  it('round-trips the conversation id and ignores other consumers', () => {
    expect(crmChatPaymentPurpose(5)).toBe('crm_chat:5');
    expect(conversationIdFromPurpose('crm_chat:5')).toBe(5);
    expect(conversationIdFromPurpose('rental_prepay:5')).toBeNull();
    expect(conversationIdFromPurpose('crm_chat:')).toBeNull();
  });
});

describe('CrmChatActionsService · payment link', () => {
  it('creates the request with the existing service and sends the link to the chat', async () => {
    const { service, paymentRequests, conversations, tx } = setup();
    const result = await service.sendPaymentLink(5, {
      amount: 50000,
      description: 'Anticipo',
      client_request_id: 'req_12345678',
    });
    expect(paymentRequests.createInTx).toHaveBeenCalledWith(tx, {
      purpose: 'crm_chat:5',
      amount: new Prisma.Decimal(50000),
      currency: 'COP',
      description: 'Anticipo',
    });
    expect(result.url).toBe('https://tienda.vendix.com/pagar/tok_abc');
    expect(conversations.send).toHaveBeenCalledWith(
      5,
      {
        body: 'Anticipo: $50.000\nPaga aquí: https://tienda.vendix.com/pagar/tok_abc',
        client_request_id: 'req_12345678',
      },
      { business_ref_type: 'payment_request', business_ref_id: 31 },
    );
    expect(result.payment_request_id).toBe(31);
  });

  it('a retry with the same client_request_id cancels the new request and answers the original link', async () => {
    const { service, paymentRequests, conversations, prisma } = setup();
    conversations.send.mockResolvedValueOnce({
      id: 70,
      conversation_id: 5,
      body: 'Anticipo: $50.000\nPaga aquí: https://tienda.vendix.com/pagar/tok_first',
      duplicate: true,
    } as any);
    const result = await service.sendPaymentLink(5, {
      amount: 50000,
      description: 'Anticipo',
      client_request_id: 'req_12345678',
    });
    expect(paymentRequests.cancel).toHaveBeenCalledWith(31);
    expect(prisma.crm_messages.findFirst).toHaveBeenCalledWith({
      where: { id: 70 },
      select: { business_ref_id: true },
    });
    expect(result).toEqual(
      expect.objectContaining({
        payment_request_id: 30,
        url: 'https://tienda.vendix.com/pagar/tok_first',
      }),
    );
  });

  it('when the chat send fails before creating the message the new request is cancelled and the error reaches the caller', async () => {
    const { service, paymentRequests, conversations, prisma } = setup();
    conversations.send.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.CRM_INBOX_004));
    prisma.crm_messages.findFirst.mockResolvedValueOnce(null as any);
    expect(await codeOf(service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_INBOX_004',
    );
    expect(prisma.crm_messages.findFirst).toHaveBeenCalledWith({
      where: { business_ref_type: 'payment_request', business_ref_id: 31 },
      select: { id: true },
    });
    expect(paymentRequests.cancel).toHaveBeenCalledWith(31);
  });

  it('when the send fails after the message with the link exists the request stays pending', async () => {
    const { service, paymentRequests, conversations, prisma } = setup();
    conversations.send.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.CRM_INBOX_004));
    prisma.crm_messages.findFirst.mockResolvedValueOnce({ id: 88 } as any);
    expect(await codeOf(service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_INBOX_004',
    );
    expect(paymentRequests.cancel).not.toHaveBeenCalled();
  });

  it('if the lookup of the message fails the request is kept rather than cancelled', async () => {
    const { service, paymentRequests, conversations, prisma } = setup();
    conversations.send.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.CRM_INBOX_004));
    prisma.crm_messages.findFirst.mockRejectedValueOnce(new Error('db down'));
    expect(await codeOf(service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_INBOX_004',
    );
    expect(paymentRequests.cancel).not.toHaveBeenCalled();
  });

  it('a free amount uses the store currency for the request and the message', async () => {
    const { service, paymentRequests, conversations, prisma } = setup();
    prisma.store_settings.findFirst.mockResolvedValueOnce({ settings: { general: { currency: 'USD' } } });
    await service.sendPaymentLink(5, { amount: 25, description: 'Anticipo', client_request_id: 'req_12345678' });
    expect(paymentRequests.createInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ currency: 'USD' }),
    );
    const body = (conversations.send.mock.calls[0] as unknown as [number, { body: string }])[1].body;
    expect(body.split('\n')[0]).toBe('Anticipo: USD 25');
  });

  it('a normal send cancels nothing', async () => {
    const { service, paymentRequests } = setup();
    await service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' });
    expect(paymentRequests.cancel).not.toHaveBeenCalled();
  });

  it('charges the pending balance of an order of the customer', async () => {
    const { service, paymentRequests, conversations } = setup();
    await service.sendPaymentLink(5, { order_id: 3, client_request_id: 'req_12345678' });
    expect(paymentRequests.createInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amount: new Prisma.Decimal(40000), description: 'Pedido ORD-0003' }),
    );
    expect(conversations.send.mock.calls[0][1].body).toContain('Pedido ORD-0003: $40.000');
  });

  it('rejects an order of another customer and a missing amount without creating anything', async () => {
    const { service, paymentRequests } = setup();
    expect(await codeOf(service.sendPaymentLink(5, { order_id: 4, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_PAYMENT_002',
    );
    expect(await codeOf(service.sendPaymentLink(5, { amount: 0, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_PAYMENT_003',
    );
    expect(paymentRequests.createInTx).not.toHaveBeenCalled();
  });

  it('outside the 24 h WhatsApp window nothing is created', async () => {
    const { service, paymentRequests, conversations } = setup({ window_open: false });
    expect(await codeOf(service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_WINDOW_CLOSED',
    );
    expect(paymentRequests.createInTx).not.toHaveBeenCalled();
    expect(conversations.send).not.toHaveBeenCalled();
  });

  it('without a public domain the store gets a clear error and no request', async () => {
    const { service, prisma, paymentRequests } = setup();
    prisma.domain_settings.findMany.mockResolvedValueOnce([]);
    expect(await codeOf(service.sendPaymentLink(5, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_PAYMENT_001',
    );
    expect(paymentRequests.createInTx).not.toHaveBeenCalled();
  });

  it('a conversation the user cannot see answers the inbox 404', async () => {
    const { service } = setup();
    expect(await codeOf(service.sendPaymentLink(6, { amount: 1000, client_request_id: 'req_12345678' }))).toBe(
      'CRM_INBOX_001',
    );
  });

  it('lists the orders of the customer with balance', async () => {
    const { service, prisma } = setup();
    const rows = await service.payableOrders(5);
    expect(rows).toEqual([expect.objectContaining({ id: 3, remaining_balance: 40000, grand_total: 100000 })]);
    expect(prisma.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ customer_id: 7, remaining_balance: { gt: 0 } }),
      }),
    );
    const anonymous = setup({ customer: null });
    expect(await anonymous.service.payableOrders(5)).toEqual([]);
  });
});

describe('CrmChatActionsService · quotation', () => {
  it('sends the summary to the chat and marks a draft as sent with the quotations service', async () => {
    const { service, conversations, quotations } = setup();
    await service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' });
    expect(conversations.send).toHaveBeenCalledWith(
      5,
      {
        body: 'Cotización COT-0009\n- 2 × Camisa: $119.000\nTotal: $119.000\nVálida hasta: 31/12/2026',
        client_request_id: 'req_12345678',
      },
      { business_ref_type: 'quotation', business_ref_id: 9 },
    );
    expect(quotations.send).toHaveBeenCalledWith(9);
  });

  it('if marking the quotation as sent fails after the summary went out, it answers without error', async () => {
    const { service, conversations, quotations } = setup();
    quotations.send.mockRejectedValueOnce(new Error('transition failed'));
    const result = await service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' });
    expect(conversations.send).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ quotation_id: 9, quotation_sent: false }));
  });

  it('rejects a quotation of another customer or one not found', async () => {
    const other = setup({ customer: { id: 8, first_name: 'Luis', last_name: 'R' } });
    expect(await codeOf(other.service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_QUOTE_001',
    );
    expect(await codeOf(other.service.shareQuotation(5, { quotation_id: 99, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_QUOTE_001',
    );
    expect(other.conversations.send).not.toHaveBeenCalled();
  });

  it('without store:quotations:update the inbox permission alone cannot send a quotation', async () => {
    const { service, conversations, quotations } = setup();
    (RequestContextService.getContext as jest.Mock).mockReturnValue({
      store_id: STORE,
      user_id: 2,
      is_super_admin: false,
      is_owner: false,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
    });
    expect(await codeOf(service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' }))).toBe(
      'AUTH_PERM_001',
    );
    expect(conversations.send).not.toHaveBeenCalled();
    expect(quotations.send).not.toHaveBeenCalled();
  });

  it('with store:quotations:update a non-owner can send it', async () => {
    const { service, quotations } = setup();
    (RequestContextService.getContext as jest.Mock).mockReturnValue({
      store_id: STORE,
      user_id: 2,
      is_super_admin: false,
      is_owner: false,
      permissions: ['store:crm_inbox:manage', 'store:quotations:update'],
    });
    await service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' });
    expect(quotations.send).toHaveBeenCalledWith(9);
  });

  it('a conversation without customer cannot send a quotation (not even a draft without customer)', async () => {
    const { service, prisma, conversations, quotations } = setup({ customer: null });
    prisma.quotations.findFirst.mockResolvedValueOnce({
      id: 10,
      quotation_number: 'COT-0010',
      status: 'draft',
      customer_id: null,
      grand_total: new Prisma.Decimal(1),
      valid_until: null,
      quotation_items: [],
    } as any);
    expect(await codeOf(service.shareQuotation(5, { quotation_id: 10, client_request_id: 'req_12345678' }))).toBe(
      'CRM_CHAT_QUOTE_002',
    );
    expect(conversations.send).not.toHaveBeenCalled();
    expect(quotations.send).not.toHaveBeenCalled();
  });

  it('formats the summary in the store currency', async () => {
    const { service, prisma, conversations } = setup();
    prisma.store_settings.findFirst.mockResolvedValueOnce({ settings: { general: { currency: 'USD' } } });
    await service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' });
    const body: string = conversations.send.mock.calls[0][1].body;
    expect(body).toBe('Cotización COT-0009\n- 2 × Camisa: USD 119.000\nTotal: USD 119.000\nVálida hasta: 31/12/2026');
  });

  it('outside the window the quotation is not sent', async () => {
    const { service, conversations, quotations } = setup({ window_open: false });
    expect(await codeOf(service.shareQuotation(5, { quotation_id: 9, client_request_id: 'req_12345678' }))).toBe(
      'CRM_WINDOW_CLOSED',
    );
    expect(conversations.send).not.toHaveBeenCalled();
    expect(quotations.send).not.toHaveBeenCalled();
  });
});

describe('CrmChatPaymentListener', () => {
  function listenerSetup() {
    const conversations = { addSystemNote: jest.fn(async () => 1) };
    const runner = {
      runInStoreContext: jest.fn(async (_store: number, fn: () => unknown) => fn()),
    };
    const prisma = {
      payment_requests: { findFirst: jest.fn(async () => ({ currency: 'COP' })) },
    };
    return {
      listener: new CrmChatPaymentListener(conversations as any, runner as any, prisma as any),
      conversations,
      runner,
      prisma,
    };
  }

  it('writes «Pago recibido» in the conversation of a paid chat link', async () => {
    const { listener, conversations, runner } = listenerSetup();
    await listener.onPaymentRequestPaid({
      store_id: STORE,
      payment_request_id: 31,
      purpose: 'crm_chat:5',
      amount: 50000,
      method: 'wompi',
      paid_at: new Date(),
    });
    expect(runner.runInStoreContext).toHaveBeenCalledWith(STORE, expect.any(Function));
    expect(conversations.addSystemNote).toHaveBeenCalledWith(
      5,
      'Pago recibido: $50.000 (pago en línea).',
      { business_ref_type: 'payment_request', business_ref_id: 31 },
    );
  });

  it('uses the currency of the paid request', async () => {
    const { listener, conversations, prisma } = listenerSetup();
    prisma.payment_requests.findFirst.mockResolvedValueOnce({ currency: 'USD' });
    await listener.onPaymentRequestPaid({
      store_id: STORE,
      payment_request_id: 31,
      purpose: 'crm_chat:5',
      amount: 50000,
      method: 'wompi',
      paid_at: new Date(),
    });
    expect(prisma.payment_requests.findFirst).toHaveBeenCalledWith({
      where: { id: 31 },
      select: { currency: true },
    });
    const body: string = (conversations.addSystemNote.mock.calls[0] as unknown[])[1] as string;
    expect(body).toBe('Pago recibido: USD 50.000 (pago en línea).');
  });

  it('ignores payment requests of other consumers', async () => {
    const { listener, conversations } = listenerSetup();
    await listener.onPaymentRequestPaid({
      store_id: STORE,
      payment_request_id: 32,
      purpose: 'service_deposit',
      amount: 1,
      method: 'transfer',
      paid_at: new Date(),
    });
    expect(conversations.addSystemNote).not.toHaveBeenCalled();
  });
});

describe('CrmChatActionsController · permisos', () => {
  it.each(['payableOrders', 'paymentLink', 'shareQuotation'])('%s → store:crm_inbox:manage', (handler) => {
    expect(
      Reflect.getMetadata(
        PERMISSIONS_KEY,
        (CrmChatActionsController.prototype as unknown as Record<string, object>)[handler],
      ),
    ).toEqual(['store:crm_inbox:manage']);
  });
});

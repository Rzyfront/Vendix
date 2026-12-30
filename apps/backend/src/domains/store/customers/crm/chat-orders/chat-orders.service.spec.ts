import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import {
  ChatOrderAlreadyCreatedError,
  claimChatOrder,
  recordChatOrder,
} from '../../../orders/order-history/chat-order-origin.util';
import { CreatePosPaymentDto } from '../../../payments/dto/create-pos-payment.dto';
import { PRODUCT_NOT_PLAN_WHERE } from '../../../products/services/product-plan.util';
import { matchPaymentMethod } from './chat-order-payment.util';
import { ChatOrdersService } from './chat-orders.service';
import { CreateChatOrderDto, DraftChatOrderDto } from './dto/chat-orders.dto';

const at = new Date('2026-12-23T15:00:00Z');
const user = { id: 4, organization_id: 1, roles: ['cashier'] };
const PERMISSIONS = ['store:crm_inbox:manage', 'store:pos:access', 'store:orders:create'];

const MESSAGES = [
  { id: 1, body: 'Dos hamburguesas sin cebolla y una coca con hielo', media: null, created_at: at },
  { id: 2, body: 'a la calle 10 #5-20', media: null, created_at: at },
  { id: 3, body: 'pago con Nequi', media: null, created_at: at },
];

const ANSWER = {
  lines: [
    { phrase: 'Dos hamburguesas sin cebolla', message_id: 1, product: 'hamburguesa', quantity: 2, note: 'sin cebolla' },
    { phrase: 'una coca', message_id: 1, product: 'coca', quantity: 1, additions: ['hielo'] },
  ],
  delivery: { type: 'delivery', address: 'calle 10 #5-20', phrase: 'a la calle 10 #5-20' },
  payments: [{ method: 'Nequi', amount: null, phrase: 'pago con Nequi' }],
};

const variant = (id: number, name: string) => ({ id, name, sku: `V${id}`, attributes: null });

function setup(options: { messages?: any[]; notes?: any[]; events?: any[]; channel?: string } = {}) {
  const messages = options.messages ?? MESSAGES;
  const prisma = {
    crm_messages: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.channel === 'internal_note' ? options.notes ?? [] : messages).filter((message) => where.id.in.includes(message.id)),
      ),
    },
    addresses: {
      findFirst: jest.fn(async () => ({ city: 'Cali', state_province: 'Valle del Cauca', country_code: 'CO' })),
    },
    order_events: { findMany: jest.fn(async () => options.events ?? []) },
    products: {
      findMany: jest.fn(async () => [
        { id: 10, name: 'Hamburguesa Clásica', product_variants: [] },
        { id: 11, name: 'Hamburguesa BBQ', product_variants: [variant(1, 'Sencilla'), variant(2, 'Doble')] },
        { id: 12, name: 'Coca-Cola', product_variants: [] },
      ]),
    },
  };
  const conversations = {
    findOne: jest.fn(async () => ({ id: 5, channel: options.channel ?? 'whatsapp' })),
    addSystemNote: jest.fn(async () => 1),
  };
  const payments = {
    getStorePaymentMethods: jest.fn(async () => [
      { id: 1, display_name: 'Efectivo', system_payment_method: { type: 'cash', name: 'cash', display_name: 'Efectivo' } },
      { id: 2, display_name: null, system_payment_method: { type: 'bank_transfer', name: 'bank', display_name: 'Transferencia Bancaria' } },
    ]),
    processPosPayment: jest.fn(async (_dto: CreatePosPaymentDto, _user: unknown): Promise<any> => ({
      success: true,
      message: 'ok',
      order: { id: 77, order_number: 'ORD-77' },
    })),
  };
  const productOptions = {
    applicableForProduct: jest.fn(async () => [{ options: [{ id: 90, name: 'Hielo' }] }]),
  };
  const ai = {
    run: jest.fn(async (..._args: unknown[]): Promise<any> => ({
      success: true,
      content: JSON.stringify(ANSWER),
    })),
  };
  const schedule = {
    canBypassScheduleCheck: jest.fn(async () => false),
    validateBusinessHours: jest.fn(async (): Promise<any> => ({ isWithinBusinessHours: true })),
  };
  const bookings = {
    propose: jest.fn(async (reservation: unknown, _context: unknown): Promise<any> => ({ existing: [], options: null, reservation })),
  };
  const service = new ChatOrdersService(
    prisma as any,
    conversations as any,
    payments as any,
    productOptions as any,
    ai as any,
    schedule as any,
    bookings as any,
  );
  return { service, prisma, conversations, payments, productOptions, ai, schedule, bookings };
}

const asUser = <T>(run: () => Promise<T>, permissions = PERMISSIONS) =>
  RequestContextService.run(
    { store_id: 3, user_id: 4, organization_id: 1, permissions, is_super_admin: false, is_owner: false } as any,
    run,
  );

const body = (over: Record<string, unknown> = {}) =>
  ({
    message_ids: [1, 2, 3],
    client_request_id: 'request-0001',
    agreed_payments: [{ store_payment_method_id: 2 }],
    sale: { items: [{ product_id: 10 }], subtotal: 100, total_amount: 100, customer_id: 7 },
    ...over,
  }) as unknown as CreateChatOrderDto;

const code = (error: unknown) => (error as VendixHttpException).errorCode;

describe('QUI-1312 · ChatOrdersService', () => {
  describe('preorden', () => {
    it('la dirección sin ciudad propone el municipio de la tienda; con otra ciudad, no', async () => {
      const { service, ai, prisma } = setup();
      const cali = { city: 'Cali', state_province: 'Valle del Cauca', country_code: 'CO' };
      const ask = () => asUser(() => service.draft(5, { message_ids: [1, 2, 3] }, user));
      expect((await ask()).delivery).toMatchObject({ address: 'calle 10 #5-20', city: null, area: cali });
      expect(prisma.addresses.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ store_id: 3, user_id: null }) }),
      );

      const messages = [{ ...MESSAGES[1], body: 'a la calle 10 #5-20 en Palmira' }];
      const other = setup({ messages });
      other.ai.run.mockResolvedValue({
        success: true,
        content: JSON.stringify({ lines: [], delivery: { ...ANSWER.delivery, city: 'Palmira' } }),
      });
      const draft = await asUser(() => other.service.draft(5, { message_ids: [2] }, user));
      expect(draft.delivery).toMatchObject({ city: 'Palmira', area: null });
      expect(ai.run).toHaveBeenCalledTimes(1);
    });

    it('arma la preorden completa y a la IA solo le manda los mensajes', async () => {
      const { service, ai, payments } = setup();
      const draft = await asUser(() => service.draft(5, { message_ids: [1, 2, 3] }, user));
      expect(draft.ai_status).toBe('ok');
      expect(draft.lines.map((line) => [line.status, line.quantity, line.candidates[0].product_id])).toEqual([
        ['doubtful', 2, 11],
        ['sure', 1, 12],
      ]);
      expect(draft.lines[0].candidates).toHaveLength(2);
      expect(draft.lines[0].candidates[0].variant_id).toBeNull();
      expect(draft.lines[1].candidates[0].option_ids).toEqual([90]);
      expect(draft.payments[0].store_payment_method_id).toBe(2);
      expect(draft.delivery).toMatchObject({ type: 'delivery', address: 'calle 10 #5-20' });
      const sent = (ai.run.mock.calls[0][2] as any)[0].content;
      expect(JSON.parse(sent).messages).toHaveLength(3);
      expect(sent).not.toContain('Hamburguesa Clásica');
      expect(ai.run).toHaveBeenCalledTimes(1);
      expect(payments.processPosPayment).not.toHaveBeenCalled();
    });

    it('QUI-1516: la IA recibe el día de cada mensaje y la reserva leída va a la propuesta', async () => {
      const messages = [
        { ...MESSAGES[0], body: 'Quiero una mesa para el viernes a las 8:00 p. m. para 4 personas' },
        { ...MESSAGES[1], body: 'llámame al 300 000 0000' },
      ];
      const { service, ai, bookings } = setup({ messages });
      ai.run.mockResolvedValue({
        success: true,
        content: JSON.stringify({
          lines: [],
          customer: { phone: '300 000 0000' },
          reservation: {
            service: 'mesa', date: '2026-12-25', time: '20:00', people: 4,
            phrase: 'una mesa para el viernes a las 8:00 p. m. para 4 personas',
          },
        }),
      });
      const draft = await asUser(() => service.draft(5, { message_ids: [1, 2] }, user));
      const sent = JSON.parse((ai.run.mock.calls[0][2] as any)[0].content);
      expect(sent.messages[0].sent_on).toBe('miercoles 2026-12-23');
      expect(sent.today).toContain(draft.today);
      expect(bookings.propose).toHaveBeenCalledWith(
        expect.objectContaining({ service: 'mesa', date: '2026-12-25', time: '20:00', people: 4 }),
        { conversation_id: 5, since: MESSAGES[0].created_at, today: draft.today },
      );
      expect(draft.existing_bookings).toEqual([]);
      expect(draft.reservation).toMatchObject({ date: '2026-12-25' });
      expect(draft.customer).toMatchObject({ phone: '300 000 0000', phone_phrase: 'llámame al 300 000 0000' });
    });

    it('una edición ilegible no se manda a la IA y se avisa que no se leyó', async () => {
      const { service, ai } = setup({
        messages: [MESSAGES[0], { ...MESSAGES[1], body: 'Mensaje editado: no se pudo leer' }],
      });
      const draft = await asUser(() => service.draft(5, { message_ids: [1, 2] }, user));
      const sent = JSON.parse((ai.run.mock.calls[0][2] as any)[0].content);
      expect(sent.messages).toHaveLength(1);
      expect(draft.skipped_messages).toEqual([{ message_id: 2, types: ['unreadable_edit'] }]);
    });

    it('«sin gas» no elige la única variante «con gas» ni da el producto por seguro', async () => {
      const { service, ai, prisma } = setup({
        messages: [{ ...MESSAGES[0], body: 'una agua sin gas' }],
      });
      prisma.products.findMany.mockResolvedValue([
        { id: 20, name: 'Agua', product_variants: [variant(5, 'Con gas')] },
        { id: 21, name: 'Agua con gas', product_variants: [variant(6, '600ml'), variant(7, '1L')] },
      ]);
      ai.run.mockResolvedValue({
        success: true,
        content: JSON.stringify({
          lines: [{ phrase: 'una agua sin gas', message_id: 1, product: 'agua', variant: 'sin gas', quantity: 1 }],
        }),
      });
      const draft = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      const [water, sparkling] = [20, 21].map((id) =>
        draft.lines[0].candidates.find(({ product_id }) => product_id === id),
      );
      expect(water?.variant_id).toBeNull();
      expect(sparkling?.score).toBeLessThan(65);
    });

    it('«hielo extra» elige «Hielo»; «doble hielo» lo cobra una vez y pide revisar', async () => {
      const { service, ai } = setup({
        messages: [{ ...MESSAGES[0], body: 'una coca con hielo extra, doble hielo y limón' }],
      });
      const additionsOf = async (additions: string[]) => {
        ai.run.mockResolvedValue({
          success: true,
          content: JSON.stringify({ lines: [{ ...ANSWER.lines[1], additions }] }),
        });
        const draft = await asUser(() => service.draft(5, { message_ids: [1] }, user));
        const { option_ids, unmatched_additions, review_additions } = draft.lines[0].candidates[0];
        return [option_ids, unmatched_additions, review_additions];
      };
      expect(await additionsOf(['hielo extra'])).toEqual([[90], [], []]);
      expect(await additionsOf(['doble hielo'])).toEqual([[90], ['doble hielo'], ['doble hielo']]);
      expect(await additionsOf(['limón'])).toEqual([[], ['limón'], []]);
    });

    it('dice qué pidió el cliente por cada opción encontrada', async () => {
      const { service } = setup();
      const draft = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      expect(draft.lines[1].candidates[0].matched_additions).toEqual([{ option_id: 90, text: 'hielo' }]);
    });

    it('«hamburguesa» propone la hamburguesa antes que el pan para hamburguesa', async () => {
      const { service, prisma } = setup();
      prisma.products.findMany.mockResolvedValue([
        { id: 30, name: 'Pan para hamburguesa', product_variants: [] },
        { id: 31, name: 'Hamburguesa Clásica', product_variants: [] },
      ]);
      const draft = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      expect(draft.lines[0].candidates.map(({ product_id }) => product_id)).toEqual([31, 30]);
      expect(draft.lines[0].status).toBe('doubtful');
    });

    it('no propone planes de servicios: la ventana no los vende', async () => {
      const { service, prisma } = setup();
      await asUser(() => service.draft(5, { message_ids: [1] }, user));
      const [{ where }] = prisma.products.findMany.mock.calls[0] as any;
      expect(where).toMatchObject({ state: 'active', AND: [PRODUCT_NOT_PLAN_WHERE] });
    });

    it('sin saldo o con la IA caída responde vacío, no error', async () => {
      const { service, ai } = setup();
      ai.run.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_POOL_001));
      const broke = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      expect(broke).toMatchObject({ ai_status: 'no_balance', lines: [] });
      ai.run.mockResolvedValueOnce({ success: true, content: 'no es json' });
      const down = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      expect(down).toMatchObject({ ai_status: 'unavailable', lines: [] });
      ai.run.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.SUBSCRIPTION_INTERNAL_ERROR));
      const failed = await asUser(() => service.draft(5, { message_ids: [1] }, user));
      expect(failed.ai_status).toBe('unavailable');
    });

    it('avisa las notas de voz e imágenes que no se leyeron y no gasta IA sin texto', async () => {
      const { service, ai } = setup({
        messages: [{ id: 8, body: null, media: [{ type: 'audio' }], created_at: at }],
      });
      const draft = await asUser(() => service.draft(5, { message_ids: [8] }, user));
      expect(draft.ai_status).toBe('no_text');
      expect(draft.skipped_messages).toEqual([{ message_id: 8, types: ['audio'] }]);
      expect(ai.run).not.toHaveBeenCalled();
    });

    it('rechaza mensajes que no son de la conversación', async () => {
      const { service } = setup();
      await expect(
        asUser(() => service.draft(5, { message_ids: [1, 999] }, user)),
      ).rejects.toMatchObject({ errorCode: 'CRM_CHAT_ORDER_001' });
    });

    it.each(PERMISSIONS)('sin %s no hay preorden ni orden', async (missing) => {
      const { service, ai, payments } = setup();
      const rest = PERMISSIONS.filter((name) => name !== missing);
      const denied = await asUser(
        () => service.draft(5, { message_ids: [1] }, user).catch(code),
        rest,
      );
      expect(denied).toBe('AUTH_PERM_001');
      expect(await asUser(() => service.create(5, body(), user).catch(code), rest)).toBe('AUTH_PERM_001');
      expect(ai.run).not.toHaveBeenCalled();
      expect(payments.processPosPayment).not.toHaveBeenCalled();
    });
  });

  describe('notas internas como contexto (QUI-1529)', () => {
    const messages = [
      { id: 1, body: 'una de 45', media: null, created_at: at },
      { id: 2, body: 'y una 1.5', media: null, created_at: at },
    ];
    const notes = [
      { id: 11, body: 'ES UNA SALCHIPAPA', created_at: at },
      { id: 12, body: 'es una coca cola', created_at: at },
    ];
    const withNotes = () => {
      const all = setup({ messages, notes });
      all.prisma.products.findMany.mockResolvedValue([
        { id: 40, name: 'Salchipapa', product_variants: [] },
        { id: 41, name: 'Coca-Cola 1.5 L', product_variants: [] },
        { id: 42, name: 'Hamburguesa', product_variants: [] },
      ]);
      return all;
    };
    const answer = (...lines: unknown[]) => ({ success: true, content: JSON.stringify({ lines }) });

    it('«una de 45» y «y una 1.5» con sus notas proponen Salchipapa y Coca-Cola', async () => {
      const { service, ai, prisma } = withNotes();
      ai.run.mockResolvedValue(
        answer(
          { phrase: 'una de 45', message_id: 1, product: 'salchipapa', quantity: 1, variant: null },
          { phrase: 'una 1.5', message_id: 2, product: 'coca cola', quantity: 1, variant: '1.5' },
        ),
      );
      const draft = await asUser(() =>
        service.draft(5, { message_ids: [1, 2], note_ids: [11, 12] }, user),
      );
      expect(
        draft.lines.map((line) => [line.phrase, line.status, line.candidates[0].product_id, line.internal_note, line.note]),
      ).toEqual([
        ['una de 45', 'sure', 40, 'ES UNA SALCHIPAPA', null],
        ['una 1.5', 'sure', 41, 'es una coca cola', null],
      ]);
      expect(draft.order_note).toBeNull();
      expect(prisma.crm_messages.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: { in: [11, 12] }, conversation_id: 5, channel: 'internal_note', is_automatic: false },
        }),
      );
      const [rules, input] = ai.run.mock.calls[0][2] as any[];
      expect(rules).toMatchObject({ role: 'system', content: expect.stringContaining('Nota interna del asesor') });
      expect(input.role).toBe('user');
      expect(JSON.parse(input.content).internal_notes).toHaveLength(2);
    });

    it('sin notas la IA recibe lo mismo de siempre', async () => {
      const { service, ai, prisma } = withNotes();
      ai.run.mockResolvedValue(answer());
      await asUser(() => service.draft(5, { message_ids: [1, 2] }, user));
      const sent = ai.run.mock.calls[0][2] as any[];
      expect(sent).toHaveLength(1);
      expect(sent[0].role).toBe('user');
      expect(sent[0].content).not.toContain('internal_notes');
      expect(prisma.crm_messages.findMany).toHaveBeenCalledTimes(1);
    });

    it('rechaza una nota que no es de esta conversación sin llamar a la IA', async () => {
      const { service, ai } = withNotes();
      await expect(
        asUser(() => service.draft(5, { message_ids: [1], note_ids: [11, 99] }, user)),
      ).rejects.toMatchObject({ errorCode: 'CRM_CHAT_ORDER_001' });
      expect(ai.run).not.toHaveBeenCalled();
    });

    it('las notas son opcionales y no reemplazan los mensajes', async () => {
      const errors = async (value: object) =>
        (await validate(plainToInstance(DraftChatOrderDto, value))).map(({ property }) => property);
      expect(await errors({ message_ids: [1] })).toEqual([]);
      expect(await errors({ message_ids: [1], note_ids: [11] })).toEqual([]);
      expect(await errors({ message_ids: [1], note_ids: [11, 11] })).toEqual(['note_ids']);
      expect(await errors({ message_ids: [], note_ids: [11] })).toEqual(['message_ids']);
    });
  });

  describe('crear', () => {
    it('usa el carril del POS sin cobrar, aunque el cuerpo pida cobro u otra orden', async () => {
      const { service, payments, conversations } = setup();
      const result = await asUser(() =>
        service.create(
          5,
          body({
            sale: {
              items: [{ product_id: 10 }], subtotal: 100, total_amount: 100, customer_id: 7,
              is_draft: false, requires_payment: true, order_id: 12, table_id: 3,
              store_payment_method_id: 1, amount_received: 100, seller_code: 'X1', wallet_id: 9,
            },
          }),
          user,
        ),
      );
      const [sale] = payments.processPosPayment.mock.calls[0];
      expect(sale).toMatchObject({ is_draft: true, requires_payment: false, customer_id: 7 });
      for (const field of ['order_id', 'table_id', 'store_payment_method_id', 'amount_received', 'seller_code', 'wallet_id'] as const) {
        expect(sale[field]).toBeUndefined();
      }
      expect(sale.chat_origin).toMatchObject({
        conversation_id: 5,
        message_ids: [1, 2, 3],
        agreed_payments: [{ store_payment_method_id: 2, label: 'Transferencia Bancaria', amount: null }],
      });
      expect(result).toEqual({ order_id: 77, order_number: 'ORD-77', replayed: false });
      expect(conversations.addSystemNote).toHaveBeenCalledWith(5, expect.stringContaining('ORD-77'), {
        business_ref_type: 'order',
        business_ref_id: 77,
      });
    });

    it('la misma petición devuelve la orden ya creada', async () => {
      const { service, payments, conversations } = setup({
        events: [
          {
            order_id: 60,
            payload: { message_ids: [1], client_request_id: 'request-0001' },
            orders: { order_number: 'ORD-60', state: 'draft' },
          },
        ],
      });
      const result = await asUser(() => service.create(5, body(), user));
      expect(result).toEqual({ order_id: 60, order_number: 'ORD-60', replayed: true });
      expect(payments.processPosPayment).not.toHaveBeenCalled();
      expect(conversations.addSystemNote).not.toHaveBeenCalled();
    });

    describe('fuera del horario del POS', () => {
      const closed = { isWithinBusinessHours: false, message: 'Fuera de horario. Próxima apertura: Lunes' };

      it('un cajero no crea la orden y recibe el motivo', async () => {
        const { service, payments, schedule } = setup();
        schedule.validateBusinessHours.mockResolvedValue(closed);
        await expect(asUser(() => service.create(5, body(), user))).rejects.toMatchObject({
          errorCode: 'CRM_CHAT_ORDER_005',
          message: closed.message,
        });
        expect(schedule.validateBusinessHours).toHaveBeenCalledWith(3);
        expect(payments.processPosPayment).not.toHaveBeenCalled();
      });

      it('un administrador sí la crea, como en el POS', async () => {
        const { service, schedule } = setup();
        schedule.validateBusinessHours.mockResolvedValue(closed);
        schedule.canBypassScheduleCheck.mockResolvedValue(true);
        expect(await asUser(() => service.create(5, body(), user))).toMatchObject({ order_id: 77 });
      });

      it('el reintento de una orden ya creada la devuelve aunque haya cerrado', async () => {
        const { service, schedule } = setup({
          events: [
            {
              order_id: 60,
              payload: { message_ids: [1], client_request_id: 'request-0001' },
              orders: { order_number: 'ORD-60', state: 'draft' },
            },
          ],
        });
        schedule.validateBusinessHours.mockResolvedValue(closed);
        expect(await asUser(() => service.create(5, body(), user))).toMatchObject({ order_id: 60, replayed: true });
      });
    });

    it('dos clics a la vez: el segundo recibe la orden del primero', async () => {
      const { service, payments } = setup();
      payments.processPosPayment.mockRejectedValueOnce(
        new ChatOrderAlreadyCreatedError({
          order_id: 61, order_number: 'ORD-61', state: 'draft', message_ids: [1], client_request_id: 'request-0001',
        }),
      );
      expect(await asUser(() => service.create(5, body(), user))).toMatchObject({ order_id: 61, replayed: true });
    });

    it('la nota que falla no convierte la orden en error', async () => {
      const { service, conversations } = setup();
      conversations.addSystemNote.mockRejectedValueOnce(new Error('sse'));
      expect(await asUser(() => service.create(5, body(), user))).toMatchObject({ order_id: 77 });
    });

    it('rechaza una forma de pago que la tienda no tiene', async () => {
      const { service, payments } = setup();
      await expect(
        asUser(() => service.create(5, body({ agreed_payments: [{ store_payment_method_id: 99 }] }), user)),
      ).rejects.toMatchObject({ errorCode: 'CRM_CHAT_ORDER_003' });
      expect(payments.processPosPayment).not.toHaveBeenCalled();
    });
  });

  describe('candado dentro de la transacción', () => {
    const origin = {
      conversation_id: 5,
      message_ids: [2, 3],
      client_request_id: 'request-0002',
      confirm_duplicate: false,
      first_message_at: at,
      agreed_payments: [],
    };
    const tx = (state: string) => {
      const calls: string[] = [];
      return {
        calls,
        $executeRaw: jest.fn(async () => calls.push('lock')),
        order_events: {
          findMany: jest.fn(async () => {
            calls.push('read');
            return [
              {
                order_id: 60,
                payload: { message_ids: [1, 2], client_request_id: 'request-0001' },
                orders: { order_number: 'ORD-60', state },
              },
            ];
          }),
        },
      };
    };

    it('toma el candado antes de leer y avisa si los mensajes ya tienen orden', async () => {
      const db = tx('draft');
      const error = await claimChatOrder(db as any, 3, origin).catch((e) => e);
      expect(db.calls).toEqual(['lock', 'read']);
      expect(code(error)).toBe('CRM_CHAT_ORDER_002');
      expect(error.getResponse().details.orders).toEqual([{ order_id: 60, order_number: 'ORD-60' }]);
    });

    it('deja crear si la persona confirma o si la anterior se anuló', async () => {
      await expect(claimChatOrder(tx('draft') as any, 3, { ...origin, confirm_duplicate: true })).resolves.toBeUndefined();
      await expect(claimChatOrder(tx('cancelled') as any, 3, origin)).resolves.toBeUndefined();
    });

    it('la misma petición nunca crea otra, ni confirmando', async () => {
      await expect(
        claimChatOrder(tx('draft') as any, 3, {
          ...origin, client_request_id: 'request-0001', confirm_duplicate: true,
        }),
      ).rejects.toBeInstanceOf(ChatOrderAlreadyCreatedError);
    });

    it('guarda conversación, mensajes y pago acordado en el historial', async () => {
      const record = jest.fn(async () => undefined);
      await recordChatOrder({ record } as any, {} as any, { id: 77, store_id: 3, organization_id: 1 }, origin);
      expect(record).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          orderId: 77,
          type: 'order_created_from_chat',
          payload: expect.objectContaining({ conversation_id: 5, message_ids: [2, 3], channel: 'whatsapp' }),
        }),
      );
    });
  });

  it('el origen nunca se acepta desde la petición', async () => {
    const dto = plainToInstance(CreateChatOrderDto, {
      message_ids: [1],
      client_request_id: 'request-0001',
      agreed_payments: [],
      sale: { subtotal: 1, total_amount: 1, items: [], chat_origin: { conversation_id: 9 } },
    });
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
    expect(JSON.stringify(errors)).toContain('chat_origin');
  });
});

describe('QUI-1312 · forma de pago del mensaje', () => {
  const cash = { id: 1, name: 'Efectivo', type: 'cash' };
  const transfer = { id: 2, name: 'Transferencia Bancaria', type: 'bank_transfer' };
  const nequi = { id: 3, name: 'Nequi', type: 'bank_transfer' };

  it('primero por nombre y después por tipo', () => {
    expect(matchPaymentMethod('Nequi', [cash, transfer, nequi])).toBe(nequi);
    expect(matchPaymentMethod('Nequi', [cash, transfer])).toBe(transfer);
    expect(matchPaymentMethod('en efectivo', [cash, transfer])).toBe(cash);
  });

  it('no adivina si hay dos posibles o ninguna', () => {
    expect(matchPaymentMethod('Daviplata', [transfer, nequi])).toBeNull();
    expect(matchPaymentMethod('tarjeta', [cash, transfer])).toBeNull();
  });

  it('«a crédito» o «fiado» no es tarjeta, salvo que la nombre', () => {
    const card = { id: 4, name: 'Tarjeta de Crédito/Débito', type: 'card' };
    const plain = { id: 4, name: 'Tarjeta', type: 'card' };
    for (const method of [card, plain]) {
      for (const said of ['a crédito', 'crédito', 'fiado', 'me lo fía']) {
        expect(matchPaymentMethod(said, [cash, method])).toBeNull();
      }
      for (const said of ['tarjeta de crédito', 'tarjeta crédito', 'débito', 'datáfono']) {
        expect(matchPaymentMethod(said, [cash, method])).toBe(method);
      }
    }
    const store = { id: 5, name: 'Crédito', type: 'wallet' };
    expect(matchPaymentMethod('a crédito', [cash, plain, store])).toBe(store);
  });

  it('una marca distinta no es la que pidió', () => {
    expect(matchPaymentMethod('Daviplata', [cash, nequi])).toBeNull();
    expect(matchPaymentMethod('transferencia', [cash, nequi])).toBe(nequi);
    expect(matchPaymentMethod('Daviplata', [cash, transfer])).toBe(transfer);
  });
});

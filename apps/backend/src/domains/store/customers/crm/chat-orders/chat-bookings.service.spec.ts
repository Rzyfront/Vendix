import { RequestContextService } from '@common/context/request-context.service';
import { ChatBookingsService } from './chat-bookings.service';
import { CreateChatBookingDto } from './dto/chat-orders.dto';

const PERMISSIONS = ['store:crm_inbox:manage', 'store:reservations:create'];
const service = (id: number, name: string, over = {}) => ({ id, name, product_variants: [], provider_services: [], ...over });
const SAID = {
  service: 'mesa', date: '2026-12-25', time: '20:00', people: 4, place: null, note: null,
  phrase: 'una mesa para el viernes', phrases: {},
};
const CONTEXT = { conversation_id: 5, since: new Date('2026-12-23T15:00:00Z'), today: '2026-12-23' };
const EXISTING = { id: 80, booking_number: 'RES-80', date: new Date('2026-12-25T00:00:00Z'), start_time: '20:00' };
const REF_80 = { booking_id: 80, booking_number: 'RES-80', date: '2026-12-25', start_time: '20:00' };

function setup(options: { services?: any[]; previous?: any; similar?: any[]; notes?: any[]; channel?: string; product?: any } = {}) {
  const prisma = {
    crm_messages: {
      findMany: jest.fn(async ({ where }: any) =>
        where.channel === 'internal_note'
          ? (options.notes ?? [])
          : [{ id: 1, body: 'x', media: null, created_at: CONTEXT.since }],
      ),
    },
    products: {
      findMany: jest.fn(async () => options.services ?? [service(10, 'Reserva de mesa'), service(11, 'Corte de cabello')]),
      findFirst: jest.fn(async () =>
        options.product === undefined
          ? { service_duration_minutes: 90, product_variants: [] }
          : options.product,
      ),
    },
    tables: {
      findMany: jest.fn(async () => [
        { id: 1, name: 'Mesa 5', zone: 'Salón', capacity: 4 },
        { id: 2, name: 'Mesa 6', zone: 'Terraza', capacity: 6 },
      ]),
    },
    bookings: {
      findFirst: jest.fn(async (..._args: any[]) => options.previous ?? null),
      findMany: jest.fn(async (..._args: any[]) => options.similar ?? []),
    },
  };
  const conversations = {
    findOne: jest.fn(async () => ({ id: 5, channel: options.channel ?? 'whatsapp' })),
    addSystemNote: jest.fn(async (..._args: any[]) => 1),
  };
  const reservations = {
    create: jest.fn(async (_dto: any, _options?: any) => ({ id: 88, booking_number: 'RES-88', start_time: '20:00' })),
  };
  const bookings = new ChatBookingsService(prisma as any, conversations as any, reservations as any);
  return { bookings, prisma, conversations, reservations };
}

const asUser = <T>(run: () => Promise<T>, permissions = PERMISSIONS) =>
  RequestContextService.run(
    { store_id: 3, user_id: 4, organization_id: 1, permissions, is_super_admin: false, is_owner: false } as any,
    run,
  );

const body = (over: Partial<CreateChatBookingDto> = {}): CreateChatBookingDto => ({
  message_ids: [1],
  client_request_id: 'request-0001',
  customer_id: 7,
  product_id: 10,
  date: '2026-12-25',
  start_time: '20:00',
  people: 4,
  ...over,
});

describe('QUI-1516 · ChatBookingsService', () => {
  describe('propuesta', () => {
    it('empareja el servicio y la mesa que nombró el cliente', async () => {
      const { bookings, reservations } = setup();
      const { reservation, options } = await asUser(() => bookings.propose({ ...SAID, date: CONTEXT.today, place: 'mesa 5' }, CONTEXT));
      expect(reservation).toMatchObject({ product_id: 10, table_id: 1, people: 4, note: null });
      expect(options?.services).toHaveLength(2);
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('para otro día no elige la mesa, que quedaría reservada desde ya: la deja en la nota', async () => {
      const { bookings } = setup();
      const { reservation } = await asUser(() => bookings.propose({ ...SAID, place: 'mesa 5' }, CONTEXT));
      expect(reservation).toMatchObject({ product_id: 10, table_id: null, note: 'mesa 5' });
    });

    it('avisa la reserva que ya salió de la conversación después de esos mensajes', async () => {
      const { bookings, prisma } = setup({ notes: [{ business_ref_id: 80 }], similar: [EXISTING] });
      expect((await asUser(() => bookings.propose(SAID, CONTEXT))).existing).toEqual([REF_80]);
      expect(prisma.crm_messages.findMany.mock.calls[0][0].where).toMatchObject({
        conversation_id: 5, business_ref_type: 'booking', created_at: { gte: CONTEXT.since },
      });
      const clean = setup();
      expect((await asUser(() => clean.bookings.propose(SAID, CONTEXT))).existing).toEqual([]);
      expect(clean.prisma.bookings.findMany).not.toHaveBeenCalled();
    });

    it('un lugar que no es una mesa de la tienda queda en la nota', async () => {
      const { bookings } = setup();
      const { reservation } = await asUser(() =>
        bookings.propose({ ...SAID, place: 'la terraza', note: 'es un cumpleaños' }, CONTEXT),
      );
      expect(reservation).toMatchObject({ table_id: null, note: 'la terraza · es un cumpleaños' });
    });

    it('con un solo servicio reservable propone ese; con varios sin parecido, ninguno', async () => {
      const one = setup({ services: [service(12, 'Cena')] });
      expect((await asUser(() => one.bookings.propose(SAID, CONTEXT))).reservation).toMatchObject({ product_id: 12 });
      const many = setup({ services: [service(12, 'Cena'), service(13, 'Masaje')] });
      expect((await asUser(() => many.bookings.propose(SAID, CONTEXT))).reservation).toMatchObject({ product_id: null });
    });

    it('dice qué servicios necesitan un profesional libre', async () => {
      const { bookings } = setup({
        services: [
          service(12, 'Corte', { booking_mode: 'provider_required', provider_services: [{ id: 1 }] }),
          service(13, 'Lavado', { booking_mode: 'provider_required' }),
          service(14, 'Mesa', { booking_mode: 'free_booking', provider_services: [{ id: 2 }] }),
        ],
      });
      const { options } = await asUser(() => bookings.propose(null, CONTEXT));
      expect(options?.services.map(({ needs_provider }) => needs_provider)).toEqual([true, false, false]);
      expect(options?.services[0]).not.toHaveProperty('provider_services');
    });

    it('sin permiso de reservas no lista nada; sin servicios lo dice con la lista vacía', async () => {
      const denied = setup();
      const answer = await asUser(() => denied.bookings.propose(SAID, CONTEXT), ['store:crm_inbox:manage']);
      expect(answer.options).toBeNull();
      expect(answer.reservation).toMatchObject({ date: '2026-12-25', product_id: null });
      expect(denied.prisma.products.findMany).not.toHaveBeenCalled();
      const empty = setup({ services: [] });
      expect((await asUser(() => empty.bookings.propose(null, CONTEXT))).options).toEqual({ services: [], tables: [] });
    });
  });

  describe('crear', () => {
    it('pasa por la agenda con lo corregido, sin saltar la disponibilidad, y deja la nota', async () => {
      const { bookings, reservations, conversations } = setup();
      const result = await asUser(() => bookings.create(5, body({ table_id: 1, notes: 'cumpleaños' })));
      expect(result).toEqual({
        booking_id: 88, booking_number: 'RES-88', date: '2026-12-25', start_time: '20:00', replayed: false,
      });
      const sent = reservations.create.mock.calls[0][0];
      expect(sent).toMatchObject({
        customer_id: 7, product_id: 10, date: '2026-12-25', start_time: '20:00', end_time: '21:30',
        table_id: 1, channel: 'whatsapp', notes: 'Personas: 4 · cumpleaños', cart_item_id: 'chat-request-0001',
      });
      expect(sent.skip_availability_check).toBeUndefined();
      // Sin un profesional libre la agenda la rechaza.
      expect(reservations.create.mock.calls[0][1]).toEqual({ requireFreeProvider: true });
      expect(conversations.addSystemNote).toHaveBeenCalledWith(5, expect.stringContaining('RES-88'), {
        business_ref_type: 'booking', business_ref_id: 88,
      });
    });

    it('si la nota falla, la reserva sigue creada', async () => {
      const { bookings, conversations } = setup();
      conversations.addSystemNote.mockRejectedValueOnce(new Error('x'));
      expect((await asUser(() => bookings.create(5, body()))).booking_id).toBe(88);
    });

    it('un reintento devuelve la reserva que ya existe', async () => {
      const { bookings, reservations, prisma } = setup({ previous: EXISTING });
      const result = await asUser(() => bookings.create(5, body()));
      expect(result).toEqual({ ...REF_80, replayed: true });
      expect(reservations.create).not.toHaveBeenCalled();
      // Solo la misma petición: otra reserva parecida nunca se da por creada.
      const { where } = prisma.bookings.findFirst.mock.calls[0][0];
      expect(where).toMatchObject({ store_id: 3, cart_item_id: 'chat-request-0001' });
      expect(where.OR).toBeUndefined();
    });

    it.each([
      ['mesa para 8 en otra mesa, con una de 4 a la misma hora', { people: 8, table_id: 2 }],
      ['un segundo corte a la misma hora, para el hijo', { product_id: 11, notes: 'para el hijo' }],
    ])('%s: avisa, no crea, y con la confirmación crea otra', async (_name, over) => {
      const { bookings, reservations, prisma } = setup({ similar: [EXISTING] });
      await expect(asUser(() => bookings.create(5, body(over)))).rejects.toMatchObject({
        errorCode: 'CRM_CHAT_BOOKING_002',
      });
      expect(reservations.create).not.toHaveBeenCalled();
      expect(prisma.bookings.findMany.mock.calls[0][0].where).toMatchObject({
        store_id: 3,
        OR: [{ customer_id: 7, date: new Date('2026-12-25'), start_time: '20:00' }],
      });
      const result = await asUser(() => bookings.create(5, body({ ...over, confirm_duplicate: true })));
      expect(result).toMatchObject({ booking_id: 88, replayed: false });
      expect(reservations.create).toHaveBeenCalledTimes(1);
    });

    it('sin permiso, por otro canal o con un servicio no reservable no crea', async () => {
      const denied = setup();
      await expect(asUser(() => denied.bookings.create(5, body()), ['store:crm_inbox:manage'])).rejects.toMatchObject({
        errorCode: 'AUTH_PERM_001',
      });
      const email = setup({ channel: 'email' });
      await expect(asUser(() => email.bookings.create(5, body()))).rejects.toMatchObject({
        errorCode: 'CRM_CHAT_ORDER_001',
      });
      const gone = setup({ product: null });
      await expect(asUser(() => gone.bookings.create(5, body()))).rejects.toMatchObject({
        errorCode: 'CRM_CHAT_BOOKING_001',
      });
      for (const { reservations } of [denied, email, gone]) expect(reservations.create).not.toHaveBeenCalled();
    });
  });
});

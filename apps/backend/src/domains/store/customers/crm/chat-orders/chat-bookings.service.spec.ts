import { RequestContextService } from '@common/context/request-context.service';
import { ChatBookingsService } from './chat-bookings.service';
import { CreateChatBookingDto } from './dto/chat-orders.dto';

const PERMISSIONS = ['store:crm_inbox:manage', 'store:reservations:create'];
const service = (id: number, name: string, over = {}) => ({ id, name, product_variants: [], ...over });
const SAID = {
  service: 'mesa', date: '2026-12-25', time: '20:00', people: 4, place: null, note: null,
  phrase: 'una mesa para el viernes',
};

function setup(options: { services?: any[]; previous?: any; channel?: string; product?: any } = {}) {
  const prisma = {
    crm_messages: { findMany: jest.fn(async () => [{ id: 1, body: 'x', media: null, created_at: new Date() }]) },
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
    bookings: { findFirst: jest.fn(async (..._args: any[]) => options.previous ?? null) },
  };
  const conversations = {
    findOne: jest.fn(async () => ({ id: 5, channel: options.channel ?? 'whatsapp' })),
    addSystemNote: jest.fn(async (..._args: any[]) => 1),
  };
  const reservations = {
    create: jest.fn(async (_dto: any) => ({ id: 88, booking_number: 'RES-88', start_time: '20:00' })),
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
      const { reservation, options } = await asUser(() => bookings.propose({ ...SAID, place: 'mesa 5' }));
      expect(reservation).toMatchObject({ product_id: 10, table_id: 1, people: 4, note: null });
      expect(options?.services).toHaveLength(2);
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('un lugar que no es una mesa de la tienda queda en la nota', async () => {
      const { bookings } = setup();
      const { reservation } = await asUser(() =>
        bookings.propose({ ...SAID, place: 'la terraza', note: 'es un cumpleaños' }),
      );
      expect(reservation).toMatchObject({ table_id: null, note: 'la terraza · es un cumpleaños' });
    });

    it('con un solo servicio reservable propone ese; con varios sin parecido, ninguno', async () => {
      const one = setup({ services: [service(12, 'Cena')] });
      expect((await asUser(() => one.bookings.propose(SAID))).reservation).toMatchObject({ product_id: 12 });
      const many = setup({ services: [service(12, 'Cena'), service(13, 'Masaje')] });
      expect((await asUser(() => many.bookings.propose(SAID))).reservation).toMatchObject({ product_id: null });
    });

    it('sin permiso de reservas no lista nada; sin servicios lo dice con la lista vacía', async () => {
      const denied = setup();
      const answer = await asUser(() => denied.bookings.propose(SAID), ['store:crm_inbox:manage']);
      expect(answer.options).toBeNull();
      expect(answer.reservation).toMatchObject({ date: '2026-12-25', product_id: null });
      expect(denied.prisma.products.findMany).not.toHaveBeenCalled();
      const empty = setup({ services: [] });
      expect((await asUser(() => empty.bookings.propose(null))).options).toEqual({ services: [], tables: [] });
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
      const { bookings, reservations, prisma } = setup({
        previous: { id: 80, booking_number: 'RES-80', date: new Date('2026-12-25T00:00:00Z'), start_time: '20:00' },
      });
      const result = await asUser(() => bookings.create(5, body()));
      expect(result).toMatchObject({ booking_id: 80, date: '2026-12-25', replayed: true });
      expect(reservations.create).not.toHaveBeenCalled();
      expect(prisma.bookings.findFirst.mock.calls[0][0].where.store_id).toBe(3);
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

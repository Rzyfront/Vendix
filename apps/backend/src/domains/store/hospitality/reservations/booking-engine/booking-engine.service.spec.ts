import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import type { PaymentRequestPaidEvent } from '../../../payment-requests/payment-requests.service';
import {
  LodgingBookingEngineService,
  HOLD_PAYMENT_GRACE_MS,
  NOTHING_TO_COLLECT_ONLINE,
  ONLINE_PAYMENT_UNAVAILABLE,
  PAYMENT_PAGE_METHOD,
  RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD,
  RESUME_UNAVAILABLE,
  SETTLE_RETRY_GRACE_MS,
  WEB_HOLD_REQUEST_CANCELLED_REASON,
  WEB_HOLD_EXPIRED_REASON,
  WEB_HOLD_REASON,
} from './booking-engine.service';

const NOW = new Date('2026-11-01T15:00:00.000Z');

const QUOTE = {
  unit_type: { id: 3, name: 'Doble' },
  available: 2,
  rate_plan: { id: 5, name: 'Flexible' },
  total_amount: '750000.00',
  deposit_percent: '30',
  cancellation_policy: null,
  restrictions: [] as string[],
};

const RESERVATION = {
  id: 40,
  reservation_number: 'H-0040',
  total_amount: new Prisma.Decimal(750000),
  rooms: [{ deposit_percent: new Prisma.Decimal(30), unit_type: { name: 'Doble' } }],
};

const HOLD = {
  unit_type_id: 3,
  arrival_date: '2026-11-20',
  departure_date: '2026-11-23',
  adults: 2,
};

/** Store payment method rows as `listOnlinePageMethods` reads them. */
const method = (type: string, extra: Record<string, unknown> = {}) => ({
  id: type === 'bank_transfer' ? 8 : 9,
  display_name: null,
  min_amount: null,
  max_amount: null,
  custom_config: type === 'bank_transfer' ? { bank_name: 'Bancolombia', account_number: '123' } : null,
  system_payment_method: {
    display_name: type,
    type,
    provider: null,
    processing_mode: 'ONLINE',
    logo_url: null,
  },
  ...extra,
});

function build() {
  const payments: Record<string, any>[] = [];
  const requests: Record<string, any>[] = [];
  /** Reservation status seen by payment queries that filter on it (default `tentative`). */
  const reservationStatus: Record<number, string> = {};
  const matchesPaid = (p: Record<string, any>, where: any) =>
    (where.paid_at?.lt === undefined || (p.paid_at != null && p.paid_at < where.paid_at.lt)) &&
    (where.reservation?.status === undefined ||
      (reservationStatus[p.reservation_id] ?? 'tentative') === where.reservation.status);
  const prisma: Record<string, any> = {
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: { hospitality: { booking_hold_minutes: 20 } } })),
    },
    stores: { findFirst: jest.fn(async () => ({ timezone: 'America/Bogota' })) },
    lodging_rate_plans: { findFirst: jest.fn(async () => ({ id: 5 })) },
    lodging_unit_types: {
      findMany: jest.fn(async () => [
        {
          id: 3,
          name: 'Doble',
          description: null,
          bed_config: null,
          max_adults: 2,
          max_children: 0,
          max_occupancy: 2,
          images: ['rooms/doble.jpg'],
          amenities: [],
        },
      ]),
    },
    store_payment_methods: {
      findMany: jest.fn(async (): Promise<unknown[]> => [method('wompi'), method('bank_transfer')]),
    },
    lodging_reservations: {
      findMany: jest.fn(async (): Promise<Array<{ id: number }>> => []),
      findFirst: jest.fn(async (): Promise<Record<string, unknown> | null> => ({ status: 'cancelled' })),
    },
    lodging_reservation_events: { create: jest.fn(async () => ({})) },
    lodging_reservation_payments: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: payments.length + 1, ...data };
        payments.push(row);
        return row;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = [...payments]
          .reverse()
          .find(
            (p) =>
              (where.payment_link_id === undefined || p.payment_link_id === where.payment_link_id) &&
              (where.reservation_id === undefined || p.reservation_id === where.reservation_id) &&
              (where.method === undefined || p.method === where.method) &&
              where.status.in.includes(p.status) &&
              matchesPaid(p, where),
          );
        return row
          ? {
              id: row.id,
              status: row.status,
              amount: row.amount,
              method: row.method,
              reservation: { id: row.reservation_id, reservation_number: 'H-0040', customer_id: 272 },
            }
          : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        payments.filter(
          (p) =>
            (where.reservation_id === undefined
              ? where.reservation !== undefined
              : p.reservation_id === where.reservation_id) &&
            p.status === where.status &&
            matchesPaid(p, where),
        ),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const ids: number[] = where.id?.in ?? [where.id];
        const hit = payments.filter((p) => ids.includes(p.id) && p.status === where.status);
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      }),
    },
    payment_requests: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          [...requests]
            .reverse()
            .find(
              (r) =>
                (typeof where.purpose === 'string' ? r.purpose === where.purpose : where.purpose.in.includes(r.purpose)) &&
                (where.status === undefined ||
                  (typeof where.status === 'string' ? r.status === where.status : where.status.in.includes(r.status))),
            ) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        requests.filter((r) => r.purpose.startsWith(where.purpose.startsWith) && r.status === where.status),
      ),
    },
    payment_links: { updateMany: jest.fn(async () => ({ count: 1 })) },
    domain_settings: {
      findFirst: jest.fn(async (): Promise<{ hostname: string } | null> => ({ hostname: 'hotel.example.com' })),
    },
  };
  // One transaction: the callback runs against the same fake tables.
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  const reservations = {
    quote: jest.fn(async (): Promise<typeof QUOTE> => QUOTE),
    create: jest.fn(async () => RESERVATION),
    confirmHold: jest.fn(async () => true),
    releaseHold: jest.fn(async (_id: number, _reason: string, _options?: unknown) => true),
  };
  let tokens = 0;
  const paymentRequests = {
    createInTx: jest.fn(async (_tx: unknown, input: Record<string, any>): Promise<unknown> => {
      const request = { id: 70 + requests.length, status: 'pending', expires_at: input.expires_at, ...input };
      requests.push(request);
      tokens += 1;
      return { request, publicToken: `tok-${tokens}` };
    }),
    rotateTokenInTx: jest.fn(async (): Promise<{ publicToken: string }> => {
      tokens += 1;
      return { publicToken: `tok-${tokens}` };
    }),
  };
  const email = { sendEmail: jest.fn(async () => ({ success: true })) };
  const events = { emit: jest.fn() };
  const runner = { runInStoreContext: jest.fn(async (_id: number, fn: () => unknown) => fn()) };
  const s3 = { signUrl: jest.fn(async (key: string) => `https://s3/${key}`) };
  const addi = { availability: jest.fn(async () => ({ available: true })) };
  const service = new LodgingBookingEngineService(
    prisma as any,
    reservations as any,
    paymentRequests as any,
    s3 as any,
    email as any,
    events as any,
    runner as any,
    // Flow on, no store template: the sender asks for the default email.
    { send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }) } as any,
    { get: () => addi } as any,
  );
  return {
    service,
    addi,
    prisma,
    reservations,
    paymentRequests,
    email,
    events,
    payments,
    requests,
    runner,
    s3,
    reservationStatus,
  };
}

/** A hold created before QUI-1063: its own single-use Wompi link (900). */
function legacyHold(payments: Record<string, any>[]) {
  payments.push({
    id: payments.length + 1,
    store_id: 10,
    reservation_id: 40,
    status: 'pending',
    amount: new Prisma.Decimal(225000),
    method: 'wompi_link',
    payment_link_id: 900,
  });
}

/** `payment_request.paid` of the hold's payment page. */
const paid = (method: 'wompi' | 'transfer', extra: Partial<PaymentRequestPaidEvent> = {}): PaymentRequestPaidEvent => ({
  store_id: 10,
  payment_request_id: 70,
  purpose: 'lodging_hold:40',
  amount: 225000,
  method,
  paid_at: NOW,
  ...extra,
});

const CONFIRMATION_ROW = {
  reservation_number: 'H-0040',
  arrival_date: new Date('2026-11-20T00:00:00.000Z'),
  departure_date: new Date('2026-11-23T00:00:00.000Z'),
  total_amount: new Prisma.Decimal(750000),
  customer: { email: 'huesped@example.com', first_name: 'Ana' },
  store: { name: 'Hotel Roku' },
  rooms: [{ adults: 2, children: 0, cancellation_policy_snapshot: null, unit_type: { name: 'Doble' } }],
};

describe('LodgingBookingEngineService (H6.6)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick'] });
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 10 } as any);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('hotelInfo (H4.3)', () => {
    it('el motor muestra el RNT del hotel y sus horas antes de buscar', async () => {
      const { service, prisma } = build();
      (prisma.store_settings.findFirst as jest.Mock).mockResolvedValueOnce({
        settings: { hospitality: { rnt_number: ' 12345 ', check_in_time: '14:00' } },
      });
      await expect(service.hotelInfo()).resolves.toEqual({
        rnt_number: '12345',
        check_in_time: '14:00',
        check_out_time: '12:00',
      });
    });

    it('sin RNT el motor sigue funcionando y no muestra número', async () => {
      const { service } = build();
      await expect(service.hotelInfo()).resolves.toMatchObject({ rnt_number: null });
    });
  });

  describe('search', () => {
    const STAY = { arrival_date: '2026-11-20', departure_date: '2026-11-23', adults: 2, children: 0 };

    it('la tienda online cotiza sin huésped y con las fotos firmadas', async () => {
      const { service, reservations, s3 } = build();
      const result = await service.search(STAY);
      expect(reservations.quote).toHaveBeenCalledWith(expect.not.objectContaining({ customer_id: expect.anything() }));
      expect(s3.signUrl).toHaveBeenCalledWith('rooms/doble.jpg');
      expect(result.room_types[0].images).toEqual(['https://s3/rooms/doble.jpg']);
    });

    it('recepción (Vexi) cotiza con el cupo del huésped y sin firmar fotos', async () => {
      const { service, reservations, s3 } = build();
      const result = await service.search(STAY, { customer_id: 272, with_images: false });
      expect(reservations.quote).toHaveBeenCalledWith(expect.objectContaining({ customer_id: 272, unit_type_id: 3 }));
      expect(s3.signUrl).not.toHaveBeenCalled();
      expect(result.room_types[0].images).toEqual([]);
    });
  });

  describe('hold (QUI-1063: página de pago de la tienda)', () => {
    it('reserva tentativa por los minutos de la tienda y página de pago por el depósito que vence con ella', async () => {
      const { service, reservations, paymentRequests, payments } = build();
      const result = await service.hold(272, HOLD);

      const expires_at = new Date('2026-11-01T15:20:00.000Z');
      expect(reservations.create).toHaveBeenCalledWith(
        {
          arrival_date: '2026-11-20',
          departure_date: '2026-11-23',
          customer_id: 272,
          notes: undefined,
          rooms: [{ unit_type_id: 3, adults: 2, children: 0, rate_plan_id: 5 }],
        },
        { expires_at, reason: WEB_HOLD_REASON },
      );
      expect(paymentRequests.createInTx).toHaveBeenCalledWith(expect.anything(), {
        purpose: 'lodging_hold:40',
        amount: expect.anything(),
        description: 'Reserva H-0040 · Doble',
        expires_at,
        currency: 'COP',
      });
      expect(paymentRequests.createInTx.mock.calls[0][1].amount.toFixed(2)).toBe('225000.00');
      // A direct payment of the reservation, never a deposit (D3); how it is paid is known later.
      expect(payments).toEqual([
        expect.objectContaining({ store_id: 10, reservation_id: 40, status: 'pending', method: PAYMENT_PAGE_METHOD }),
      ]);
      expect(payments[0].payment_link_id).toBeUndefined();
      expect(payments[0].amount.toFixed(2)).toBe('225000.00');
      expect(result).toEqual({
        reservation_id: 40,
        reservation_number: 'H-0040',
        hold_expires_at: expires_at,
        amount_due: '225000.00',
        payment_path: '/pagar/tok-1',
        checkout_url: null,
      });
    });

    it('si la página de pago no se abre la reserva se libera y el viajero ve el mensaje', async () => {
      const { service, reservations, paymentRequests, payments } = build();
      paymentRequests.createInTx.mockRejectedValueOnce(new Error('db down'));
      const error = await service.hold(272, HOLD).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.message).toBe('No pudimos iniciar el pago en línea. Intenta de nuevo o contacta al hotel.');
      expect(reservations.releaseHold).toHaveBeenCalledWith(40, 'No se pudo iniciar el pago en línea', {
        request_status: 'cancelled',
      });
      expect(payments).toHaveLength(0);
    });

    it('sin medios de pago en línea no crea ni libera reservas y el huésped ve por qué (S8)', async () => {
      const { service, prisma, reservations, paymentRequests, payments } = build();
      prisma.store_payment_methods.findMany.mockResolvedValueOnce([]);
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 33 }]);

      const error = await service.hold(272, HOLD).catch((e) => e);

      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.message).toBe(ONLINE_PAYMENT_UNAVAILABLE);
      expect(reservations.create).not.toHaveBeenCalled();
      expect(reservations.releaseHold).not.toHaveBeenCalled();
      expect(paymentRequests.createInTx).not.toHaveBeenCalled();
      expect(payments).toHaveLength(0);
    });

    it('con solo transferencia (sin Wompi) sí reserva', async () => {
      const { service, prisma, paymentRequests } = build();
      prisma.store_payment_methods.findMany.mockResolvedValueOnce([method('bank_transfer')]);
      await expect(service.hold(272, HOLD)).resolves.toMatchObject({ payment_path: '/pagar/tok-1' });
      expect(paymentRequests.createInTx).toHaveBeenCalledTimes(1);
    });

    it('con solo Addi reserva si Addi acepta el valor; si no, no aparta la habitación (QUI-1406)', async () => {
      const { service, prisma, addi, reservations } = build();
      prisma.store_payment_methods.findMany.mockResolvedValue([method('addi')]);
      addi.availability.mockResolvedValueOnce({ available: false });

      const error = await service.hold(272, HOLD).catch((e) => e);

      expect(error.message).toBe(ONLINE_PAYMENT_UNAVAILABLE);
      expect(addi.availability).toHaveBeenCalledWith(10, 225000);
      expect(reservations.create).not.toHaveBeenCalled();
      await expect(service.hold(272, HOLD)).resolves.toMatchObject({ payment_path: '/pagar/tok-1' });
    });

    it('usa el mismo filtro de la página de pago: métodos en línea activos, sin efectivo ni wallet', async () => {
      const { service, prisma } = build();
      await service.hold(272, HOLD);
      expect(prisma.store_payment_methods.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            state: 'enabled',
            AND: [
              { system_payment_method: { processing_mode: { in: ['DIRECT', 'ONLINE'] } } },
              { system_payment_method: { type: { not: 'cash' } } },
              { system_payment_method: { NOT: { type: 'wallet' } } },
            ],
          },
        }),
      );
    });

    it('un método que no cubre el monto (máximo) o que solo da instrucciones no basta para reservar', async () => {
      const { service, prisma, reservations } = build();
      prisma.store_payment_methods.findMany.mockResolvedValueOnce([
        method('wompi', { max_amount: '100000' }),
        method('voucher', { custom_config: { voucher_instructions: 'Paga en caja' } }),
      ]);
      const error = await service.hold(272, HOLD).catch((e) => e);
      expect(error.message).toBe(ONLINE_PAYMENT_UNAVAILABLE);
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('un nuevo hold del mismo huésped libera el anterior sin pagar', async () => {
      const { service, prisma, reservations } = build();
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 33 }]);
      await service.hold(272, HOLD);
      expect(prisma.lodging_reservations.findMany).toHaveBeenCalledWith({
        where: { customer_id: 272, status: 'tentative', hold_expires_at: { not: null } },
        select: { id: true },
      });
      // The release keeps a hold whose receipt is under review (LodgingReservationsService.releaseHold).
      // `expired`: a Wompi payment still in flight on the replaced hold settles late and is flagged for refund.
      expect(reservations.releaseHold).toHaveBeenCalledWith(
        33,
        'Reserva web reemplazada por una nueva del mismo huésped',
        { request_status: 'expired' },
      );
    });

    it('QUI-1063c (decisión 9): con una reserva en revisión el huésped no puede crear otra y ve por qué', async () => {
      const { service, prisma, reservations, requests, paymentRequests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'awaiting_confirmation';
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      reservations.create.mockClear();

      await expect(service.hold(272, HOLD)).rejects.toMatchObject({
        errorCode: 'PAYMENT_REQUEST_AWAITING_CONFIRMATION',
        message: RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD,
      });
      expect(reservations.create).not.toHaveBeenCalled();
      expect(reservations.releaseHold).not.toHaveBeenCalled();
      expect(paymentRequests.createInTx).toHaveBeenCalledTimes(1);
    });

    it('QUI-1063c (decisión 9): un hold anterior sin comprobante en revisión no bloquea', async () => {
      const { service, prisma, reservations, requests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'pending';
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);

      await service.hold(272, HOLD);
      expect(reservations.releaseHold).toHaveBeenCalledWith(
        40,
        'Reserva web reemplazada por una nueva del mismo huésped',
        { request_status: 'expired' },
      );
    });

    it('QUI-1063c (P3-2): si el huésped envía el comprobante del hold anterior durante la nueva reserva, no se crea otra', async () => {
      const { service, prisma, reservations, requests, paymentRequests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'pending';
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      // The receipt lands between the check and the release: the release keeps the hold.
      reservations.releaseHold.mockImplementationOnce(async () => {
        requests[0].status = 'awaiting_confirmation';
        return false;
      });
      reservations.create.mockClear();

      await expect(service.hold(272, HOLD)).rejects.toMatchObject({
        errorCode: 'PAYMENT_REQUEST_AWAITING_CONFIRMATION',
        message: RECEIPT_IN_REVIEW_BLOCKS_NEW_HOLD,
      });
      expect(reservations.create).not.toHaveBeenCalled();
      expect(paymentRequests.createInTx).toHaveBeenCalledTimes(1);
    });

    it('QUI-1063c (P3-2): un hold anterior que otro proceso ya cerró (sin revisión) no bloquea', async () => {
      const { service, prisma, reservations, requests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'expired';
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      reservations.releaseHold.mockResolvedValueOnce(false);
      reservations.create.mockClear();

      await service.hold(272, HOLD);
      expect(reservations.create).toHaveBeenCalledTimes(1);
    });

    it('si el precio cambió entre la cotización y la reserva, valida el monto que se cobra', async () => {
      const { service, prisma, reservations, paymentRequests } = build();
      // The created reservation costs more than quoted, above the methods' maximum.
      reservations.create.mockResolvedValueOnce({ ...RESERVATION, total_amount: new Prisma.Decimal(5_000_000) });
      prisma.store_payment_methods.findMany
        .mockResolvedValueOnce([method('bank_transfer', { max_amount: 1_000_000 })])
        .mockResolvedValueOnce([method('bank_transfer', { max_amount: 1_000_000 })]);
      const error = await service.hold(272, HOLD).catch((e) => e);
      expect(error.message).toBe(ONLINE_PAYMENT_UNAVAILABLE);
      expect(reservations.releaseHold).toHaveBeenCalledWith(40, 'No se pudo iniciar el pago en línea', {
        request_status: 'cancelled',
      });
      expect(paymentRequests.createInTx).not.toHaveBeenCalled();
    });

    it('una estadía sin valor que cobrar no crea la reserva y lo dice', async () => {
      const { service, reservations } = build();
      reservations.quote.mockResolvedValueOnce({ ...QUOTE, total_amount: '0.00' });
      const error = await service.hold(272, HOLD).catch((e) => e);
      expect(error.message).toBe(NOTHING_TO_COLLECT_ONLINE);
      expect(reservations.create).not.toHaveBeenCalled();
    });

    it('no reserva noches pasadas', async () => {
      const { service, reservations } = build();
      const error = await service
        .hold(272, { ...HOLD, arrival_date: '2026-10-30', departure_date: '2026-11-02' })
        .catch((e) => e);
      expect(error.message).toBe('La llegada no puede ser una fecha pasada');
      expect(reservations.create).not.toHaveBeenCalled();
    });
  });

  describe('estado para el viajero', () => {
    it('con la página de pago abierta dice que se puede retomar sin rotar el token (el sondeo no escribe)', async () => {
      const { service, prisma, paymentRequests } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce({
        ...CONFIRMATION_ROW,
        id: 40,
        status: 'tentative',
        hold_expires_at: new Date('2026-11-01T15:20:00.000Z'),
        rooms: [{ adults: 2, children: 0, unit_type: { name: 'Doble' } }],
        online_payments: [
          { status: 'pending', amount: new Prisma.Decimal(225000), method: PAYMENT_PAGE_METHOD, payment_link: null },
        ],
      });
      const view = await service.findForCustomer(40, 272);
      expect(paymentRequests.rotateTokenInTx).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1); // only the hold itself
      expect(view).toMatchObject({ payment_status: 'pending', can_resume: true, checkout_url: null, rejection_reason: null });
      expect(view).not.toHaveProperty('payment_path');
    });

    it('con el comprobante rechazado muestra el motivo de la tienda', async () => {
      const { service, prisma, requests } = build();
      await service.hold(272, HOLD);
      requests[0].rejection_reason = 'La referencia no coincide';
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce({
        ...CONFIRMATION_ROW,
        id: 40,
        status: 'tentative',
        hold_expires_at: new Date('2026-11-01T15:20:00.000Z'),
        rooms: [{ adults: 2, children: 0, unit_type: { name: 'Doble' } }],
        online_payments: [
          { status: 'pending', amount: new Prisma.Decimal(225000), method: PAYMENT_PAGE_METHOD, payment_link: null },
        ],
      });
      // QUI-1063c (P3-6) — the page shows the deadline in the hotel's time zone.
      prisma.store_settings.findFirst.mockResolvedValue({
        settings: { hospitality: { booking_hold_minutes: 20 } },
        stores: { timezone: 'America/Mexico_City' },
      });
      const view = await service.findForCustomer(40, 272);
      expect(view).toMatchObject({
        payment_status: 'pending',
        rejection_reason: 'La referencia no coincide',
        timezone: 'America/Mexico_City',
      });
    });

    it('«Pagar» (POST) rota el token de su propia reserva y devuelve la página de pago', async () => {
      const { service, prisma, paymentRequests, requests } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce({
        id: 40,
        status: 'tentative',
        online_payments: [{ status: 'pending', method: PAYMENT_PAGE_METHOD }],
      });
      await expect(service.resumePayment(40, 272)).resolves.toEqual({ payment_path: '/pagar/tok-2' });
      expect(prisma.lodging_reservations.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { id: 40, customer_id: 272 } }),
      );
      expect(paymentRequests.rotateTokenInTx).toHaveBeenCalledWith(prisma, requests[0].id);
    });

    it('«Pagar» sobre otra reserva (de otro cliente) es 404 y no rota nada', async () => {
      const { service, prisma, paymentRequests } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(null);
      const error = await service.resumePayment(40, 999).catch((e) => e);
      expect(error.getResponse()).toMatchObject({ error_code: 'LODGING_BOOKING_FIND_001' });
      expect(paymentRequests.rotateTokenInTx).not.toHaveBeenCalled();
    });

    it('«Pagar» con el comprobante en revisión o la página vencida no rota y lo dice', async () => {
      const { service, prisma, paymentRequests, requests } = build();
      await service.hold(272, HOLD);
      const row = { id: 40, status: 'tentative', online_payments: [{ status: 'pending', method: PAYMENT_PAGE_METHOD }] };
      requests[0].status = 'awaiting_confirmation';
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(row);
      const inReview = await service.resumePayment(40, 272).catch((e) => e);
      expect(inReview.message).toBe(RESUME_UNAVAILABLE);

      requests[0].status = 'pending';
      requests[0].expires_at = new Date(NOW.getTime() - 1);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(row);
      const late = await service.resumePayment(40, 272).catch((e) => e);
      expect(late.message).toBe(RESUME_UNAVAILABLE);
      expect(paymentRequests.rotateTokenInTx).not.toHaveBeenCalled();
    });

    it('con el comprobante en revisión lo dice y no ofrece pagar de nuevo', async () => {
      const { service, prisma, paymentRequests, requests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'awaiting_confirmation';
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce({
        ...CONFIRMATION_ROW,
        id: 40,
        status: 'tentative',
        hold_expires_at: new Date('2026-11-01T15:20:00.000Z'),
        rooms: [{ adults: 2, children: 0, unit_type: { name: 'Doble' } }],
        online_payments: [
          { status: 'pending', amount: new Prisma.Decimal(225000), method: PAYMENT_PAGE_METHOD, payment_link: null },
        ],
      });
      const view = await service.findForCustomer(40, 272);
      expect(paymentRequests.rotateTokenInTx).not.toHaveBeenCalled();
      expect(view).toMatchObject({ payment_status: 'awaiting_confirmation', can_resume: false });
    });
  });

  describe('pago por la página de pago (payment_request.paid)', () => {
    it('Wompi: pago completado, asiento DR banco / CR 2805, reserva confirmada y email; repetir no duplica', async () => {
      const { service, prisma, reservations, email, events, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(CONFIRMATION_ROW);

      expect(await service.completeRequestPayment(paid('wompi'))).toBe(true);
      expect(payments[0]).toMatchObject({
        status: 'completed',
        method: 'wompi_link',
        transaction_id: 'payment_request:70',
        paid_at: NOW,
      });
      expect(events.emit).toHaveBeenCalledWith('lodging.reservation_payment.received', {
        store_id: 10,
        reservation_payment_id: 1,
        reservation_number: 'H-0040',
        amount: 225000,
        customer_id: 272,
      });
      expect(reservations.confirmHold).toHaveBeenCalledWith(
        40,
        expect.stringMatching(/^Pago en línea recibido .*225\.000 \(Wompi\)$/),
      );
      expect(email.sendEmail).toHaveBeenCalledWith(
        'huesped@example.com',
        'Reserva H-0040 confirmada · Hotel Roku',
        expect.any(String),
        expect.stringContaining('Reserva: H-0040'),
        undefined,
        {
          outbound_log: expect.objectContaining({
            origin: 'notification',
            origin_key: 'lodging_booking_confirmation',
          }),
        },
      );

      // A repeated event finds it completed.
      expect(await service.completeRequestPayment(paid('wompi'))).toBe(false);
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('transferencia confirmada por la tienda: confirma la reserva con su motivo y el mismo asiento', async () => {
      const { service, prisma, reservations, events, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(CONFIRMATION_ROW);

      expect(await service.completeRequestPayment(paid('transfer'))).toBe(true);
      expect(payments[0]).toMatchObject({ status: 'completed', method: 'bank_transfer' });
      expect(events.emit).toHaveBeenCalledWith(
        'lodging.reservation_payment.received',
        expect.objectContaining({ reservation_payment_id: 1, amount: 225000 }),
      );
      expect(reservations.confirmHold).toHaveBeenCalledWith(
        40,
        expect.stringMatching(/^Transferencia confirmada .*225\.000$/),
      );
    });

    it('si el pago llega con el hold ya vencido queda registrado y el historial pide devolverlo', async () => {
      const { service, prisma, reservations, email, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      await service.expireHolds(NOW);
      expect(payments[0].status).toBe('cancelled');

      reservations.confirmHold.mockResolvedValueOnce(false);
      expect(await service.completeRequestPayment(paid('wompi'))).toBe(true);
      expect(payments[0].status).toBe('completed');
      expect(prisma.lodging_reservation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          reservation_id: 40,
          from_status: 'cancelled',
          to_status: 'cancelled',
          reason: expect.stringContaining('con la reserva ya cancelada o vencida: devuélvelo al huésped'),
        }),
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('el listener solo toma solicitudes de holds de hotel, en el contexto de su tienda', async () => {
      const { service, runner, payments } = build();
      await service.hold(272, HOLD);
      await service.onPaymentRequestPaid(paid('wompi', { purpose: 'service_rental:40' }));
      expect(runner.runInStoreContext).not.toHaveBeenCalled();
      expect(payments[0].status).toBe('pending');

      await service.onPaymentRequestPaid(paid('wompi'));
      expect(runner.runInStoreContext).toHaveBeenCalledWith(10, expect.any(Function));
      expect(payments[0].status).toBe('completed');
    });

    it('el link Wompi de la página de pago no dispara el camino viejo (no hay fila con ese link)', async () => {
      const { service, events, payments } = build();
      await service.hold(272, HOLD);
      expect(await service.completePayment(901, 'wompi-tx-page')).toBe(false);
      expect(payments[0].status).toBe('pending');
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('pago de holds anteriores a QUI-1063 (link Wompi propio)', () => {
    it('Wompi confirma: pago completado, asiento, reserva confirmada y email; repetir no duplica', async () => {
      const { service, prisma, reservations, email, events, payments } = build();
      legacyHold(payments);
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(CONFIRMATION_ROW);

      expect(await service.completePayment(900, 'wompi-tx-1')).toBe(true);
      expect(payments[0]).toMatchObject({
        status: 'completed',
        method: 'wompi_link',
        transaction_id: 'wompi-tx-1',
        paid_at: NOW,
      });
      expect(events.emit).toHaveBeenCalledWith('lodging.reservation_payment.received', {
        store_id: 10,
        reservation_payment_id: 1,
        reservation_number: 'H-0040',
        amount: 225000,
        customer_id: 272,
      });
      expect(reservations.confirmHold).toHaveBeenCalledWith(
        40,
        expect.stringMatching(/^Pago en línea recibido .*225\.000 \(Wompi\)$/),
      );
      expect(email.sendEmail).toHaveBeenCalledTimes(1);

      expect(await service.completePayment(900, 'wompi-tx-1')).toBe(false);
      expect(events.emit).toHaveBeenCalledTimes(1);
    });

    it('si Wompi confirma después de vencer el hold, el pago se registra y el historial pide devolverlo', async () => {
      const { service, prisma, reservations, email, events, payments } = build();
      legacyHold(payments);
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      await service.expireHolds(NOW);
      expect(payments[0].status).toBe('cancelled');
      expect(prisma.payment_links.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [900] }, status: 'active' },
        data: { status: 'cancelled', updated_at: NOW },
      });

      reservations.confirmHold.mockResolvedValueOnce(false);
      expect(await service.completePayment(900, 'wompi-tx-late')).toBe(true);
      expect(payments[0]).toMatchObject({ status: 'completed', transaction_id: 'wompi-tx-late' });
      expect(events.emit).toHaveBeenCalledWith(
        'lodging.reservation_payment.received',
        expect.objectContaining({ reservation_payment_id: 1, amount: 225000 }),
      );
      expect(prisma.lodging_reservation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ reason: expect.stringContaining('devuélvelo al huésped') }),
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('pago de un hold confirmado a mano', () => {
    it('no pide devolver: registra el pago y envía la confirmación', async () => {
      const { service, prisma, reservations, email } = build();
      await service.hold(272, HOLD);
      reservations.confirmHold.mockResolvedValueOnce(false);
      prisma.lodging_reservations.findFirst
        .mockResolvedValueOnce({ status: 'confirmed' })
        .mockResolvedValueOnce(CONFIRMATION_ROW);

      expect(await service.completeRequestPayment(paid('transfer'))).toBe(true);

      const { reason } = (prisma.lodging_reservation_events.create.mock.calls[0] as any)[0].data;
      expect(reason).not.toContain('devuélvelo');
      expect(reason).toContain('Transferencia confirmada');
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });
  });

  describe('expiración', () => {
    it('el hold vencido sin pago se cancela, su pago queda cancelado y su página de pago vencida', async () => {
      const { service, prisma, reservations, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);

      expect(await service.expireHolds(NOW)).toBe(1);
      expect(prisma.lodging_reservations.findMany).toHaveBeenLastCalledWith({
        where: {
          status: 'tentative',
          // Grace for a payment made in the page's last minute.
          hold_expires_at: { lt: new Date(NOW.getTime() - HOLD_PAYMENT_GRACE_MS) },
          online_payments: { none: { status: 'completed' } },
        },
        select: { id: true },
      });
      // `expired`, not `cancelled`: a Wompi payment made before the deadline still settles.
      // QUI-1063c (P3-1): the same cutoff is checked again inside the release's transaction.
      expect(reservations.releaseHold).toHaveBeenCalledWith(40, WEB_HOLD_EXPIRED_REASON, {
        request_status: 'expired',
        expired_before: new Date(NOW.getTime() - HOLD_PAYMENT_GRACE_MS),
      });
      expect(payments[0].status).toBe('cancelled');
    });

    it('no libera un hold cuyo comprobante de transferencia está en revisión', async () => {
      const { service, prisma, reservations, requests } = build();
      await service.hold(272, HOLD);
      requests[0].status = 'awaiting_confirmation';

      await service.expireHolds(NOW);
      expect(prisma.payment_requests.findMany).toHaveBeenCalledWith({
        where: { store_id: 10, purpose: { startsWith: 'lodging_hold:' }, status: 'awaiting_confirmation' },
        select: { purpose: true },
      });
      expect(prisma.lodging_reservations.findMany).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ status: 'tentative', id: { notIn: [40] } }),
        select: { id: true },
      });
      expect(reservations.releaseHold).not.toHaveBeenCalled();
    });

    it('un hold que otro proceso ya resolvió (o con comprobante en revisión) no se toca', async () => {
      const { service, prisma, reservations, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      reservations.releaseHold.mockResolvedValueOnce(false);
      expect(await service.expireHolds(NOW)).toBe(0);
      expect(payments[0].status).toBe('pending');
    });
  });

  describe('QUI-1063c (decisión 10) — cancelar la solicitud de pago libera la habitación', () => {
    it('libera el hold de inmediato, en el contexto de su tienda, con su motivo y el pago cancelado', async () => {
      const { service, reservations, runner, payments } = build();
      await service.hold(272, HOLD);

      await service.onPaymentRequestCancelled({ store_id: 10, payment_request_id: 70, purpose: 'lodging_hold:40' });

      expect(runner.runInStoreContext).toHaveBeenCalledWith(10, expect.any(Function));
      expect(reservations.releaseHold).toHaveBeenCalledWith(40, WEB_HOLD_REQUEST_CANCELLED_REASON, {
        request_status: 'cancelled',
      });
      expect(payments[0].status).toBe('cancelled');
    });

    it('ignora solicitudes que no son de un hold de hotel', async () => {
      const { service, reservations, runner } = build();
      await service.onPaymentRequestCancelled({ store_id: 10, payment_request_id: 9, purpose: 'service_deposit' });
      expect(runner.runInStoreContext).not.toHaveBeenCalled();
      expect(reservations.releaseHold).not.toHaveBeenCalled();
    });

    it('no lanza al bus de eventos si la liberación falla', async () => {
      const { service, reservations } = build();
      reservations.releaseHold.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.onPaymentRequestCancelled({ store_id: 10, payment_request_id: 70, purpose: 'lodging_hold:40' }),
      ).resolves.toBeUndefined();
    });
  });

  describe('QUI-1063c (P2-1) — el huésped recibe un correo cuando rechazan su comprobante', () => {
    const rejected = (extra: Record<string, unknown> = {}) => ({
      store_id: 10,
      payment_request_id: 70,
      purpose: 'lodging_hold:40',
      rejection_reason: 'El monto no coincide',
      // 19:30 UTC = 14:30 in Bogotá.
      expires_at: new Date('2026-11-01T19:30:00.000Z'),
      ...extra,
    });
    const tentative = {
      id: 40,
      reservation_number: 'H-0040',
      customer: { email: 'ana@example.com', first_name: 'Ana' },
      store: { name: 'Hotel Sol' },
    };

    it('le escribe con el motivo, el día y la hora límite del hotel y el enlace para pagar', async () => {
      const { service, prisma, email, runner } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(tentative);
      prisma.store_settings.findFirst.mockResolvedValueOnce({
        settings: {},
        stores: { timezone: 'America/Bogota' },
      });

      await service.onPaymentRequestRejected(rejected());

      expect(runner.runInStoreContext).toHaveBeenCalledWith(10, expect.any(Function));
      expect(prisma.lodging_reservations.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 40, status: 'tentative' } }),
      );
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      const [to, subject, html, text] = (email.sendEmail as jest.Mock).mock.calls[0];
      expect(to).toBe('ana@example.com');
      expect(subject).toBe('Revisa el pago de tu reserva H-0040 · Hotel Sol');
      expect(text).toContain('Motivo: El monto no coincide');
      expect(text).toContain(
        'Envía un nuevo comprobante antes del domingo, 1 de noviembre, 02:30 p. m. (hora del hotel). Si no, la habitación se libera.',
      );
      expect(text).toContain('https://hotel.example.com/hotel/reserva/40');
      expect(html).toContain('href="https://hotel.example.com/hotel/reserva/40"');
    });

    it('sin dominio en línea le dice cómo llegar a su reserva, sin enlace roto', async () => {
      const { service, prisma, email } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(tentative);
      prisma.domain_settings.findFirst.mockResolvedValue(null);

      await service.onPaymentRequestRejected(rejected());

      const [, , html, text] = (email.sendEmail as jest.Mock).mock.calls[0];
      expect(text).toContain('Entra a tu cuenta en la tienda del hotel, abre la reserva y usa «Pagar» para enviarlo.');
      expect(html).not.toContain('href=');
    });

    it('sin nombre del huésped saluda con «Hola huésped», nunca «Hola Hola»', async () => {
      const { service, prisma, email } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce({
        ...tentative,
        customer: { email: 'ana@example.com', first_name: '  ' },
      });

      await service.onPaymentRequestRejected(rejected());

      const [, , html, text] = (email.sendEmail as jest.Mock).mock.calls[0];
      expect(text).toContain('Hola huésped,');
      expect(html).toContain('Hola <strong>huésped</strong>,');
      expect(text).not.toContain('Hola Hola');
    });

    it('no escribe si la reserva ya no espera el pago, ni por solicitudes que no son de un hold', async () => {
      const { service, prisma, email, runner } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(null);
      await service.onPaymentRequestRejected(rejected());
      await service.onPaymentRequestRejected(rejected({ purpose: 'service_deposit' }));
      expect(runner.runInStoreContext).toHaveBeenCalledTimes(1);
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('no lanza al bus de eventos si el correo falla', async () => {
      const { service, prisma, email } = build();
      prisma.lodging_reservations.findFirst.mockResolvedValueOnce(tentative);
      (email.sendEmail as jest.Mock).mockRejectedValueOnce(new Error('smtp down'));
      await expect(service.onPaymentRequestRejected(rejected())).resolves.toBeUndefined();
    });
  });

  describe('QUI-1063 r1 — pago Wompi tardío y reintento de la liquidación', () => {
    it('pago Wompi sobre hold reemplazado → pago registrado (con el id de Wompi) + evento de devolución', async () => {
      const { service, prisma, reservations, email, payments } = build();
      await service.hold(272, HOLD); // hold A (40)
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      reservations.create.mockResolvedValueOnce({ ...RESERVATION, id: 41, reservation_number: 'H-0041' });
      await service.hold(272, HOLD); // hold B replaces A
      expect(reservations.releaseHold).toHaveBeenCalledWith(40, 'Reserva web reemplazada por una nueva del mismo huésped', {
        request_status: 'expired',
      });
      expect(payments[0].status).toBe('cancelled');

      // A's page closed `expired`, so `allow_late` settles it and emits `payment_request.paid`.
      reservations.confirmHold.mockResolvedValueOnce(false);
      expect(
        await service.completeRequestPayment(paid('wompi', { payment_link_id: 901, transaction_id: 'wompi-tx-A' })),
      ).toBe(true);
      expect(payments[0]).toMatchObject({
        status: 'completed',
        method: 'wompi_link',
        transaction_id: 'wompi-tx-A',
        payment_link_id: 901,
      });
      expect(prisma.lodging_reservation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          reservation_id: 40,
          to_status: 'cancelled',
          reason: expect.stringContaining('devuélvelo al huésped'),
        }),
      });
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('pago Wompi sobre hold cancelado por recepción → pago registrado + evento de devolución', async () => {
      const { service, prisma, reservations, payments } = build();
      await service.hold(272, HOLD);
      // The desk cancelled it (LodgingReservationsService closes the page `expired`); the row stays pending.
      prisma.lodging_reservations.findFirst.mockResolvedValue({ status: 'cancelled' });
      reservations.confirmHold.mockResolvedValueOnce(false);
      expect(await service.completeRequestPayment(paid('wompi'))).toBe(true);
      expect(payments[0].status).toBe('completed');
      expect(prisma.lodging_reservation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          reservation_id: 40,
          from_status: 'cancelled',
          reason: expect.stringContaining('con la reserva ya cancelada o vencida: devuélvelo al huésped'),
        }),
      });
    });

    it('una solicitud pagada cuya liquidación falló no se libera: el job reintenta y confirma', async () => {
      const { service, prisma, reservations, events, payments, requests } = build();
      await service.hold(272, HOLD);
      // `payment_request.paid` was emitted once and its settlement failed: the payment is still pending.
      Object.assign(requests[0], {
        status: 'paid',
        paid_at: NOW,
        payment_link_id: 901,
        payment_link: { status: 'paid', transaction_id: 'wompi-tx-1' },
      });
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      prisma.lodging_reservations.findFirst.mockResolvedValue(CONFIRMATION_ROW);

      expect(await service.expireHolds(NOW)).toBe(0);
      expect(reservations.releaseHold).not.toHaveBeenCalled();
      expect(payments[0]).toMatchObject({ status: 'completed', method: 'wompi_link', transaction_id: 'wompi-tx-1' });
      expect(events.emit).toHaveBeenCalledWith(
        'lodging.reservation_payment.received',
        expect.objectContaining({ reservation_payment_id: payments[0].id }),
      );
      expect(reservations.confirmHold).toHaveBeenCalledWith(40, expect.stringContaining('(Wompi)'));

      // Next run: already settled, nothing repeats.
      events.emit.mockClear();
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      expect(await service.expireHolds(NOW)).toBe(0);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('una transferencia confirmada cuya liquidación falló se reintenta como transferencia', async () => {
      const { service, prisma, reservations, payments, requests } = build();
      await service.hold(272, HOLD);
      Object.assign(requests[0], { status: 'paid', paid_at: NOW, transfer_submitted_at: NOW, payment_link: null });
      prisma.lodging_reservations.findMany.mockResolvedValueOnce([{ id: 40 }]);
      prisma.lodging_reservations.findFirst.mockResolvedValue(CONFIRMATION_ROW);
      await service.expireHolds(NOW);
      expect(payments[0]).toMatchObject({ status: 'completed', method: 'bank_transfer' });
      expect(reservations.confirmHold).toHaveBeenCalledWith(40, expect.stringContaining('Transferencia confirmada'));
      expect(reservations.releaseHold).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1063 r2 — confirmación que falla después de registrar el pago', () => {
    const AFTER_GRACE = new Date(NOW.getTime() + SETTLE_RETRY_GRACE_MS + 1_000);

    it('pago reclamado y confirmHold falla → el job termina de confirmar la reserva sin segundo asiento', async () => {
      const { service, prisma, reservations, email, events, payments, reservationStatus } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservations.findFirst.mockResolvedValue(CONFIRMATION_ROW);
      reservations.confirmHold.mockRejectedValueOnce(new Error('connection reset'));

      // The event handler logs the failure: the payment is recorded, the hold is still tentative.
      await service.onPaymentRequestPaid(paid('wompi'));
      expect(payments[0].status).toBe('completed');
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(email.sendEmail).not.toHaveBeenCalled();

      // Inside the grace its own process may still be finishing: the job leaves it alone.
      expect(await service.expireHolds(new Date(NOW.getTime() + 10_000))).toBe(0);
      expect(reservations.confirmHold).toHaveBeenCalledTimes(1);

      // Next run: confirmed and emailed, never released, no second entry.
      expect(await service.expireHolds(AFTER_GRACE)).toBe(0);
      expect(reservations.confirmHold).toHaveBeenCalledTimes(2);
      expect(reservations.confirmHold).toHaveBeenLastCalledWith(40, expect.stringContaining('(Wompi)'));
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(reservations.releaseHold).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledTimes(1);

      // Once confirmed, later runs do nothing.
      reservationStatus[40] = 'confirmed';
      await service.expireHolds(AFTER_GRACE);
      expect(reservations.confirmHold).toHaveBeenCalledTimes(2);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledTimes(1);
    });

    it('el viajero consulta su reserva y esa misma consulta termina la confirmación (sin segundo asiento)', async () => {
      const { service, prisma, reservations, email, events, payments, requests } = build();
      await service.hold(272, HOLD);
      reservations.confirmHold.mockRejectedValueOnce(new Error('connection reset'));
      await service.onPaymentRequestPaid(paid('transfer'));
      expect(payments[0]).toMatchObject({ status: 'completed', method: 'bank_transfer' });
      requests[0].status = 'paid';

      const row = (status: string) => ({
        ...CONFIRMATION_ROW,
        id: 40,
        status,
        hold_expires_at: new Date('2026-11-01T15:20:00.000Z'),
        rooms: [{ adults: 2, children: 0, unit_type: { name: 'Doble' } }],
        online_payments: [
          { status: 'completed', amount: new Prisma.Decimal(225000), method: 'bank_transfer', payment_link: null },
        ],
      });
      jest.setSystemTime(AFTER_GRACE);
      prisma.lodging_reservations.findFirst
        .mockResolvedValueOnce(row('tentative'))
        .mockResolvedValueOnce(CONFIRMATION_ROW)
        .mockResolvedValueOnce(row('confirmed'));

      const view = await service.findForCustomer(40, 272);
      expect(view).toMatchObject({ status: 'confirmed', payment_status: 'completed', paid_amount: '225000.00' });
      expect(reservations.confirmHold).toHaveBeenLastCalledWith(40, expect.stringContaining('Transferencia confirmada'));
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledTimes(1);
    });

    it('si el hold se libera entre la lectura y el reclamo, relee la fila y registra el pago igual', async () => {
      const { service, prisma, reservations, events, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservation_payments.updateMany.mockImplementationOnce(async () => {
        payments[0].status = 'cancelled'; // `releaseWebHold` won the race
        return { count: 0 };
      });
      reservations.confirmHold.mockResolvedValueOnce(false);

      expect(await service.completeRequestPayment(paid('wompi'))).toBe(true);
      expect(payments[0]).toMatchObject({ status: 'completed', method: 'wompi_link' });
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(prisma.lodging_reservation_events.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ reservation_id: 40, reason: expect.stringContaining('devuélvelo al huésped') }),
      });
    });

    it('si otro proceso ya reclamó la fila, no la registra de nuevo y lo deja terminar', async () => {
      const { service, prisma, reservations, email, events, payments } = build();
      await service.hold(272, HOLD);
      prisma.lodging_reservation_payments.updateMany.mockImplementationOnce(async () => {
        Object.assign(payments[0], { status: 'completed', paid_at: NOW });
        return { count: 0 };
      });

      expect(await service.completeRequestPayment(paid('wompi'))).toBe(true);
      expect(events.emit).not.toHaveBeenCalled();
      expect(reservations.confirmHold).not.toHaveBeenCalled();
      expect(email.sendEmail).not.toHaveBeenCalled();
    });
  });
});

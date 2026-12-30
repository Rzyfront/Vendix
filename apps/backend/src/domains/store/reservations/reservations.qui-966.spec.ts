import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ReservationsService } from './reservations.service';
import { CreateBookingDto, RescheduleBookingDto } from './dto';
import { CheckoutBookingDto } from '../../ecommerce/checkout/dto/checkout.dto';
import { isOrderNumberUniqueViolation } from '../orders/orders.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../notifications/notifications.service', () => ({
  NotificationsService: class {},
}));
jest.mock('@common/utils/store-timezone.util', () => ({
  ...jest.requireActual('@common/utils/store-timezone.util'),
  resolveStoreTimezone: jest.fn().mockResolvedValue('America/Bogota'),
}));

/**
 * QUI-966 — reservations: tenant, dates and concurrency guards that were
 * still open on develop.
 */
describe('Reservas: tienda, fechas y concurrencia (QUI-966)', () => {
  const ymd = (offsetDays: number) => {
    const d = new Date(Date.now() + offsetDays * 86_400_000);
    return d.toISOString().slice(0, 10);
  };

  function build(prisma: any = {}) {
    const deposits: any = { deferNoShowIfDeposit: jest.fn().mockResolvedValue(false) };
    const service = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      deposits,
    );
    return { service: service as any, prisma, deposits };
  }

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3, user_id: 1, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('fechas reales', () => {
    const dateErrors = async (cls: any, date: string) => {
      const errors = await validate(
        plainToInstance(cls, { product_id: 1, date, start_time: '10:00', end_time: '11:00' }),
      );
      return errors.filter((e) => e.property === 'date');
    };

    it('rechaza una fecha que no existe (2026-02-30) al crear y al reprogramar', async () => {
      for (const cls of [CreateBookingDto, RescheduleBookingDto]) {
        const errors = await dateErrors(cls, '2026-02-30');
        expect(errors).toHaveLength(1);
        expect(Object.values(errors[0].constraints ?? {})).toContain('La fecha debe ser real (AAAA-MM-DD)');
      }
    });

    it('rechaza una fecha que no existe en la reserva del checkout del ecommerce', async () => {
      const errors = await validate(
        plainToInstance(CheckoutBookingDto, { product_id: 1, date: '2026-02-30', start_time: '10:00', end_time: '11:00' }),
      );
      const dateErrors = errors.filter((e) => e.property === 'date');
      expect(dateErrors).toHaveLength(1);
      expect(Object.values(dateErrors[0].constraints ?? {})).toContain('La fecha debe ser real (AAAA-MM-DD)');
      const ok = await validate(
        plainToInstance(CheckoutBookingDto, { product_id: 1, date: '2028-02-29', start_time: '10:00', end_time: '11:00' }),
      );
      expect(ok.filter((e) => e.property === 'date')).toHaveLength(0);
    });

    it('acepta una fecha real, también en formato ISO completo', async () => {
      expect(await dateErrors(CreateBookingDto, '2028-02-29')).toHaveLength(0);
      expect(await dateErrors(CreateBookingDto, '2099-09-01T00:00:00.000Z')).toHaveLength(0);
    });
  });

  describe('clientes y mesas de otra tienda', () => {
    it('rechaza (404) un cliente que no pertenece a la tienda en una reserva del panel', async () => {
      const { service, prisma } = build({
        store_users: { findFirst: jest.fn().mockResolvedValue(null) },
        tables: { findFirst: jest.fn() },
      });
      await expect(
        service.assertBookingRefsInStore({ customer_id: 99, channel: 'pos' }, 3),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith({
        where: { store_id: 3, user_id: 99 },
        select: { id: true },
      });
    });

    it('rechaza (404) una mesa de otra tienda', async () => {
      const { service, prisma } = build({
        store_users: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
        tables: { findFirst: jest.fn().mockResolvedValue(null) },
      });
      await expect(
        service.assertBookingRefsInStore({ customer_id: 5, table_id: 40, channel: 'pos' }, 3),
      ).rejects.toThrow('La mesa indicada no pertenece a esta tienda.');
      expect(prisma.tables.findFirst).toHaveBeenCalledWith({
        where: { id: 40, store_id: 3 },
        select: { id: true },
      });
    });

    it('acepta cliente y mesa de la tienda', async () => {
      const { service } = build({
        store_users: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
        tables: { findFirst: jest.fn().mockResolvedValue({ id: 40 }) },
      });
      await expect(
        service.assertBookingRefsInStore({ customer_id: 5, table_id: 40, channel: 'pos' }, 3),
      ).resolves.toBeUndefined();
    });

    it('no revisa el cliente del storefront ni del checkout (sale de la sesión o del invitado)', async () => {
      const { service, prisma } = build({
        store_users: { findFirst: jest.fn() },
        tables: { findFirst: jest.fn() },
      });
      await service.assertBookingRefsInStore({ customer_id: 5 }, 3, { storefrontDirect: true });
      await service.assertBookingRefsInStore({ customer_id: 5 }, 3, { checkoutPlanLine: true });
      expect(prisma.store_users.findFirst).not.toHaveBeenCalled();
    });

    it('rechaza (404) el cliente ajeno aunque el staff mande channel "ecommerce"', async () => {
      const { service, prisma } = build({
        store_users: { findFirst: jest.fn().mockResolvedValue(null) },
        tables: { findFirst: jest.fn() },
      });
      await expect(
        service.assertBookingRefsInStore({ customer_id: 99, channel: 'ecommerce' }, 3),
      ).rejects.toThrow(NotFoundException);
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith({
        where: { store_id: 3, user_id: 99 },
        select: { id: true },
      });
    });
  });

  describe('reservas simultáneas', () => {
    const clash = () =>
      new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`store_id`,`booking_number`)',
        { code: 'P2002', clientVersion: 'test', meta: { target: ['store_id', 'booking_number'] } },
      );
    const serialization = () =>
      new Prisma.PrismaClientKnownRequestError('could not serialize access', {
        code: 'P2034',
        clientVersion: 'test',
      });

    it('reintenta la escritura cuando otra reserva tomó el número o el horario al mismo tiempo', async () => {
      const { service } = build();
      const run = jest
        .fn()
        .mockRejectedValueOnce(clash())
        .mockRejectedValueOnce(serialization())
        .mockResolvedValueOnce('ok');
      await expect(service.withBookingWriteRetry(run)).resolves.toBe('ok');
      expect(run.mock.calls.map((c: any[]) => c[0])).toEqual([1, 2, 3]);
    });

    it('no reintenta otros errores (un horario lleno sigue respondiendo su 409)', async () => {
      const { service } = build();
      const run = jest.fn().mockRejectedValue(new Error('El horario ya no está disponible'));
      await expect(service.withBookingWriteRetry(run)).rejects.toThrow('El horario ya no está disponible');
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('se rinde tras el último intento y deja el error para traducirlo a 409', async () => {
      const { service } = build();
      const run = jest.fn().mockRejectedValue(serialization());
      const caught = await service.withBookingWriteRetry(run).catch((e: unknown) => e);
      expect(run).toHaveBeenCalledTimes(5);
      expect(service.isBookingWriteRace(caught)).toBe(true);
    });

    it('reconoce el número repetido con el adaptador de pg (constraint en driverAdapterError)', () => {
      const { service } = build();
      expect(
        service.isBookingNumberClash({
          code: 'P2002',
          meta: { driverAdapterError: { cause: { constraint: { fields: ['store_id', 'booking_number'] } } } },
        }),
      ).toBe(true);
      expect(service.isBookingNumberClash({ code: 'P2002', meta: { target: ['order_number'] } })).toBe(false);
    });

    it('reconoce el número de orden repetido (la orden autocreada) también con el adaptador de pg', () => {
      expect(
        isOrderNumberUniqueViolation({
          code: 'P2002',
          meta: { driverAdapterError: { cause: { constraint: { fields: ['store_id', 'order_number'] } } } },
        }),
      ).toBe(true);
      expect(isOrderNumberUniqueViolation({ code: 'P2002', meta: { target: ['store_id', 'order_number'] } })).toBe(true);
      expect(isOrderNumberUniqueViolation({ code: 'P2002', meta: { target: ['booking_number'] } })).toBe(false);
      expect(isOrderNumberUniqueViolation({ code: 'P2025', meta: { target: ['order_number'] } })).toBe(false);
    });
  });

  describe('no-show', () => {
    it('no deja marcar no-show una cita que todavía no empieza', async () => {
      const { service, deposits } = build();
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 4, store_id: 3, status: 'confirmed', date: new Date(`${ymd(7)}T00:00:00.000Z`),
        end_date: null, start_time: '10:00', end_time: '11:00',
      });
      const transition = jest.spyOn(service, 'transition');
      await expect(service.noShow(4)).rejects.toThrow(BadRequestException);
      expect(deposits.deferNoShowIfDeposit).not.toHaveBeenCalled();
      expect(transition).not.toHaveBeenCalled();
    });

    it('deja marcar no-show una cita que ya empezó', async () => {
      const { service } = build();
      const past = {
        id: 4, store_id: 3, status: 'confirmed', date: new Date(`${ymd(-2)}T00:00:00.000Z`),
        end_date: null, start_time: '10:00', end_time: '11:00', customer: null, product: null,
      };
      jest.spyOn(service, 'findOne').mockResolvedValue(past);
      const transition = jest.spyOn(service, 'transition').mockResolvedValue({ ...past, status: 'no_show' });
      await expect(service.noShow(4)).resolves.toMatchObject({ status: 'no_show' });
      expect(transition).toHaveBeenCalledWith(4, 'no_show');
    });
  });

  describe('reprogramar', () => {
    it('rechaza reprogramar a un día anterior a hoy de la tienda', async () => {
      const { service } = build();
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 7, store_id: 3, status: 'confirmed', product_id: 1, departure_id: null, pax_adults: null,
      });
      const direct = jest.spyOn(service, 'rescheduleDirectPath');
      await expect(
        service.reschedule(7, { date: ymd(-3), start_time: '10:00', end_time: '11:00' }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_PAST_DATE_001' });
      expect(direct).not.toHaveBeenCalled();
    });

    it('rechaza mover a un día anterior a hoy al decidir el anticipo de un no-show', async () => {
      const { service, deposits } = build();
      deposits.summary = jest.fn().mockResolvedValue({ balance: 50_000 });
      jest.spyOn(service, 'findOne').mockResolvedValue({
        id: 7, store_id: 3, status: 'confirmed', deposit_decision_due_at: null,
      });
      const direct = jest.spyOn(service, 'rescheduleDirectPath');
      await expect(
        service.decideDeposit(7, { action: 'reschedule', new_date: ymd(-3), new_start_time: '10:00', new_end_time: '11:00' }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_PAST_DATE_001' });
      expect(direct).not.toHaveBeenCalled();
    });

    it('rechaza aprobar la reprogramación de una reserva cancelada y saca la solicitud de la cola', async () => {
      const { service, prisma } = build({
        booking_reschedule_requests: {
          findUnique: jest.fn().mockResolvedValue({ id: 9, booking_id: 7, status: 'pending' }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 7, store_id: 3, status: 'cancelled' });
      await expect(
        service.approveRescheduleRequest(9, { decidedByUserId: 1 }),
      ).rejects.toThrow('No se puede aprobar la reprogramación de una reserva en estado «Cancelada»');
      expect(prisma.booking_reschedule_requests.updateMany).toHaveBeenCalledWith({
        where: { id: 9, status: 'pending' },
        data: expect.objectContaining({
          status: 'cancelled',
          decided_by_user_id: 1,
          decision_reason: 'La reserva está en estado «Cancelada»',
        }),
      });
    });

    it('P3-2: si otra persona ya decidió la solicitud, aprobarla no pisa esa decisión y no mueve la reserva', async () => {
      const ahead = ymd(5);
      const tx: any = {
        bookings: { update: jest.fn().mockResolvedValue({ id: 7, store_id: 3 }) },
        booking_reschedule_requests: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
        booking_reminder_logs: { deleteMany: jest.fn() },
      };
      const { service, prisma } = build({
        booking_reschedule_requests: {
          findUnique: jest.fn().mockResolvedValue({
            id: 9, booking_id: 7, status: 'pending',
            requested_date: new Date(`${ahead}T00:00:00.000Z`), requested_start_time: '10:00', requested_end_time: '11:00',
          }),
        },
        products: { findFirst: jest.fn().mockResolvedValue({ requires_station: false }) },
        $transaction: jest.fn(async (cb: any) => cb(tx)),
      });
      service.availabilityService = { isSlotAvailable: jest.fn().mockResolvedValue(true) };
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 7, store_id: 3, status: 'confirmed', product_id: 1 });
      jest.spyOn(service, 'rescheduleEnd').mockResolvedValue({ endDate: null, endTime: '11:00' });
      const emit = service.eventEmitter.emit;
      await expect(service.approveRescheduleRequest(9, { decidedByUserId: 1 })).rejects.toThrow(
        'Otra persona ya decidió esta solicitud de reprogramación. Actualiza la lista.',
      );
      expect(tx.booking_reschedule_requests.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 9, status: 'pending' }, data: expect.objectContaining({ status: 'approved' }) }),
      );
      expect(emit).not.toHaveBeenCalled();
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('rechaza aprobar una solicitud cuyo día ya pasó en la tienda y la deja pendiente', async () => {
      const { service, prisma } = build({
        booking_reschedule_requests: {
          findUnique: jest.fn().mockResolvedValue({
            id: 9, booking_id: 7, status: 'pending',
            requested_date: new Date(`${ymd(-3)}T00:00:00.000Z`), requested_start_time: '10:00', requested_end_time: '11:00',
          }),
          updateMany: jest.fn(),
        },
      });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 7, store_id: 3, status: 'confirmed', product_id: 1 });
      const end = jest.spyOn(service, 'rescheduleEnd');
      await expect(
        service.approveRescheduleRequest(9, { decidedByUserId: 1 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_BOOKING_PAST_DATE_001' });
      expect(end).not.toHaveBeenCalled();
      expect(prisma.booking_reschedule_requests.updateMany).not.toHaveBeenCalled();
    });
  });
});

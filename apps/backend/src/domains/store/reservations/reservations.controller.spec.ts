import { BadRequestException } from '@nestjs/common';
import { ReservationsController } from './reservations.controller';
import { BookingConfirmationService } from './booking-confirmation.service';
import { AppointmentQueueService } from './appointment-queue/appointment-queue.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { BookingArrivalIndustryGuard } from './booking-arrival-industry.guard';

describe('ReservationsController — appointment redesign endpoints (smoke)', () => {
  function buildController() {
    const reservationsService = {
      sendConfirmationRequest: jest.fn().mockResolvedValue({}),
      getQueue: jest.fn(),
      computeQueueForStore: jest.fn(),
      markArriving: jest.fn().mockResolvedValue({ id: 1, status: 'arriving' }),
      markAttending: jest.fn().mockResolvedValue({ id: 1, status: 'attending' }),
      findOne: jest.fn().mockResolvedValue({ id: 1 }),
      findOneDetail: jest.fn().mockResolvedValue({ id: 1, deposit: null }),
      decideDeposit: jest.fn().mockResolvedValue({ id: 1 }),
      assignTable: jest.fn(),
      seatBooking: jest.fn(),
      reschedule: jest.fn(),
      findAll: jest.fn(),
      getStats: jest.fn(),
      getToday: jest.fn(),
      getCalendar: jest.fn(),
      create: jest.fn(),
      confirm: jest.fn(),
      start: jest.fn(),
      assignProvider: jest.fn().mockResolvedValue({ id: 1, provider_id: 7 }),
      cancel: jest.fn(),
      complete: jest.fn(),
      noShow: jest.fn(),
      checkIn: jest.fn().mockResolvedValue({ id: 1 }),
      update: jest.fn(),
    } as any;

    // Segunda dependencia (ReservationsExportService, QUI-975): este smoke
    // suite no ejercita el endpoint de exportar, así que un stub basta.
    const reservationsExportService = {
      getExportRows: jest.fn(),
    } as any;

    const availabilityService = {
      getAvailableSlots: jest.fn(),
      getProviderDatesWithBookings: jest.fn().mockResolvedValue([]),
    } as any;

    const bookingConfirmationService = {
      sendConfirmationRequest: jest.fn().mockResolvedValue({ expires_at: 'x' }),
      processToken: jest.fn(),
    } as any;

    const appointmentQueueService = {
      computeQueueForStore: jest.fn().mockResolvedValue([]),
      dayBoard: jest.fn().mockResolvedValue({ in_service: [], waiting: [], upcoming: [] }),
      refreshAndBroadcastQueue: jest.fn(),
    } as any;

    const responseService = {
      success: jest.fn((data: any, _msg: string) => ({ success: true, data })),
      created: jest.fn((data: any, _msg: string) => ({ success: true, data })),
    } as any;

    // Sexta dependencia (StorePrismaService): ningún test de este smoke suite
    // ejercita los métodos que la usan (`booking_reschedule_requests.*`), así
    // que un stub vacío basta para satisfacer el constructor real.
    const prisma = {} as any;

    const reservationDeposits = {
      rotateLink: jest.fn().mockResolvedValue({ payment_path: '/pagar/abc', payment_request_id: 9 }),
    } as any;

    const rentalPrepay = {
      openLink: jest.fn().mockResolvedValue({ payment_path: '/pagar/pre', payment_request_id: 12, amount: 75000, expires_at: null }),
      registerInPerson: jest.fn().mockResolvedValue({ paid_amount: 75000, fully_paid: false }),
    } as any;

    const controller = new ReservationsController(
      reservationsService,
      reservationsExportService,
      availabilityService,
      bookingConfirmationService,
      appointmentQueueService,
      responseService,
      prisma,
      reservationDeposits,
      rentalPrepay,
    );

    return { controller, availabilityService, rentalPrepay, reservationDeposits, reservationsService, bookingConfirmationService, appointmentQueueService, responseService };
  }

  it('markArriving delegates to the service and wraps the response', async () => {
    const { controller, reservationsService, responseService } = buildController();
    const dto = { source: 'staff' as const };
    // Empty body — controller does not need it.
    void dto;
    await controller.markArriving(1);
    expect(reservationsService.markArriving).toHaveBeenCalledWith(1);
    expect(responseService.success).toHaveBeenCalledWith(
      { id: 1, status: 'arriving' },
      expect.stringContaining('arriving'),
    );
  });

  it('markAttending delegates to the service', async () => {
    const { controller, reservationsService } = buildController();
    await controller.markAttending(1);
    expect(reservationsService.markAttending).toHaveBeenCalledWith(1);
  });

  it('sendConfirmation delegates to BookingConfirmationService.sendConfirmationRequest', async () => {
    const { controller, bookingConfirmationService } = buildController();
    await controller.sendConfirmation(99, { source: 'staff' } as any);
    expect(bookingConfirmationService.sendConfirmationRequest).toHaveBeenCalledWith(
      99,
      'staff',
    );
  });

  it('checkIn returns success', async () => {
    const { controller, reservationsService, responseService } = buildController();
    await controller.checkIn(1);
    expect(reservationsService.checkIn).toHaveBeenCalledWith(1, 'staff');
    expect(responseService.success).toHaveBeenCalled();
  });

  it('getQueue delegates to AppointmentQueueService.computeQueueForStore', async () => {
    const { controller, appointmentQueueService } = buildController();
    // F-159: al añadirse `prisma = {}` como sexta dependencia del constructor,
    // el test dejó de morir ahí y llegó de verdad al guardia de contexto de
    // `getQueue` (reservations.controller.ts:512-517), que exige un
    // `store_id` real. Sin estubar `getStoreId()` el handler bajo prueba
    // nunca se ejercita — revienta antes en el guardia.
    const storeIdSpy = jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(1);
    try {
      await controller.getQueue('2026-07-18');
      expect(appointmentQueueService.computeQueueForStore).toHaveBeenCalledWith(
        1,
        '2026-07-18',
      );
    } finally {
      storeIdSpy.mockRestore();
    }
  });

  it('getQueueBoard delegates to AppointmentQueueService.dayBoard', async () => {
    const { controller, appointmentQueueService } = buildController();
    const storeIdSpy = jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(1);
    try {
      await controller.getQueueBoard('2026-07-18');
      expect(appointmentQueueService.dayBoard).toHaveBeenCalledWith(1, '2026-07-18');
    } finally {
      storeIdSpy.mockRestore();
    }
  });

  it('rechaza un ?day que no sea una fecha real YYYY-MM-DD', async () => {
    const { controller, appointmentQueueService } = buildController();
    const storeIdSpy = jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(1);
    try {
      await expect(controller.getQueueBoard('foo')).rejects.toBeInstanceOf(BadRequestException);
      // `Date.parse('2026-02-31')` no es NaN, pero ese día no existe.
      await expect(controller.getQueueBoard('2026-02-31')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    } finally {
      storeIdSpy.mockRestore();
    }
    expect(appointmentQueueService.dayBoard).not.toHaveBeenCalled();
  });

  it('GET :id returns the booking detail with its deposit block', async () => {
    const { controller, reservationsService, responseService } = buildController();
    await controller.findOne(1);
    expect(reservationsService.findOneDetail).toHaveBeenCalledWith(1);
    expect(responseService.success).toHaveBeenCalledWith(
      { id: 1, deposit: null },
      expect.any(String),
    );
  });

  it('cancel without a body keeps the old call and with a body forwards leftover_action', async () => {
    const { controller, reservationsService } = buildController();
    await controller.cancel(4);
    expect(reservationsService.cancel).toHaveBeenCalledWith(4, {});
    await controller.cancel(4, { leftover_action: 'refund' });
    expect(reservationsService.cancel).toHaveBeenLastCalledWith(4, { leftover_action: 'refund' });
  });

  it('deposit-link returns the new payment_path of the pending request', async () => {
    const { controller, reservationDeposits, responseService } = buildController();
    await controller.depositLink(7);
    expect(reservationDeposits.rotateLink).toHaveBeenCalledWith(7);
    expect(responseService.success).toHaveBeenCalledWith(
      { payment_path: '/pagar/abc', payment_request_id: 9 },
      expect.any(String),
    );
  });

  it('deposit-decision delegates the decision to the service', async () => {
    const { controller, reservationsService } = buildController();
    const dto = { action: 'retain' as const, request_id: 'r1' };
    await controller.depositDecision(7, dto);
    expect(reservationsService.decideDeposit).toHaveBeenCalledWith(7, dto);
  });

  it('QUI-1090 S6: PATCH :id/provider delega en assignProvider y requiere store:reservations:update', async () => {
    const { controller, reservationsService } = buildController();
    const res: any = await controller.assignProvider(1, { provider_id: 7 });
    expect(reservationsService.assignProvider).toHaveBeenCalledWith(1, 7);
    expect(res.data).toEqual({ id: 1, provider_id: 7 });
    await controller.assignProvider(1, { provider_id: null });
    expect(reservationsService.assignProvider).toHaveBeenLastCalledWith(1, null);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, ReservationsController.prototype.assignProvider)).toEqual([
      'store:reservations:update',
    ]);
  });

  it('deposit-link and deposit-decision require store:reservations:update', () => {
    for (const handler of [
      ReservationsController.prototype.depositLink,
      ReservationsController.prototype.depositDecision,
    ]) {
      expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:reservations:update']);
    }
  });

  it('prepay-link abre el cobro para reservar y devuelve la ruta de pago', async () => {
    const { controller, rentalPrepay, responseService } = buildController();
    await controller.prepayLink(7);
    expect(rentalPrepay.openLink).toHaveBeenCalledWith(7);
    expect(responseService.success).toHaveBeenCalledWith(
      { payment_path: '/pagar/pre', payment_request_id: 12, amount: 75000, expires_at: null },
      expect.any(String),
    );
  });

  it('prepay-link requiere store:reservations:update', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, ReservationsController.prototype.prepayLink)).toEqual([
      'store:reservations:update',
    ]);
  });

  it('prepay-payment registra el cobro en persona con el cuerpo recibido y requiere store:reservations:update', async () => {
    const { controller, rentalPrepay, responseService } = buildController();
    const dto = { store_payment_method_id: 4, bank_account_id: 2, amount: 75000 };
    await controller.prepayPayment(7, dto as any);
    expect(rentalPrepay.registerInPerson).toHaveBeenCalledWith(7, dto);
    expect(responseService.success).toHaveBeenCalledWith({ paid_amount: 75000, fully_paid: false }, 'Pago registrado');
    expect(Reflect.getMetadata(PERMISSIONS_KEY, ReservationsController.prototype.prepayPayment)).toEqual([
      'store:reservations:update',
    ]);
  });

  it('QUI-1100: provider-dates reenvía exclude_booking_id como número; sin él (o inválido) llama igual que antes', async () => {
    const { controller, availabilityService } = buildController();

    await controller.getProviderDates(5, '2026-08-17', '2026-09-16', '10', '77');
    await controller.getProviderDates(5, '2026-08-17', '2026-09-16', '10');
    await controller.getProviderDates(5, '2026-08-17', '2026-09-16', '10', 'abc');

    const calls = availabilityService.getProviderDatesWithBookings.mock.calls;
    expect(calls[0]).toEqual([5, '2026-08-17', '2026-09-16', 10, 77]);
    expect(calls[1]).toEqual([5, '2026-08-17', '2026-09-16', 10, undefined]);
    expect(calls[2]).toEqual([5, '2026-08-17', '2026-09-16', 10, undefined]);
  });
});

/**
 * NestJS registra las rutas en el orden en que se declaran los métodos. Una
 * ruta con parámetro (`:id`) declarada antes que una estática del mismo verbo
 * y la misma cantidad de segmentos se la traga: `GET queue` llegaba a
 * `GET :id`, ParseIntPipe respondía 400 y la Cola de atención nunca cargaba.
 */
describe('ReservationsController — orden de rutas', () => {
  type Route = { name: string; method: RequestMethod; segments: string[] };

  function declaredRoutes(): Route[] {
    const proto = ReservationsController.prototype as unknown as Record<string, unknown>;
    return Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor' && typeof proto[name] === 'function')
      .map((name) => {
        const handler = proto[name] as object;
        const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
        if (path === undefined) return null;
        return {
          name,
          method: Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod,
          segments: path.split('/').filter(Boolean),
        };
      })
      .filter((route): route is Route => route !== null);
  }

  /** `earlier` atrapa a `later`: mismo verbo y largo, y cada segmento coincide o es parámetro. */
  function shadows(earlier: Route, later: Route): boolean {
    if (earlier.method !== later.method) return false;
    if (earlier.segments.length !== later.segments.length) return false;
    return earlier.segments.every(
      (segment, i) => segment === later.segments[i] || segment.startsWith(':'),
    );
  }

  it('ninguna ruta estática queda detrás de una con parámetro', () => {
    const routes = declaredRoutes();
    const shadowed: string[] = [];
    routes.forEach((later, i) => {
      for (const earlier of routes.slice(0, i)) {
        if (shadows(earlier, later)) shadowed.push(`${later.name} (detrás de ${earlier.name})`);
      }
    });
    expect(shadowed).toEqual([]);
  });

  it('GET queue se declara antes que GET :id', () => {
    const names = declaredRoutes()
      .filter((r) => r.method === RequestMethod.GET)
      .map((r) => r.segments.join('/'));
    expect(names.indexOf('queue')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('queue')).toBeLessThan(names.indexOf(':id'));
  });
});

/**
 * Hotfix agenda por industria: registrar la llegada de una reserva (check-in
 * de hotelería o llegada a la cola de servicios) exige `service` u
 * `hospitality` (`BookingArrivalIndustryGuard`, 403
 * BOOKING_ARRIVAL_INDUSTRY_001). El resto del ciclo de la reserva no lleva
 * ese guard.
 */
describe('ReservationsController — acciones de la agenda por industria', () => {
  const guardsOf = (handler: unknown): unknown[] =>
    Reflect.getMetadata(GUARDS_METADATA, handler as object) ?? [];

  it('check-in y mark-arriving exigen servicios u hotelería', () => {
    expect(guardsOf(ReservationsController.prototype.checkIn)).toContain(BookingArrivalIndustryGuard);
    expect(guardsOf(ReservationsController.prototype.markArriving)).toContain(BookingArrivalIndustryGuard);
  });

  it('confirmar, iniciar, completar, no asistió, reagendar, cancelar y llamar no dependen de la industria', () => {
    const proto = ReservationsController.prototype as unknown as Record<string, unknown>;
    for (const name of ['confirm', 'start', 'complete', 'noShow', 'reschedule', 'cancel', 'markAttending']) {
      expect(typeof proto[name]).toBe('function');
      expect(guardsOf(proto[name])).not.toContain(BookingArrivalIndustryGuard);
    }
  });
});

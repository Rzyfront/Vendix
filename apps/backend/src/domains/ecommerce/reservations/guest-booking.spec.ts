import { ConflictException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { EcommerceReservationsController } from './ecommerce-reservations.controller';
import {
  GUEST_BOOKING_BUSY_MESSAGE,
  GUEST_BOOKING_LOCK_ATTEMPTS,
  GUEST_BOOKING_LOCK_KEY,
  GUEST_BOOKING_MAX_IN_FLIGHT,
  GuestBookingService,
} from './guest-booking.service';

const guestDto = (extra: Record<string, unknown> = {}) =>
  ({
    product_id: 9,
    date: '2026-11-10',
    start_time: '10:00',
    end_time: '11:00',
    guest: { name: 'Ana Maria Pérez', email: 'Ana@Mail.com', phone: '300 111 2233' },
    ...extra,
  }) as any;

describe('Reserva en línea sin sesión (allow_guest_booking)', () => {
  let globalPrisma: any;
  let customers: { resolveGuestCustomerForCheckout: jest.Mock; announceContactChange: jest.Mock };
  let reservations: { create: jest.Mock; hold: jest.Mock };
  let controller: EcommerceReservationsController;
  let settings: Record<string, unknown>;
  let heldLocks: Set<string>;
  let lockTransactions: Array<{ $queryRaw: jest.Mock }>;
  /** Lock transactions (pool connections) open right now, and the peak. */
  let openTransactions: { now: number; peak: number };
  let guestBooking: GuestBookingService;

  const rawBooking = {
    id: 70,
    booking_number: 'BK-70',
    status: 'confirmed',
    date: '2026-11-10',
    start_time: '10:00',
    end_time: '11:00',
    customer_id: 41,
    customer: { id: 41, first_name: 'Dueña', email: 'ana@mail.com', phone: '3001' },
    notes: 'interno',
  };

  beforeEach(() => {
    settings = { ecommerce: { checkout: { allow_guest_booking: true } } };
    globalPrisma = {
      store_settings: {
        findFirst: jest.fn().mockImplementation(async () => ({ settings })),
      },
      users: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
      bookings: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      // Like Postgres: `pg_try_advisory_xact_lock` answers at once (true/false) and
      // the lock is released when the transaction that took it ends.
      $transaction: jest.fn(async (run: (tx: any) => Promise<unknown>) => {
        let release = () => {};
        const tx = {
          $queryRaw: jest.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
            if (!sql.join('?').includes('pg_try_advisory_xact_lock')) return [];
            const key = values.join(':');
            if (heldLocks.has(key)) return [{ locked: false }];
            heldLocks.add(key);
            release = () => heldLocks.delete(key);
            return [{ locked: true }];
          }),
        };
        lockTransactions.push(tx);
        openTransactions.now += 1;
        openTransactions.peak = Math.max(openTransactions.peak, openTransactions.now);
        try {
          return await run(tx);
        } finally {
          openTransactions.now -= 1;
          release();
        }
      }),
    };
    heldLocks = new Set();
    lockTransactions = [];
    openTransactions = { now: 0, peak: 0 };
    customers = {
      resolveGuestCustomerForCheckout: jest
        .fn()
        .mockResolvedValue({ customer_id: 88, was_created: true, was_updated: false }),
      announceContactChange: jest.fn(),
    };
    // Like the real service: a new guest's customer is created (createCustomer)
    // only once the slot passed, and the booking is written for that customer.
    const withCustomer = async (dto: any, options?: { createCustomer?: () => Promise<number> }) => {
      if (dto.customer_id == null && options?.createCustomer) {
        dto.customer_id = await options.createCustomer();
      }
    };
    reservations = {
      create: jest.fn(async (dto: any, options?: any) => {
        await withCustomer(dto, options);
        return rawBooking;
      }),
      hold: jest.fn(async (dto: any, options?: any) => {
        await withCustomer(dto, options);
        return {
          ...rawBooking,
          status: 'payment_pending',
          payment_path: '/pagar/tok123',
          prepay_amount: 5000,
          expires_at: '2026-11-10T10:15:00Z',
        };
      }),
    };
    guestBooking = new GuestBookingService(globalPrisma, customers as any);
    controller = new EcommerceReservationsController(
      { prisma: {} } as any,
      reservations as any,
      {} as any,
      globalPrisma,
      {} as any,
      guestBooking,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 5 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('con sesión de cliente reserva como siempre, sin leer el ajuste ni resolver invitado', async () => {
    const res = await controller.createBooking(
      { user: { id: 12 }, store_id: 5 },
      guestDto({ guest: undefined }),
    );

    expect(reservations.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 12, product_id: 9, channel: 'ecommerce' }),
      { storefrontDirect: true },
    );
    expect(res).toEqual({ success: true, data: rawBooking });
    expect(globalPrisma.store_settings.findFirst).not.toHaveBeenCalled();
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
  });

  it('invitado con el ajuste apagado: 403 STATION_BOOKING_013 y no reserva', async () => {
    settings = { ecommerce: { checkout: { allow_guest_booking: false } } };

    await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toMatchObject({
      errorCode: 'STATION_BOOKING_013',
      status: 403,
    });
    expect(reservations.create).not.toHaveBeenCalled();
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
  });

  it('invitado sin ajuste guardado (ausente) también recibe 403 STATION_BOOKING_013', async () => {
    settings = {};
    await expect(controller.holdBooking({}, guestDto())).rejects.toMatchObject({
      errorCode: 'STATION_BOOKING_013',
    });
    expect(reservations.hold).not.toHaveBeenCalled();
  });

  it('invitado sin contexto de tienda falla cerrado con 403 STATION_BOOKING_013', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({} as any);
    await expect(controller.createBooking({}, guestDto())).rejects.toMatchObject({
      errorCode: 'STATION_BOOKING_013',
    });
  });

  it.each([
    ['sin guest', undefined],
    ['sin nombre', { email: 'a@b.co', phone: '300' }],
    ['sin correo', { name: 'Ana', phone: '300' }],
    ['sin teléfono', { name: 'Ana', email: 'a@b.co' }],
    ['correo inválido', { name: 'Ana', email: 'no-es-correo', phone: '300' }],
  ])('invitado %s: 400 STATION_BOOKING_014 y no reserva', async (_label, guest) => {
    await expect(
      controller.createBooking({ store_id: 5 }, guestDto({ guest })),
    ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_014', status: 400 });
    expect(reservations.create).not.toHaveBeenCalled();
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
  });

  it('invitado con correo de un cliente existente: asocia la reserva a ese cliente sin tocar ni devolver su cuenta', async () => {
    globalPrisma.users.findFirst.mockResolvedValue({ id: 41 });

    const res: any = await controller.createBooking({ store_id: 5 }, guestDto());

    expect(reservations.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 41, channel: 'ecommerce' }),
      { storefrontDirect: true },
    );
    // lookup scoped to the domain's store, customers only
    const where = globalPrisma.users.findFirst.mock.calls[0][0].where;
    expect(where.store_users).toEqual({ some: { store_id: 5 } });
    expect(where.user_roles).toEqual({ some: { roles: { name: 'customer' } } });
    // the account is neither rewritten nor created
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    expect(globalPrisma.users.update).not.toHaveBeenCalled();
    // the response carries confirmation fields only
    expect(res.data).toEqual({
      id: 70,
      booking_number: 'BK-70',
      status: 'confirmed',
      date: '2026-11-10',
      start_time: '10:00',
      end_time: '11:00',
    });
    expect(JSON.stringify(res)).not.toMatch(/Dueña|ana@mail|customer/i);
  });

  it('invitado nuevo: crea el cliente invitado con el helper del checkout (sin teléfono en el helper) y le guarda el teléfono', async () => {
    const res: any = await controller.createBooking({ store_id: 5 }, guestDto());

    expect(customers.resolveGuestCustomerForCheckout).toHaveBeenCalledWith(5, {
      first_name: 'Ana',
      last_name: 'Maria Pérez',
      email: 'ana@mail.com',
    });
    expect(globalPrisma.users.update).toHaveBeenCalledWith({
      where: { id: 88 },
      data: { phone: '3001112233' },
    });
    // QUI-1256: the inbox links that phone once it is saved.
    expect(customers.announceContactChange).toHaveBeenCalledWith(5, 88);
    expect(customers.announceContactChange.mock.invocationCallOrder[0]).toBeGreaterThan(
      globalPrisma.users.update.mock.invocationCallOrder[0],
    );
    expect(reservations.create).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 88 }),
      { storefrontDirect: true, createCustomer: expect.any(Function) },
    );
    expect(res.data.booking_number).toBe('BK-70');
  });

  it('QUI-1095: invitado nuevo en un horario ocupado no deja cliente creado ni contacto escrito', async () => {
    reservations.create.mockRejectedValueOnce(
      new ConflictException('El horario ya no está disponible'),
    );

    await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toBeInstanceOf(
      ConflictException,
    );

    // The new guest is only looked up before booking; nothing is written.
    expect(globalPrisma.users.findFirst).toHaveBeenCalledTimes(1);
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    expect(globalPrisma.users.update).not.toHaveBeenCalled();
    expect(globalPrisma.bookings.updateMany).not.toHaveBeenCalled();
  });

  it('QUI-1095: el pago con apartado (hold) en un horario ocupado tampoco crea al invitado', async () => {
    reservations.hold.mockRejectedValueOnce(
      new ConflictException('El horario ya no está disponible'),
    );

    await expect(controller.holdBooking({}, guestDto())).rejects.toBeInstanceOf(ConflictException);

    expect(reservations.hold).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: undefined }),
      { createCustomer: expect.any(Function) },
    );
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    expect(globalPrisma.users.update).not.toHaveBeenCalled();
  });

  it('QUI-1095: el mismo invitado reintenta otro horario con los mismos datos y reserva', async () => {
    reservations.create.mockRejectedValueOnce(
      new ConflictException('El horario ya no está disponible'),
    );
    await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toBeInstanceOf(
      ConflictException,
    );

    const res: any = await controller.createBooking(
      { store_id: 5 },
      guestDto({ start_time: '12:00', end_time: '13:00' }),
    );

    expect(customers.resolveGuestCustomerForCheckout).toHaveBeenCalledTimes(1);
    expect(res.data.booking_number).toBe('BK-70');
  });

  it('invitado con correo existente: la cita guarda el nombre, teléfono y correo escritos', async () => {
    globalPrisma.users.findFirst.mockResolvedValue({ id: 41 });

    await controller.createBooking({ store_id: 5 }, guestDto());

    expect(globalPrisma.bookings.updateMany).toHaveBeenCalledWith({
      where: { id: 70, store_id: 5 },
      data: {
        contact_name: 'Ana Maria Pérez',
        contact_phone: '3001112233',
        contact_email: 'ana@mail.com',
      },
    });
    expect(globalPrisma.users.update).not.toHaveBeenCalled();
  });

  it('reserva con pago (hold) sin sesión también guarda el contacto escrito', async () => {
    await controller.holdBooking({ store_id: 5 }, guestDto());

    expect(globalPrisma.bookings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 70, store_id: 5 },
        data: expect.objectContaining({ contact_phone: '3001112233' }),
      }),
    );
  });

  it('con sesión no se escribe contacto en la cita', async () => {
    await controller.createBooking({ user: { id: 12 }, store_id: 5 }, guestDto({ guest: undefined }));
    expect(globalPrisma.bookings.updateMany).not.toHaveBeenCalled();
  });

  it('ignora el customer_id, store_id y service_address_id que mande el invitado', async () => {
    globalPrisma.users.findFirst.mockResolvedValue(null);

    await controller.createBooking(
      { store_id: 5 },
      guestDto({ customer_id: 999, store_id: 777, service_address_id: 31 }),
    );

    const arg = reservations.create.mock.calls[0][0];
    expect(arg.customer_id).toBe(88);
    expect(arg).not.toHaveProperty('store_id');
    expect(arg.service_address_id).toBeUndefined();
    expect(globalPrisma.store_settings.findFirst.mock.calls[0][0].where).toEqual({ store_id: 5 });
    expect(globalPrisma.users.findFirst.mock.calls[0][0].where.store_users).toEqual({
      some: { store_id: 5 },
    });
  });

  it('invitado no puede pedir servicio a domicilio', async () => {
    await expect(
      controller.createBooking({ store_id: 5 }, guestDto({ service_location_type: 'home' })),
    ).rejects.toMatchObject({ status: 400 });
    expect(reservations.create).not.toHaveBeenCalled();
    // Refused before resolving the guest: no customer is created or updated.
    expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    expect(globalPrisma.users.findFirst).not.toHaveBeenCalled();
  });

  it('hold de invitado devuelve el enlace /pagar y solo campos de confirmación', async () => {
    const res: any = await controller.holdBooking({}, guestDto());

    expect(reservations.hold).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 88 }),
      { createCustomer: expect.any(Function) },
    );
    expect(res.data).toEqual({
      id: 70,
      booking_number: 'BK-70',
      status: 'payment_pending',
      date: '2026-11-10',
      start_time: '10:00',
      end_time: '11:00',
      expires_at: '2026-11-10T10:15:00Z',
      payment_path: '/pagar/tok123',
      prepay_amount: 5000,
    });
  });

  it('hold con sesión sigue devolviendo la reserva completa', async () => {
    const res: any = await controller.holdBooking({ user: { id: 12 } }, guestDto({ guest: undefined }));

    expect(reservations.hold).toHaveBeenCalledWith(expect.objectContaining({ customer_id: 12 }), {});
    expect(res.data.customer).toBeDefined();
    expect(globalPrisma.store_settings.findFirst).not.toHaveBeenCalled();
  });

  describe('QUI-1095: dos invitados nuevos piden el mismo horario a la vez', () => {
    /**
     * Same shape as the real `ReservationsService`: the slot is checked first, the
     * new guest is created, and the booking transaction re-checks the slot (the
     * loser of a race gets its 409 there, after its guest already exists).
     */
    const racingBooking = () => {
      const taken = new Set<string>();
      return jest.fn(async (dto: any, options?: { createCustomer?: () => Promise<number> }) => {
        const slot = `${dto.date} ${dto.start_time}`;
        if (taken.has(slot)) throw new ConflictException('El horario solicitado no está disponible. Elige otra hora.');
        if (dto.customer_id == null && options?.createCustomer) {
          dto.customer_id = await options.createCustomer();
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (taken.has(slot)) throw new ConflictException('Muchas reservas se están creando al mismo tiempo para este horario: vuelve a intentar.');
        taken.add(slot);
        return { ...rawBooking, customer_id: dto.customer_id };
      });
    };

    it('reserva directa: una sola reserva y un solo invitado creado; el otro recibe 409 sin dejar nada', async () => {
      reservations.create = racingBooking();
      const other = guestDto({ guest: { name: 'Luis Gómez', email: 'luis@mail.com', phone: '300 999 0000' } });

      const results = await Promise.allSettled([
        controller.createBooking({ store_id: 5 }, guestDto()),
        controller.createBooking({ store_id: 5 }, other),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toBeInstanceOf(ConflictException);
      expect(customers.resolveGuestCustomerForCheckout).toHaveBeenCalledTimes(1);
      expect(globalPrisma.users.update).toHaveBeenCalledTimes(1);
      expect(globalPrisma.bookings.updateMany).toHaveBeenCalledTimes(1);
    });

    it('pago con apartado (hold): tampoco deja al invitado perdedor creado', async () => {
      reservations.hold = racingBooking();
      const other = guestDto({ guest: { name: 'Luis Gómez', email: 'luis@mail.com', phone: '300 999 0000' } });

      const results = await Promise.allSettled([
        controller.holdBooking({}, guestDto()),
        controller.holdBooking({}, other),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(customers.resolveGuestCustomerForCheckout).toHaveBeenCalledTimes(1);
    });

    it('el lock es por tienda y lo toma solo el invitado nuevo', async () => {
      await controller.createBooking({ store_id: 5 }, guestDto());

      expect(lockTransactions).toHaveLength(1);
      const [sql, ...values] = lockTransactions[0].$queryRaw.mock.calls.find((call: any[]) =>
        (call[0] as string[]).join('?').includes('pg_try_advisory_xact_lock'),
      )!;
      // Non-blocking: a busy lock never parks the request on a pool connection.
      expect((sql as string[]).join('?')).toContain('pg_try_advisory_xact_lock');
      expect(values).toEqual([GUEST_BOOKING_LOCK_KEY, 5]);
    });

    it('con sesión o con correo de un cliente existente no se espera ningún lock (no crea nada)', async () => {
      await controller.createBooking({ user: { id: 12 }, store_id: 5 }, guestDto({ guest: undefined }));
      globalPrisma.users.findFirst.mockResolvedValueOnce({ id: 41 });
      await controller.createBooking({ store_id: 5 }, guestDto());
      await controller.holdBooking({ user: { id: 12 } }, guestDto({ guest: undefined }));

      expect(globalPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('si el lock sigue ocupado tras todos los intentos: 409 SERVICE_BOOKING_CONCURRENCY_001 sin reservar ni crear invitado', async () => {
      heldLocks.add(`${GUEST_BOOKING_LOCK_KEY}:5`);
      const waits: number[] = [];
      jest.spyOn(guestBooking as any, 'pause').mockImplementation(async (ms: unknown) => {
        // While waiting between attempts no lock transaction stays open.
        expect(openTransactions.now).toBe(0);
        waits.push(ms as number);
      });

      const refused: any = await controller.createBooking({ store_id: 5 }, guestDto()).catch((e) => e);
      expect(refused).toMatchObject({ errorCode: 'SERVICE_BOOKING_CONCURRENCY_001', status: 409 });
      // The lock is per store, not per slot: the visitor is told to retry, not to pick another time.
      expect(refused.getResponse().message).toBe(GUEST_BOOKING_BUSY_MESSAGE);
      expect(refused.getResponse().message).not.toMatch(/horario/);
      expect(globalPrisma.$transaction).toHaveBeenCalledTimes(GUEST_BOOKING_LOCK_ATTEMPTS);
      expect(waits).toHaveLength(GUEST_BOOKING_LOCK_ATTEMPTS - 1);
      // Bounded total wait (a few seconds), never the old 10 s per request.
      expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(6_000);
      expect(reservations.create).not.toHaveBeenCalled();
      expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    });

    it('muchos invitados nuevos a la vez en una tienda: la cola está acotada y nadie espera con una conexión tomada', async () => {
      reservations.create = racingBooking();
      jest.spyOn(guestBooking as any, 'pause').mockImplementation(() => new Promise((r) => setTimeout(r, 5)));
      const total = GUEST_BOOKING_MAX_IN_FLIGHT + 6;
      const requests = Array.from({ length: total }, (_, i) =>
        guestDto({
          start_time: `${String(8 + i).padStart(2, '0')}:00`,
          guest: { name: `Invitado ${i}`, email: `inv${i}@mail.com`, phone: '300 000 0000' },
        }),
      );

      const results = await Promise.allSettled(requests.map((dto) => controller.createBooking({ store_id: 5 }, dto)));

      const busy = results.filter(
        (r) => r.status === 'rejected' && (r.reason as any).errorCode === 'SERVICE_BOOKING_CONCURRENCY_001',
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(GUEST_BOOKING_MAX_IN_FLIGHT);
      expect(busy).toHaveLength(total - GUEST_BOOKING_MAX_IN_FLIGHT);
      expect(customers.resolveGuestCustomerForCheckout).toHaveBeenCalledTimes(GUEST_BOOKING_MAX_IN_FLIGHT);
      // The refused guests never asked for a connection; at most the holder plus the
      // waiters' instant attempts hold one at the same time.
      expect(openTransactions.peak).toBeLessThanOrEqual(GUEST_BOOKING_MAX_IN_FLIGHT);

      // The queue is released: the next guest books normally.
      await expect(controller.createBooking({ store_id: 5 }, guestDto({ start_time: '20:00' }))).resolves.toBeDefined();
    });

    it('la cola es por tienda: otra tienda no recibe el 409 de una tienda llena', async () => {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => (release = resolve));
      reservations.create = jest.fn(async (dto: any, options?: any) => {
        dto.customer_id = await options.createCustomer();
        await blocked;
        return rawBooking;
      });
      // Waiters stay queued until the holder finishes.
      jest.spyOn(guestBooking as any, 'pause').mockImplementation(() => blocked);
      const full = Array.from({ length: GUEST_BOOKING_MAX_IN_FLIGHT }, () =>
        controller.createBooking({ store_id: 5 }, guestDto()),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));

      await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_CONCURRENCY_001',
      });
      // The store is read synchronously when the lock is requested.
      (RequestContextService.getContext as jest.Mock).mockReturnValueOnce({ store_id: 6 });
      await expect(guestBooking.withNewGuestLock(async () => 'otra tienda')).resolves.toBe('otra tienda');

      release();
      const settled = await Promise.allSettled(full);
      expect(settled.every((r) => r.status === 'fulfilled')).toBe(true);
    });

    it('un error que solo menciona "lock timeout" sin ser del lock no se disfraza de 409', async () => {
      globalPrisma.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010' }),
      );

      await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toThrow('lock timeout');
    });

    it('sin conexión libre para abrir el lock a tiempo (P2028): el mismo 409, sin reservar ni crear invitado', async () => {
      globalPrisma.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' }),
      );

      await expect(controller.holdBooking({}, guestDto())).rejects.toMatchObject({
        errorCode: 'SERVICE_BOOKING_CONCURRENCY_001',
      });
      expect(reservations.hold).not.toHaveBeenCalled();
      expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    });

    it('un error de la reserva dentro del lock se propaga tal cual (no se disfraza de 409 de concurrencia)', async () => {
      reservations.create.mockRejectedValueOnce(new ConflictException('El horario solicitado no está disponible. Elige otra hora.'));

      await expect(controller.createBooking({ store_id: 5 }, guestDto())).rejects.toThrow(
        'El horario solicitado no está disponible. Elige otra hora.',
      );
      expect(customers.resolveGuestCustomerForCheckout).not.toHaveBeenCalled();
    });

    it('si la reserva ya quedó escrita y el cierre del lock falla, devuelve la reserva', async () => {
      globalPrisma.$transaction.mockImplementationOnce(async (run: (tx: any) => Promise<unknown>) => {
        await run({ $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]) });
        throw new Error('Transaction already closed');
      });

      const res: any = await controller.createBooking({ store_id: 5 }, guestDto());

      expect(res.data.booking_number).toBe('BK-70');
    });
  });
});

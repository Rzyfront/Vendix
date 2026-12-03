import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ProviderScheduleService } from './provider-schedule.service';
import { ProvidersService } from './providers.service';
import { BusinessHoursService } from '../business-hours/business-hours.service';

/**
 * QUI-968: saving a provider schedule must never answer 500.
 * Invalid payloads fail with a clear 400 while the stored schedule
 * stays intact; missing `block_order` values are auto-assigned per day.
 */
describe('ProviderScheduleService.upsertSchedule (QUI-968)', () => {
  function buildService(opts: {
    provider?: any;
    createManyError?: any;
  } = {}) {
    const tx = {
      service_providers: { update: jest.fn().mockResolvedValue({}) },
      provider_schedules: {
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        createMany: opts.createManyError
          ? jest.fn().mockRejectedValue(opts.createManyError)
          : jest.fn().mockResolvedValue({ count: 2 }),
        findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]),
      },
    };
    const prisma: any = {
      service_providers: {
        findFirst: jest
          .fn()
          .mockResolvedValue(
            'provider' in opts ? opts.provider : { id: 8, store_id: 10 },
          ),
      },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const businessHours = {} as BusinessHoursService;
    const providersService = new ProvidersService(prisma, businessHours);
    const service = new ProviderScheduleService(prisma, businessHours, providersService);
    return { service, prisma, tx };
  }

  it('Parte 1: saving an own schedule stops using the store hours, in the same transaction', async () => {
    const { service, tx } = buildService();
    const saved = await service.upsertSchedule(8, [
      { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' },
    ] as any);
    expect(tx.service_providers.update).toHaveBeenCalledWith({
      where: { id: 8 },
      data: expect.objectContaining({ uses_store_hours: false }),
    });
    expect(saved).toEqual([
      { id: 1, inherited: false },
      { id: 2, inherited: false },
    ]);
  });

  it('Parte 1: an invalid payload leaves the store-hours choice untouched', async () => {
    const { service, tx } = buildService();
    await expect(
      service.upsertSchedule(8, [{ day_of_week: 1, start_time: '9am', end_time: '12:00' }] as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.service_providers.update).not.toHaveBeenCalled();
  });

  it('saves a valid split-shift payload', async () => {
    const { service, tx } = buildService();
    const items = [
      { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' },
      { day_of_week: 1, block_order: 1, start_time: '14:00', end_time: '18:00' },
    ];

    await service.upsertSchedule(8, items as any);

    expect(tx.provider_schedules.deleteMany).toHaveBeenCalledWith({
      where: { provider_id: 8 },
    });
    expect(tx.provider_schedules.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ day_of_week: 1, block_order: 0 }),
        expect.objectContaining({ day_of_week: 1, block_order: 1 }),
      ],
    });
  });

  it('auto-assigns block_order per day when omitted', async () => {
    const { service, tx } = buildService();
    const items = [
      { day_of_week: 1, start_time: '08:00', end_time: '12:00' },
      { day_of_week: 1, start_time: '14:00', end_time: '18:00' },
      { day_of_week: 2, start_time: '08:00', end_time: '12:00' },
    ];

    await service.upsertSchedule(8, items as any);

    expect(tx.provider_schedules.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ day_of_week: 1, block_order: 0 }),
        expect.objectContaining({ day_of_week: 1, block_order: 1 }),
        expect.objectContaining({ day_of_week: 2, block_order: 0 }),
      ],
    });
  });

  it('skips taken orders when mixing explicit and missing block_order', async () => {
    const { service, tx } = buildService();
    const items = [
      { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' },
      { day_of_week: 1, start_time: '14:00', end_time: '18:00' },
    ];

    await service.upsertSchedule(8, items as any);

    expect(tx.provider_schedules.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ day_of_week: 1, block_order: 0 }),
        expect.objectContaining({ day_of_week: 1, block_order: 1 }),
      ],
    });
  });

  it.each([
    ['duplicated order', [{ day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' }, { day_of_week: 1, block_order: 0, start_time: '14:00', end_time: '18:00' }]],
    ['overnight block overlapping the next day', [{ day_of_week: 5, block_order: 0, start_time: '20:00', end_time: '03:00' }, { day_of_week: 6, block_order: 0, start_time: '02:00', end_time: '10:00' }]],
    ['empty times', [{ day_of_week: 1, block_order: 0, start_time: '', end_time: '' }]],
    ['seconds format', [{ day_of_week: 1, block_order: 0, start_time: '08:00:00', end_time: '18:00:00' }]],
    ['garbage times', [{ day_of_week: 1, block_order: 0, start_time: 'NaN:NaN', end_time: '25:99' }]],
  ])('rejects with 400 on %s without touching the stored schedule', async (_label, items) => {
    const { service, tx, prisma } = buildService();

    await expect(service.upsertSchedule(8, items as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(tx.provider_schedules.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('maps a Prisma unique violation to 400 instead of 500', async () => {
    const p2002 = Object.assign(
      new Error('Unique constraint failed'),
      { code: 'P2002' },
    );
    const { service } = buildService({ createManyError: p2002 });
    const items = [
      { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' },
    ];

    await expect(service.upsertSchedule(8, items as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('throws 404 for an unknown provider', async () => {
    const { service } = buildService({ provider: null });

    await expect(service.upsertSchedule(999, [])).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('clears the schedule when items is empty', async () => {
    const { service, tx } = buildService();

    await service.upsertSchedule(8, []);

    expect(tx.provider_schedules.deleteMany).toHaveBeenCalled();
    expect(tx.provider_schedules.createMany).not.toHaveBeenCalled();
  });

  describe('overnight blocks (S21)', () => {
    it('accepts a block that ends the next day', async () => {
      const { service, tx } = buildService();
      await service.upsertSchedule(8, [
        { day_of_week: 5, block_order: 0, start_time: '20:00', end_time: '03:00' },
      ] as any);
      expect(tx.provider_schedules.createMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ day_of_week: 5, start_time: '20:00', end_time: '03:00' })],
      });
    });

    it('accepts the next day starting when the spill ends', async () => {
      const { service, tx } = buildService();
      await service.upsertSchedule(8, [
        { day_of_week: 5, block_order: 0, start_time: '20:00', end_time: '03:00' },
        { day_of_week: 6, block_order: 0, start_time: '03:00', end_time: '10:00' },
      ] as any);
      expect(tx.provider_schedules.createMany).toHaveBeenCalled();
    });

    it('accepts 00:00-00:00 as 24 hours', async () => {
      const { service, tx } = buildService();
      await service.upsertSchedule(8, [
        { day_of_week: 6, block_order: 0, start_time: '00:00', end_time: '00:00' },
      ] as any);
      expect(tx.provider_schedules.createMany).toHaveBeenCalled();
    });

    it('rejects two blocks of the same day that overlap once one is overnight', async () => {
      const { service, tx } = buildService();
      await expect(
        service.upsertSchedule(8, [
          { day_of_week: 5, block_order: 0, start_time: '20:00', end_time: '03:00' },
          { day_of_week: 5, block_order: 1, start_time: '22:00', end_time: '23:00' },
        ] as any),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(tx.provider_schedules.deleteMany).not.toHaveBeenCalled();
    });

    it('accepts a 17:00-04:00 night shift and consecutive 24 h days', async () => {
      const { service, tx } = buildService();
      await service.upsertSchedule(8, [
        { day_of_week: 1, block_order: 0, start_time: '17:00', end_time: '04:00' },
        { day_of_week: 2, block_order: 0, start_time: '04:00', end_time: '12:00' },
        { day_of_week: 3, block_order: 0, start_time: '00:00', end_time: '00:00' },
        { day_of_week: 4, block_order: 0, start_time: '00:00', end_time: '00:00' },
      ] as any);
      expect(tx.provider_schedules.createMany).toHaveBeenCalled();
    });

    it('rejects a zero-length block other than 00:00-00:00', async () => {
      const { service, tx } = buildService();
      await expect(
        service.upsertSchedule(8, [
          { day_of_week: 2, block_order: 0, start_time: '09:00', end_time: '09:00' },
        ] as any),
      ).rejects.toThrow('usa 00:00 a 00:00 para atender las 24 horas');
      expect(tx.provider_schedules.deleteMany).not.toHaveBeenCalled();
    });

    // QUI-1037: antes los bloques diurnos cruzados se guardaban con 200 aunque la
    // UI los bloqueara; ahora el API aplica el mismo criterio.
    it('rejects two daytime blocks of the same day that overlap', async () => {
      const { service, tx } = buildService();
      await expect(
        service.upsertSchedule(8, [
          { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '13:00' },
          { day_of_week: 1, block_order: 1, start_time: '12:00', end_time: '18:00' },
        ] as any),
      ).rejects.toThrow('se cruzan');
      expect(tx.provider_schedules.deleteMany).not.toHaveBeenCalled();
    });

    it('still accepts two daytime blocks that only touch (08:00-12:00, 12:00-18:00)', async () => {
      const { service, tx } = buildService();
      await service.upsertSchedule(8, [
        { day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00' },
        { day_of_week: 1, block_order: 1, start_time: '12:00', end_time: '18:00' },
      ] as any);
      expect(tx.provider_schedules.createMany).toHaveBeenCalled();
    });
  });
});

describe('ProviderScheduleService.getSchedule (Parte 1)', () => {
  function build(usesStoreHours: boolean | undefined) {
    const own = [{ id: 1, provider_id: 8, day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00', is_active: true }];
    const prisma: any = {
      service_providers: {
        findFirst: jest.fn().mockResolvedValue({ id: 8, store_id: 70, uses_store_hours: usesStoreHours }),
      },
      provider_schedules: { findMany: jest.fn().mockResolvedValue(own) },
    };
    const inherited = [
      { provider_id: 8, day_of_week: 5, block_order: 0, start_time: '17:00', end_time: '04:00', is_active: true, inherited: true },
    ];
    const hours = { loadProviderBlocks: jest.fn().mockResolvedValue(inherited) };
    const providersService = new ProvidersService(prisma, hours as unknown as BusinessHoursService);
    return {
      service: new ProviderScheduleService(prisma, hours as unknown as BusinessHoursService, providersService),
      prisma,
      hours,
      inherited,
    };
  }

  it('returns the store blocks marked inherited while the provider works the store hours', async () => {
    const { service, prisma, hours, inherited } = build(true);
    await expect(service.getSchedule(8)).resolves.toEqual(inherited);
    expect(hours.loadProviderBlocks).toHaveBeenCalledWith([8]);
    expect(prisma.provider_schedules.findMany).not.toHaveBeenCalled();
  });

  it('returns the own rows, marked not inherited, with an own schedule (unchanged rows)', async () => {
    const { service, hours } = build(false);
    await expect(service.getSchedule(8)).resolves.toEqual([
      { id: 1, provider_id: 8, day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '12:00', is_active: true, inherited: false },
    ]);
    expect(hours.loadProviderBlocks).not.toHaveBeenCalled();
  });

  it('throws 404 and never queries provider_schedules when the provider is not in the store', async () => {
    const { service, prisma, hours } = build(false);
    prisma.service_providers.findFirst.mockResolvedValue(null);
    await expect(service.getSchedule(999)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_schedules.findMany).not.toHaveBeenCalled();
    expect(hours.loadProviderBlocks).not.toHaveBeenCalled();
  });
});

describe('ProviderScheduleService — cross-tenant isolation (QUI-1038)', () => {
  const CALLER_STORE_ID = 70;
  const OTHER_STORE_ID = 67;

  const storeProviders = [
    { id: 3, store_id: OTHER_STORE_ID, uses_store_hours: false },
    { id: 8, store_id: CALLER_STORE_ID, uses_store_hours: false },
  ];
  const ownScheduleRows = [
    { id: 11, provider_id: 8, day_of_week: 1, block_order: 0, start_time: '09:00', end_time: '17:00', is_active: true },
  ];
  const otherScheduleRows = [
    { id: 31, provider_id: 3, day_of_week: 1, block_order: 0, start_time: '08:00', end_time: '18:00', is_active: true },
  ];
  const ownExceptions = [
    { id: 21, provider_id: 8, date: new Date('2026-12-10'), is_unavailable: true, reason: 'Vacaciones' },
  ];
  const otherExceptions = [
    { id: 41, provider_id: 3, date: new Date('2026-12-10'), is_unavailable: true, reason: 'Privado Aura Care' },
  ];

  function buildTenantFixture() {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: CALLER_STORE_ID,
      organization_id: 1,
    } as any);

    const prisma: any = {
      service_providers: {
        findFirst: jest.fn(({ where }) =>
          Promise.resolve(
            storeProviders.find(
              (p) =>
                p.id === where.id &&
                (where.store_id === undefined || p.store_id === where.store_id),
            ) ?? null,
          ),
        ),
      },
      provider_schedules: {
        findMany: jest.fn(({ where }) =>
          Promise.resolve(
            [...ownScheduleRows, ...otherScheduleRows].filter(
              (r) => r.provider_id === where.provider_id,
            ),
          ),
        ),
      },
      provider_exceptions: {
        findMany: jest.fn(({ where }) =>
          Promise.resolve(
            [...ownExceptions, ...otherExceptions].filter(
              (e) => e.provider_id === where.provider_id,
            ),
          ),
        ),
        findFirst: jest.fn(({ where }) => {
          const all = [...ownExceptions, ...otherExceptions];
          return Promise.resolve(
            all.find((e) => {
              if (e.id !== where.id) return false;
              if (where.provider_id !== undefined && e.provider_id !== where.provider_id) return false;
              if (where.provider?.store_id !== undefined) {
                const owner = storeProviders.find((p) => p.id === e.provider_id);
                if (!owner || owner.store_id !== where.provider.store_id) return false;
              }
              return true;
            }) ?? null,
          );
        }),
        create: jest.fn(({ data }) => Promise.resolve({ id: 99, ...data })),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const hours = { loadProviderBlocks: jest.fn().mockResolvedValue([]) } as unknown as BusinessHoursService;
    const providersService = new ProvidersService(prisma, hours);
    const service = new ProviderScheduleService(prisma, hours, providersService);
    return { service, prisma, hours };
  }

  afterEach(() => jest.restoreAllMocks());

  it('getSchedule rejects with 404 for a provider of another store (store 70 -> provider 3 of store 67)', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(service.getSchedule(3)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.service_providers.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3, store_id: CALLER_STORE_ID } }),
    );
    expect(prisma.provider_schedules.findMany).not.toHaveBeenCalled();
  });

  it('getSchedule returns the schedule normally for a provider of the same store', async () => {
    const { service } = buildTenantFixture();

    await expect(service.getSchedule(8)).resolves.toEqual([
      { ...ownScheduleRows[0], inherited: false },
    ]);
  });

  it('getExceptions rejects with 404 for a provider of another store and never reads provider_exceptions', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(service.getExceptions(3)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_exceptions.findMany).not.toHaveBeenCalled();
  });

  it('getExceptions returns exceptions normally for a provider of the same store', async () => {
    const { service } = buildTenantFixture();

    await expect(service.getExceptions(8)).resolves.toEqual(ownExceptions);
  });

  it('createException rejects with 404 for a provider of another store', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(
      service.createException(3, { date: '2026-12-15', is_unavailable: true } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_exceptions.create).not.toHaveBeenCalled();
  });

  it('deleteException rejects with 404 when provider belongs to another store', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(service.deleteException(41, 3)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_exceptions.deleteMany).not.toHaveBeenCalled();
  });

  it('deleteException rejects with 404 when an own provider id is paired with another store exception id', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(service.deleteException(41, 8)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_exceptions.deleteMany).not.toHaveBeenCalled();
  });

  it('deleteException rejects with 404 even when called without providerId for another store exception', async () => {
    const { service, prisma } = buildTenantFixture();

    await expect(service.deleteException(41)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.provider_exceptions.deleteMany).not.toHaveBeenCalled();
  });

  it('deleteException deletes an exception belonging to a provider of the same store', async () => {
    const { service, prisma } = buildTenantFixture();

    await service.deleteException(21, 8);
    expect(prisma.provider_exceptions.deleteMany).toHaveBeenCalledWith({
      where: {
        id: 21,
        provider_id: 8,
        provider: { store_id: CALLER_STORE_ID },
      },
    });
  });
});

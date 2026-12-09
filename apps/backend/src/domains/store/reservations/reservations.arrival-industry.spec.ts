import { ReservationsService } from './reservations.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../notifications/notifications.service', () => ({
  NotificationsService: class {},
}));

/**
 * Hotfix agenda por industria: registrar la llegada de una reserva por el
 * personal (check-in / mark-arriving) solo existe en tiendas con `service`
 * (cola de atención) u `hospitality` (check-in de hotel). La regla vive en
 * ReservationsService, así que cubre la agenda, Consultas
 * (`ConsultationsService.checkIn`) y Vexi (`check_in`), que delegan aquí.
 */
describe('ReservationsService — llegada de la reserva según la industria', () => {
  const confirmed = {
    id: 42,
    store_id: 106,
    status: 'confirmed',
    date: new Date('2026-12-09T00:00:00Z'),
    booking_number: 'R-42',
    provider_id: null,
    arrival_at: null,
    checked_in_at: null,
    customer: { first_name: 'Ana', last_name: 'Ruiz' },
    product: { name: 'Corte' },
  };

  function build(industries: string[] | null) {
    const emit = jest.fn();
    const prisma: any = {
      stores: { findFirst: jest.fn().mockResolvedValue(industries === null ? null : { industries }) },
      bookings: {
        findUnique: jest.fn().mockResolvedValue({ ...confirmed }),
        update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ ...confirmed, ...data })),
      },
    };
    const service: any = new ReservationsService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      { emit } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, prisma, emit };
  }

  it.each([[['service']], [['retail', 'restaurant', 'service']], [['hospitality']]])(
    'el personal registra la llegada en una tienda %j',
    async (industries) => {
      const { service, prisma } = build(industries);
      const result = await service.checkIn(42, 'staff');
      expect(result.status).toBe('arriving');
      expect(prisma.stores.findFirst).toHaveBeenCalledWith({ where: { id: 106 }, select: { industries: true } });
      expect(prisma.bookings.update).toHaveBeenCalledTimes(1);
    },
  );

  it.each([[['retail', 'restaurant']], [[]], [['gym']]])(
    'rechaza la llegada del personal en una tienda %j con 403 BOOKING_ARRIVAL_INDUSTRY_001 sin tocar la reserva',
    async (industries) => {
      const { service, prisma, emit } = build(industries);
      const error = await service.checkIn(42, 'staff').catch((value: any) => value);
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('BOOKING_ARRIVAL_INDUSTRY_001');
      expect(prisma.bookings.update).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    },
  );

  it('el «Ya llegué» del cliente en la tienda en línea no depende de la industria', async () => {
    const { service, prisma } = build(['retail']);
    const result = await service.checkIn(42, 'customer');
    expect(result.status).toBe('arriving');
    expect(prisma.stores.findFirst).not.toHaveBeenCalled();
  });

  it('mark-arriving también exige servicios u hotelería', async () => {
    const { service, prisma } = build(['retail', 'restaurant']);
    jest.spyOn(service, 'findOne').mockResolvedValue({ ...confirmed });
    const transition = jest.spyOn(service, 'transition').mockResolvedValue({ ...confirmed, status: 'arriving' });
    const error = await service.markArriving(42).catch((value: any) => value);
    expect(error.errorCode).toBe('BOOKING_ARRIVAL_INDUSTRY_001');
    expect(transition).not.toHaveBeenCalled();
    expect(prisma.stores.findFirst).toHaveBeenCalledWith({ where: { id: 106 }, select: { industries: true } });
  });

  it('mark-arriving sigue funcionando en una tienda de servicios', async () => {
    const { service } = build(['service']);
    jest.spyOn(service, 'findOne').mockResolvedValue({ ...confirmed });
    const transition = jest.spyOn(service, 'transition').mockResolvedValue({ ...confirmed, status: 'arriving' });
    await service.markArriving(42);
    expect(transition).toHaveBeenCalledWith(42, 'arriving');
  });
});

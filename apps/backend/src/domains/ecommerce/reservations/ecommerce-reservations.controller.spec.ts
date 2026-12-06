import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { EcommerceReservationsController } from './ecommerce-reservations.controller';

describe('EcommerceReservationsController - cotización pública de alquiler', () => {
  const quote = { amount: 12000, cents: 1200000, blocks: 2, pricing_mode: 'station_rate' };
  const noCharge = { mode: 'none' };
  let rentalQuote: { quote: jest.Mock; bookingCharge: jest.Mock };
  let reservations: { planHoldQuotedAmount: jest.Mock };
  let availability: any;
  let controller: EcommerceReservationsController;

  beforeEach(() => {
    rentalQuote = {
      quote: jest.fn().mockResolvedValue(quote),
      bookingCharge: jest.fn().mockResolvedValue(noCharge),
    };
    reservations = { planHoldQuotedAmount: jest.fn().mockResolvedValue(null) };
    availability = {
      prisma: {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: {},
            stores: { timezone: 'America/Bogota' },
          }),
        },
      },
    };
    controller = new EcommerceReservationsController(
      availability,
      reservations as any,
      {} as any,
      {} as any,
      rentalQuote as any,
      {} as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 5 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('cotiza la estación con la hora local de la tienda convertida a UTC', async () => {
    const res = await controller.getRentalQuote(9, '3', '2026-11-04', '10:00', '7');

    expect(res).toEqual({ success: true, data: { ...quote, charge: noCharge } });
    // Not a plan: the amount to reserve is computed on the station quote (unchanged).
    expect(rentalQuote.bookingCharge).toHaveBeenCalledWith(3, 12000);
    const arg = rentalQuote.quote.mock.calls[0][0];
    expect(arg).toMatchObject({ productId: 9, variantId: 7, stationId: 3 });
    // 10:00 Bogotá (UTC-5) = 15:00 UTC
    expect(arg.startAt.toISOString()).toBe('2026-11-04T15:00:00.000Z');
  });

  it('rechaza con 400 si faltan estación, fecha u hora y no cotiza', async () => {
    await expect(
      controller.getRentalQuote(9, undefined, '2026-11-04', '10:00'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      controller.getRentalQuote(9, '3', 'mañana', '10:00'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rentalQuote.quote).not.toHaveBeenCalled();
  });

  it('QUI-1166 P2-9: a plan sale is charged on its package price, the same amount the hold freezes', async () => {
    const charge = { mode: 'rental', min_amount: 50000, max_amount: 180000 };
    reservations.planHoldQuotedAmount.mockResolvedValue(180000);
    rentalQuote.bookingCharge.mockResolvedValue(charge);

    const res = await controller.getRentalQuote(9, '3', '2026-11-04', '10:00', '7', '3', '1', '44');

    expect(reservations.planHoldQuotedAmount).toHaveBeenCalledWith({
      product_id: 9,
      product_variant_id: 7,
      date: '2026-11-04',
      departure_id: 44,
      pax_adults: 3,
      pax_children: 1,
    });
    expect(rentalQuote.bookingCharge).toHaveBeenCalledWith(3, 180000);
    expect(res).toEqual({ success: true, data: { ...quote, charge } });
  });

  it('QUI-1166 P2-9: an invalid plan selection shows no amount to pay instead of a wrong one', async () => {
    reservations.planHoldQuotedAmount.mockRejectedValue(new BadRequestException('grupo fuera de rango'));

    const res = await controller.getRentalQuote(9, '3', '2026-11-04', '10:00', undefined, '99');

    expect(res).toEqual({ success: true, data: { ...quote, charge: null } });
    expect(rentalQuote.bookingCharge).not.toHaveBeenCalled();
  });

  it('QUI-1166 P2-9: an unexpected failure is not hidden as «no charge»', async () => {
    reservations.planHoldQuotedAmount.mockRejectedValue(new Error('db down'));

    await expect(controller.getRentalQuote(9, '3', '2026-11-04', '10:00')).rejects.toThrow('db down');
  });
});

describe('EcommerceReservationsController - cancelar desde Mis reservas', () => {
  it('cancela como cliente: las reglas de dinero saben que no decide la tienda', async () => {
    const reservations = {
      findOne: jest.fn().mockResolvedValue({ id: 77, customer_id: 1, status: 'confirmed' }),
      cancel: jest.fn().mockResolvedValue({ id: 77, status: 'cancelled' }),
    };
    const controller = new EcommerceReservationsController(
      {} as any,
      reservations as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const result = await controller.cancelBooking(77, { user: { id: 1 } });
    expect(reservations.cancel).toHaveBeenCalledWith(77, {}, 'customer');
    expect(result).toEqual({ success: true, data: { id: 77, status: 'cancelled' } });
  });
});

describe('EcommerceReservationsController - reserva directa desde la tienda (NO-GO #1519 P1-1)', () => {
  function buildController(create: jest.Mock) {
    return new EcommerceReservationsController(
      {} as any,
      { create } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  }

  it('marca la reserva como directa de la tienda para que un plan se rechace sin tomar cupos', async () => {
    const create = jest.fn().mockResolvedValue({ id: 5 });
    await buildController(create).createBooking({ user: { id: 1 } }, {
      product_id: 200, date: '2099-02-10', pax_adults: 2, pax_children: 1, departure_id: 2,
    } as any);

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ customer_id: 1, product_id: 200, channel: 'ecommerce', pax_adults: 2, departure_id: 2 }),
      { storefrontDirect: true },
    );
  });

  it('el rechazo del plan llega al cliente sin respuesta de éxito', async () => {
    const create = jest.fn().mockRejectedValue(Object.assign(new Error('plan'), { errorCode: 'SERVICE_PLAN_029' }));
    await expect(
      buildController(create).createBooking({ user: { id: 1 } }, { product_id: 200, date: '2099-02-10' } as any),
    ).rejects.toMatchObject({ errorCode: 'SERVICE_PLAN_029' });
  });
});

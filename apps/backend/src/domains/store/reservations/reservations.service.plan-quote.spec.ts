import { ReservationsService } from './reservations.service';

/**
 * QUI-1166 (P2-9) — the public rental quote of a storefront plan sale shows the amount the hold
 * freezes as `quoted_amount` (and the prepay charges): the server plan price for the chosen group
 * and event, not the station quote.
 */
describe('ReservationsService.planHoldQuotedAmount', () => {
  const planProduct = {
    id: 9,
    requires_booking: true,
    requires_station: true,
    rental_pricing_mode: 'fixed',
    service_duration_minutes: 120,
    service_duration_unit: 'hours',
    service_pricing_type: 'package',
    plan_duration_days: null,
    plan_departure_mode: 'on_demand',
    plan_min_pax: 2,
    plan_max_pax: 10,
    plan_price_mode: 'per_person',
    base_price: 60000,
    is_on_sale: false,
    sale_price: null,
  };

  function build(product: Record<string, unknown> | null, variant: Record<string, unknown> | null = null) {
    const service = Object.create(ReservationsService.prototype) as any;
    service.prisma = {
      products: { findFirst: jest.fn().mockResolvedValue(product) },
      product_variants: { findFirst: jest.fn().mockResolvedValue(variant) },
    };
    service.servicePlans = { resolveBooking: jest.fn().mockResolvedValue({ price: 180000 }) };
    return service;
  }

  it('returns the plan price for the group and event the hold will send', async () => {
    const service = build(planProduct);

    await expect(
      service.planHoldQuotedAmount({ product_id: 9, date: '2026-11-04', pax_adults: 3, departure_id: 44 }),
    ).resolves.toBe(180000);
    expect(service.servicePlans.resolveBooking).toHaveBeenCalledWith(
      planProduct,
      expect.objectContaining({ date: '2026-11-04', departure_id: 44, pax_adults: 3, pax_children: null, variant: null }),
    );
  });

  it('without a group it prices the plan minimum, like the hold', async () => {
    const service = build(planProduct);

    await service.planHoldQuotedAmount({ product_id: 9, date: '2026-11-04' });
    expect(service.servicePlans.resolveBooking).toHaveBeenCalledWith(
      planProduct,
      expect.objectContaining({ pax_adults: 2 }),
    );
  });

  it('a product that is not a plan keeps the station quote (null) and resolves no plan', async () => {
    const service = build({ ...planProduct, service_pricing_type: 'hourly' });

    await expect(service.planHoldQuotedAmount({ product_id: 9, date: '2026-11-04' })).resolves.toBeNull();
    expect(service.servicePlans.resolveBooking).not.toHaveBeenCalled();
  });

  it('a variant sold per hour is not a plan (null)', async () => {
    const service = build(planProduct, { id: 7, service_pricing_type: 'hourly' });

    await expect(
      service.planHoldQuotedAmount({ product_id: 9, product_variant_id: 7, date: '2026-11-04' }),
    ).resolves.toBeNull();
    expect(service.prisma.product_variants.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7, product_id: 9 } }),
    );
    expect(service.servicePlans.resolveBooking).not.toHaveBeenCalled();
  });

  it('an unknown product returns null', async () => {
    await expect(build(null).planHoldQuotedAmount({ product_id: 9, date: '2026-11-04' })).resolves.toBeNull();
  });
});

import { Prisma } from '@prisma/client';

/**
 * Products that are NOT a service plan (`isPlanProduct`: a booked group
 * package, except a station-rate package). Positive form so a NULL
 * `service_pricing_type` (any normal product or service) stays listed.
 */
export const PRODUCT_NOT_PLAN_WHERE: Prisma.productsWhereInput = {
  OR: [
    { service_pricing_type: null },
    { service_pricing_type: { not: 'package' } },
    { requires_booking: false },
    { requires_station: true, rental_pricing_mode: 'station_rate' },
  ],
};

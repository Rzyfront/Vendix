import { Module } from '@nestjs/common';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { OrderLineBookingsService } from './order-line-bookings.service';
import { AvailabilityService } from './availability.service';
import { ProvidersService } from './providers/providers.service';

@Module({
  // QUI-1089: AvailabilityService (and its ProvidersService) back the domain
  // checks of the bookings created with a POS order. Stateless and only
  // Prisma-backed, so no cycle; not exported (ReservationsModule keeps its own).
  providers: [
    ServiceAllocationCoordinator,
    BusinessHoursService,
    OrderLineBookingsService,
    AvailabilityService,
    ProvidersService,
  ],
  exports: [ServiceAllocationCoordinator, BusinessHoursService, OrderLineBookingsService],
})
export class ServiceAllocationModule {}

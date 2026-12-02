import { Module } from '@nestjs/common';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { OrderLineBookingsService } from './order-line-bookings.service';
import { AvailabilityService } from './availability.service';
import { ProvidersService } from './providers/providers.service';
import { ServicePlansService } from './service-plans/service-plans.service';

@Module({
  // QUI-1089: AvailabilityService (and its ProvidersService) back the domain
  // checks of the bookings created with a POS order. Stateless and only
  // Prisma-backed, so no cycle. ServicePlansService has a single owner (this module) and is
  // exported to ReservationsModule, checkout and bulk import.
  providers: [
    ServiceAllocationCoordinator,
    BusinessHoursService,
    OrderLineBookingsService,
    AvailabilityService,
    ProvidersService,
    // Modo Plan: grupo, salida, cupos y precio de las líneas agendadas con un plan (solo Prisma).
    ServicePlansService,
  ],
  exports: [ServiceAllocationCoordinator, BusinessHoursService, OrderLineBookingsService, ServicePlansService],
})
export class ServiceAllocationModule {}

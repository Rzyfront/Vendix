import { Module } from '@nestjs/common';
import { ServiceAllocationCoordinator } from './service-allocation-coordinator.service';
import { BusinessHoursService } from './business-hours/business-hours.service';
import { OrderLineBookingsService } from './order-line-bookings.service';

@Module({
  providers: [ServiceAllocationCoordinator, BusinessHoursService, OrderLineBookingsService],
  exports: [ServiceAllocationCoordinator, BusinessHoursService, OrderLineBookingsService],
})
export class ServiceAllocationModule {}

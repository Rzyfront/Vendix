import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { BusinessHoursService } from '../../../reservations/business-hours/business-hours.service';
import { ReservationsService } from '../../../reservations/reservations.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { BookingsOpeningImportTarget } from './bookings-opening.import-target';

/**
 * Registers the future bookings of the universal importer (u6-11, §18.3).
 *
 * Provider of `ImportsModule` when the target is turned on (u6-31): it adds
 * this registrar, imports `ReservationsModule`, which exports the writer and the hours, and
 * removes `bookings_opening` from `IMPORT_DEFERRED_KINDS`; then
 * `prisma-singleton:audit`.
 */
@Injectable()
export class BookingsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly reservations: ReservationsService,
    private readonly businessHours: BusinessHoursService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new BookingsOpeningImportTarget(this.prisma, this.reservations, this.businessHours, this.registry));
  }
}

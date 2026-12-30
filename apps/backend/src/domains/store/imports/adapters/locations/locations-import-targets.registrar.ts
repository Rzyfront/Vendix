import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { LocationsService } from '../../../inventory/locations/locations.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { LocationsImportTarget } from './locations.import-target';

/**
 * Registers the warehouses target of the universal importer (u6-07, §18.3).
 *
 * Provider of `ImportsModule` (§16.3: the parent adds this registrar and
 * imports `LocationsModule`, which exports the writer; then
 * `prisma-singleton:audit`). Registering it shows nothing: `locations` stays
 * off until u6-31 takes it out of `IMPORT_DEFERRED_KINDS`.
 */
@Injectable()
export class LocationsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly locations: LocationsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new LocationsImportTarget(this.prisma, this.locations));
  }
}

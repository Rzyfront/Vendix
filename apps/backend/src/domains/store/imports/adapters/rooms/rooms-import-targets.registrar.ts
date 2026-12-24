import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { UnitsService } from '../../../hospitality/units/units.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { RoomsImportTarget } from './rooms.import-target';

/**
 * Registers the rooms target of the universal importer (u3-18, §5.3.3).
 *
 * Provider of `ImportsModule` (§16.3: the parent adds this registrar, imports
 * `UnitsModule`, which exports the writer, and removes `rooms` from
 * `IMPORT_DEFERRED_KINDS`; then `prisma-singleton:audit`).
 */
@Injectable()
export class RoomsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly units: UnitsService,
  ) {}

  onModuleInit(): void {
    this.registry.register(new RoomsImportTarget(this.prisma, this.units));
  }
}

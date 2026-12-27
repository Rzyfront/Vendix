import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PriceTiersService } from '../../price-tiers/price-tiers.service';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { PriceTierOverridesImportTarget } from './price-tier-overrides.import-target';

/**
 * Registers the price-list target of the universal importer (u3-08, §5.3.1
 * «Listas de precio»). There is no legacy handler to wrap: the adapter calls
 * the shared writer `PriceTiersService.upsertProductOverride` /
 * `removeProductOverride` with the additive `{ tx }`.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `PriceTiersModule`, which exports the service,
 * and runs `prisma-singleton:audit`).
 */
@Injectable()
export class PriceTierOverridesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly priceTiers: PriceTiersService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new PriceTierOverridesImportTarget(this.prisma, this.priceTiers),
    );
  }
}

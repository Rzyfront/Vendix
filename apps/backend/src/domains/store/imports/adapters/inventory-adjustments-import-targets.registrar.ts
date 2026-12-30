import { Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { InventoryAdjustmentsService } from '../../inventory/adjustments/inventory-adjustments.service';
import { importApprovalRequests } from './import-approval-requests';
import { ImportEntryReversalAdapter } from '../accounting/import-entry-reversal.adapter';
import type { OpeningBalancesImportTarget } from './accounting/opening-balances.import-target';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunStockPreview } from './import-run-stock.preview';
import type { LocationsImportTarget } from './locations/locations.import-target';
import { InventoryAdjustmentsImportTarget } from './inventory-adjustments.import-target';

/**
 * Registers the stock target of the universal importer (u3-05, §5.3.2).
 * There is no legacy handler to wrap: the adapter calls the shared writer
 * `InventoryAdjustmentsService.createAdjustmentInTransaction` directly.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `InventoryAdjustmentsModule`, which exports the
 * service, and runs `prisma-singleton:audit`).
 */
@Injectable()
export class InventoryAdjustmentsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly adjustments: InventoryAdjustmentsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new InventoryAdjustmentsImportTarget(
        this.prisma,
        this.adjustments,
        new ImportEntryReversalAdapter(),
        new ImportRunStockPreview(this.prisma, this.registry),
        () => (this.registry.get('opening_balances') as unknown as OpeningBalancesImportTarget | undefined) ?? null,
        () => importApprovalRequests(this.moduleRef),
        () => (this.registry.get('locations') as unknown as LocationsImportTarget | undefined) ?? null,
      ),
    );
  }
}

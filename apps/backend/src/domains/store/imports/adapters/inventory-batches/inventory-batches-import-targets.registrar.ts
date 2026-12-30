import { Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { ImportEntryReversalAdapter } from '../../accounting/import-entry-reversal.adapter';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import type { OpeningBalancesImportTarget } from '../accounting/opening-balances.import-target';
import { importApprovalRequests } from '../import-approval-requests';
import { ImportRunStockPreview } from '../import-run-stock.preview';
import type { LocationsImportTarget } from '../locations/locations.import-target';
import { InventoryBatchesImportTarget } from './inventory-batches.import-target';

/**
 * Registers the batches of the initial stock (u6-08, §18.3), with the same
 * services as the stock target it extends. Provider of `ImportsModule`
 * (§16.3: the parent adds the line). Registering it shows nothing:
 * `inventory_batches` stays off until u6-31 takes it out of
 * `IMPORT_DEFERRED_KINDS`.
 */
@Injectable()
export class InventoryBatchesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly adjustments: InventoryAdjustmentsService,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new InventoryBatchesImportTarget(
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

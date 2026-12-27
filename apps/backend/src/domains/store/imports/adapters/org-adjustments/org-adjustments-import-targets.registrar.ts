import { Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { OperatingScopeService } from '@common/services/operating-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { importApprovalRequests } from '../import-approval-requests';
import { ImportEntryReversalAdapter } from '../../accounting/import-entry-reversal.adapter';
import { ImportStockEntryCheck } from '../../accounting/import-stock-entry.check';
import type { OpeningBalancesImportTarget } from '../accounting/opening-balances.import-target';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { OrgInventoryAdjustmentsImportTarget } from './org-inventory-adjustments.import-target';

/**
 * Registers the organization stock target (u3-19, §5.3.2). There is no legacy
 * handler to wrap: `OrgAdjustmentsService` opens its own transaction, so the
 * adapter calls the shared writer directly.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit; `InventoryAdjustmentsModule` is already imported and
 * `OperatingScopeService` comes from the global `PrismaModule`).
 */
@Injectable()
export class OrgAdjustmentsImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly adjustments: InventoryAdjustmentsService,
    private readonly operatingScope: OperatingScopeService,
    private readonly stockEntry: ImportStockEntryCheck,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new OrgInventoryAdjustmentsImportTarget(
        this.prisma,
        this.adjustments,
        this.operatingScope,
        this.stockEntry,
        new ImportEntryReversalAdapter(),
        () => (this.registry.get('opening_balances') as unknown as OpeningBalancesImportTarget | undefined) ?? null,
        () => importApprovalRequests(this.moduleRef),
      ),
    );
  }
}

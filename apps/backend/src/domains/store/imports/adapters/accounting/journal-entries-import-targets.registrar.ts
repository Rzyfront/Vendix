import { Injectable, type OnModuleInit } from '@nestjs/common';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ChartOfAccountsImportTarget } from './chart-of-accounts.import-target';
import { JournalEntriesImportTarget, type OrgStockReader } from './journal-entries.import-target';
import { OpeningBalancesImportTarget } from './opening-balances.import-target';

/**
 * Registers the historical entries target (u3-11). Provider of
 * `BulkImportModule`, next to the `journal_entries` handler of the previous
 * importer (§16.3: the parent adds the line when it integrates the unit and
 * runs `prisma-singleton:audit`).
 */
@Injectable()
export class JournalEntriesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly entries: JournalEntriesService,
    private readonly periods: FiscalPeriodsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly mappings: AccountMappingService,
    private readonly readiness: FiscalProcessReadinessService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new JournalEntriesImportTarget(
        this.prisma,
        this.entries,
        this.periods,
        this.fiscalScope,
        this.mappings,
        this.readiness,
        // Read when they are needed: another module may register them later.
        () => {
          const chart = this.registry.get('chart_of_accounts');
          return chart instanceof ChartOfAccountsImportTarget ? chart : null;
        },
        () => {
          const opening = this.registry.get('opening_balances');
          return opening instanceof OpeningBalancesImportTarget ? opening : null;
        },
        undefined,
        undefined,
        () => {
          const stock = this.registry.get('org_inventory_adjustments');
          return stock?.affectedStoreIds ? (stock as OrgStockReader) : null;
        },
      ),
    );
  }
}

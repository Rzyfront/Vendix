import { Injectable } from '@nestjs/common';

import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { ConsolidationReportSource } from '../../../store/accounting/consolidation/consolidated-reports.service';
import { OrgFinancialReportsService } from '../../reports/financial/org-financial-reports.service';
import { OrgAccountingScopeService } from '../org-accounting-scope.service';

/**
 * F9-R6: helpers of `organization/accounting/consolidation`.
 *  - `assertStore`: the store belongs to the organization (scoped lookup,
 *    no `withoutScope`); otherwise 404, never another organization's data.
 *  - `run`: runs a consolidation operation in the organization context, or
 *    under a proven store of the organization when one is asked for.
 *  - `reportSource`: the consolidated reports read the organization's own
 *    financial reports, which pass and respect `store_id` (F9-R8).
 */
@Injectable()
export class OrgConsolidationService {
  constructor(
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly orgScope: OrgAccountingScopeService,
    private readonly financialReports: OrgFinancialReportsService,
  ) {}

  async assertStore(store_id: number) {
    this.orgScope.requireOrgId();
    const store = Number.isInteger(store_id) && store_id > 0
      ? await this.orgPrisma.stores.findFirst({
          where: { id: store_id },
          select: { id: true, name: true },
        })
      : null;
    if (!store) {
      throw new VendixHttpException(
        ErrorCodes.ORG_STORE_001,
        'La tienda no pertenece a esta organización.',
      );
    }
    return store;
  }

  async run<T>(
    store_id_raw: string | number | undefined,
    callback: () => Promise<T>,
  ): Promise<T> {
    this.orgScope.requireOrgId();
    if (store_id_raw === undefined || store_id_raw === null || store_id_raw === '') {
      return callback();
    }
    const store = await this.assertStore(Number(store_id_raw));
    return this.orgScope.runWithStoreContext(store.id, callback);
  }

  reportSource(): ConsolidationReportSource {
    return {
      listStores: async () =>
        this.orgPrisma.stores.findMany({
          where: { is_active: true },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
      getTrialBalance: (q) => this.financialReports.getTrialBalance(q),
      getBalanceSheet: (q) => this.financialReports.getBalanceSheet(q),
      getIncomeStatement: (q) => this.financialReports.getIncomeStatement(q),
    };
  }
}

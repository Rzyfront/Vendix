import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '@common/responses/response.module';
// The store PayrollModule owns (and exports) the services the organization
// reuses; calculation is never duplicated.
import { PayrollModule as StorePayrollModule } from '../../store/payroll/payroll.module';
import { OrgStoreOperationsGate } from '../accounting/org-store-operations.gate';
import { OrgPayrollService } from './org-payroll.service';
import { OrgPayrollEmployeesController } from './org-payroll-employees.controller';
import { OrgPayrollRunsController } from './org-payroll-runs.controller';
import { OrgPayrollNoveltiesController } from './org-payroll-novelties.controller';
import { OrgPayrollSettlementsController } from './org-payroll-settlements.controller';

/**
 * F7b · T7.3: `/api/organization/payroll/{employees,runs,novelties,settlements}`
 * for ORG_ADMIN tokens (DomainScopeGuard). Delegates to the store payroll
 * services through `OrgPayrollService`.
 */
@Module({
  imports: [PrismaModule, ResponseModule, StorePayrollModule],
  controllers: [
    OrgPayrollEmployeesController,
    OrgPayrollRunsController,
    OrgPayrollNoveltiesController,
    OrgPayrollSettlementsController,
  ],
  providers: [OrgPayrollService, OrgStoreOperationsGate],
  exports: [OrgPayrollService],
})
export class OrgPayrollModule {}

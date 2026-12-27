import { Injectable, OnModuleInit } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PayrollRulesService } from '../../payroll/calculation/payroll-rules.service';
import { EmployeesBulkService } from '../../payroll/employees/employees-bulk.service';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { EmployeesImportTarget } from './employees.import-target';

/**
 * Registers the employees target of the universal importer (u3-06, §5.3.1,
 * §11 «Aprovisionamiento de accesos») over the writer of the legacy employees
 * handler, `EmployeesBulkService.uploadEmployees` (C1). The target calls the
 * writer directly — not the legacy handler — because only the writer takes
 * `provisioning: 'invite'` and returns the provisioning receipt.
 *
 * Provider of `BulkImportModule` (§16.3: it already imports `PayrollModule`,
 * which exports the writer and `PayrollRulesService`, and `ImportsModule`;
 * the parent adds the provider line when it integrates the unit and runs
 * `prisma-singleton:audit`).
 */
@Injectable()
export class EmployeesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly writer: EmployeesBulkService,
    private readonly payrollRules: PayrollRulesService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new EmployeesImportTarget(this.prisma, this.writer, async (year) => {
        const storeId =
          RequestContextService.asyncLocalStorage.getStore()?.store_id ?? null;
        const rules = await this.payrollRules.getRulesForYear(year, storeId);
        return rules.minimum_wage ?? null;
      }),
    );
  }
}

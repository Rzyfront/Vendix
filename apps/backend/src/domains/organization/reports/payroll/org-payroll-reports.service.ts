import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { importUndoneEmployeeIds } from '@common/utils/import-undone-employees.util';
import { RequestContextService } from '@common/context/request-context.service';
import {
  PAYROLL_REPORT_RUN_STATUSES,
  PayrollProvisionAmounts,
  addProvisions,
  buildProvisionRow,
  payrollDay,
  payrollFrequencyLabel,
  payrollPeriodLabel,
  payrollRunPeriodFilter,
  payrollStatusLabel,
} from '@common/reports/payroll-report.shared';

/**
 * Reportes de nómina fiscal para ORG_ADMIN.
 *
 * Réplica funcional de `PayrollReportsService` (store) pero usando
 * `OrganizationPrismaService`. Cuando fiscal_scope=ORGANIZATION permite lectura
 * consolidada; cuando fiscal_scope=STORE exige `store_id` para no mezclar
 * obligaciones fiscales de tiendas distintas.
 */
@Injectable()
export class OrgPayrollReportsService {
  private readonly logger = new Logger(OrgPayrollReportsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private requireOrgId(): number {
    const orgId = RequestContextService.getOrganizationId();
    if (!orgId) {
      throw new ForbiddenException('Organization context required');
    }
    return orgId;
  }

  private async resolveScope(
    store_id_filter?: number | null,
  ): Promise<{ organization_id: number; store_id: number | null }> {
    const organization_id = this.requireOrgId();
    const fiscalScope = await this.fiscalScope.requireFiscalScope(
      organization_id,
    );

    if (store_id_filter != null) {
      await this.orgPrisma.getScopedWhere({
        organization_id,
        store_id_filter,
      });
      return { organization_id, store_id: store_id_filter };
    }

    if (fiscalScope === 'STORE') {
      throw new BadRequestException(
        'store_id is required when fiscal_scope is STORE',
      );
    }

    return { organization_id, store_id: null };
  }

  private buildRunWhere(
    organization_id: number,
    store_id: number | null,
    date_from?: string,
    date_to?: string,
  ): Prisma.payroll_runsWhereInput {
    // The range applies to `period_end` (a run belongs to the month it closes),
    // so a 6-month range is the sum of its 6 valid runs.
    const where: Prisma.payroll_runsWhereInput = {
      organization_id,
      status: { in: [...PAYROLL_REPORT_RUN_STATUSES] },
      ...payrollRunPeriodFilter(date_from, date_to),
    };

    if (store_id != null) {
      where.store_id = store_id;
    }

    return where;
  }

  /**
   * Resumen de nómina: totales por corrida (period). Consolidado por la
   * organización; con `store_id` opcional filtra solo corridas de esa tienda.
   */
  async getPayrollSummary(params: {
    date_from?: string;
    date_to?: string;
    store_id?: number;
  }) {
    const { organization_id, store_id } = await this.resolveScope(
      params.store_id ?? null,
    );

    const where = this.buildRunWhere(
      organization_id,
      store_id,
      params.date_from,
      params.date_to,
    );

    const runs = await this.orgPrisma.payroll_runs.findMany({
      where,
      orderBy: { period_end: 'desc' },
      include: {
        store: { select: { id: true, name: true, slug: true } },
        _count: { select: { payroll_items: true } },
      },
    });

    return runs.map((run) => ({
      // Solo para el enlace «Ver nómina» de la pantalla; no se muestra ni se exporta.
      run_id: run.id,
      period: payrollPeriodLabel(run.period_start, run.period_end),
      payroll_number: run.payroll_number,
      frequency: run.frequency,
      frequency_label: payrollFrequencyLabel(run.frequency),
      status: run.status,
      status_label: payrollStatusLabel(run.status),
      send_status: run.send_status,
      store_id: run.store_id,
      store: run.store,
      total_earnings: Number(run.total_earnings),
      total_deductions: Number(run.total_deductions),
      employer_costs: Number(run.total_employer_costs),
      net_pay: Number(run.total_net_pay),
      employee_count: run._count.payroll_items,
      payment_date: payrollDay(run.payment_date),
    }));
  }

  /**
   * Detalle por empleado a nivel organización. El filtro `store_id` se aplica
   * a la corrida (`payroll_run.store_id`), no al empleado (employees no tiene
   * store_id en el schema).
   */
  async getPayrollByEmployee(params: {
    date_from?: string;
    date_to?: string;
    store_id?: number;
  }) {
    const { organization_id, store_id } = await this.resolveScope(
      params.store_id ?? null,
    );

    const runWhere = this.buildRunWhere(
      organization_id,
      store_id,
      params.date_from,
      params.date_to,
    );

    const items = await this.orgPrisma.payroll_items.findMany({
      where: { payroll_run: runWhere },
      include: {
        employee: {
          select: {
            first_name: true,
            last_name: true,
            position: true,
            department: true,
          },
        },
        payroll_run: {
          select: {
            payroll_number: true,
            period_start: true,
            period_end: true,
            store_id: true,
            store: { select: { id: true, name: true, slug: true } },
          },
        },
      },
      orderBy: { employee: { last_name: 'asc' } },
    });

    return items.map((item) => ({
      employee_name: `${item.employee.first_name} ${item.employee.last_name}`,
      position: item.employee.position || '—',
      department: item.employee.department || '—',
      payroll_period: payrollPeriodLabel(
        item.payroll_run.period_start,
        item.payroll_run.period_end,
      ),
      store_id: item.payroll_run.store_id,
      store: item.payroll_run.store,
      base_salary: Number(item.base_salary),
      worked_days: item.worked_days,
      earnings: Number(item.total_earnings),
      deductions: Number(item.total_deductions),
      net_pay: Number(item.net_pay),
    }));
  }

  /**
   * Provisiones laborales del rango por empleado: suma de las corridas
   * válidas. Con `store_id` (o fiscal STORE) solo corridas y empleados de esa
   * tienda.
   */
  async getPayrollProvisions(params: {
    date_from?: string;
    date_to?: string;
    store_id?: number;
  }) {
    const { organization_id, store_id } = await this.resolveScope(
      params.store_id ?? null,
    );

    const runWhere = this.buildRunWhere(
      organization_id,
      store_id,
      params.date_from,
      params.date_to,
    );

    // Provisions are the SUM of every valid run of the range, per employee.
    const items = await this.orgPrisma.payroll_items.findMany({
      where: { payroll_run: runWhere },
      select: { employee_id: true, provisions: true },
    });

    const provisionsByEmployee = new Map<number, PayrollProvisionAmounts>();
    for (const item of items) {
      provisionsByEmployee.set(
        item.employee_id,
        addProvisions(
          provisionsByEmployee.get(item.employee_id),
          item.provisions,
        ),
      );
    }

    // With a store (fiscal STORE or an explicit store filter) only the
    // employees assigned to that store: no foreign employees in $0.
    const storeFilter: Prisma.employeesWhereInput =
      store_id != null
        ? { employee_stores: { some: { store_id } } }
        : {};

    // Ni quien salió de su tienda al deshacer una importación, salvo que tenga nómina en el rango.
    const undone = await importUndoneEmployeeIds(this.orgPrisma.withoutScope(), organization_id);

    const employees = await this.orgPrisma.employees.findMany({
      where: {
        organization_id,
        ...storeFilter,
        OR: [
          { status: 'active', ...(undone.length ? { id: { notIn: undone } } : {}) },
          { id: { in: [...provisionsByEmployee.keys()] } },
        ],
      },
      select: {
        id: true,
        first_name: true,
        last_name: true,
        hire_date: true,
        base_salary: true,
      },
      orderBy: { last_name: 'asc' },
    });

    return employees.map((emp) =>
      buildProvisionRow(emp, provisionsByEmployee.get(emp.id)),
    );
  }
}

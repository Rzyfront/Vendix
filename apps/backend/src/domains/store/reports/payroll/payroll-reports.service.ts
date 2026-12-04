import { Injectable } from '@nestjs/common';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  COST_CENTER_KEYS,
  CostCenterKey,
  PAYROLL_REPORT_RUN_STATUSES,
  buildCostCenterRows,
  costCenterOf,
  PayrollProvisionAmounts,
  addProvisions,
  buildProvisionRow,
  payrollDay,
  payrollFrequencyLabel,
  payrollPeriodLabel,
  payrollRunPeriodFilter,
  payrollStatusLabel,
} from '../../../../common/reports/payroll-report.shared';

/**
 * Reportes de nómina de la tienda.
 *
 * - El rango se aplica a `period_end` de la corrida: 6 meses = suma de sus 6
 *   corridas válidas.
 * - Con `fiscal_scope` STORE solo cuentan las corridas y los empleados de la
 *   tienda en contexto (`payroll_runs.store_id`, `employee_stores`); con
 *   ORGANIZATION la nómina es una sola para toda la organización.
 */
@Injectable()
export class PayrollReportsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) throw new Error('No request context found');
    return context;
  }

  /** Alcance de la consulta: organización y, si el fiscal es STORE, la tienda. */
  private async resolveScope(): Promise<{
    organization_id: number;
    store_id: number | null;
  }> {
    const { organization_id, store_id } = this.getContext();
    if (!organization_id) {
      throw new VendixHttpException(
        ErrorCodes.ORG_CONTEXT_001,
        'No pudimos identificar tu organización. Vuelve a iniciar sesión e inténtalo de nuevo.',
      );
    }
    const scope = await this.fiscalScope.getFiscalScope(organization_id);
    if (scope !== 'STORE') return { organization_id, store_id: null };
    // Fail closed: a STORE fiscal scope without a store in context must never
    // fall back to the whole organization.
    if (!store_id) {
      throw new VendixHttpException(
        ErrorCodes.STORE_CONTEXT_001,
        'Abre los reportes de nómina desde una tienda: tu organización lleva la nómina por tienda.',
      );
    }
    return { organization_id, store_id };
  }

  private buildRunWhere(
    scope: { organization_id: number; store_id: number | null },
    dateFrom?: string,
    dateTo?: string,
  ) {
    return {
      organization_id: scope.organization_id,
      ...(scope.store_id ? { store_id: scope.store_id } : {}),
      status: { in: [...PAYROLL_REPORT_RUN_STATUSES] },
      ...payrollRunPeriodFilter(dateFrom, dateTo),
    };
  }

  /**
   * Reporte: Resumen de Nomina
   * Totales por periodo: devengados, deducciones, costos patronales, neto
   */
  async getPayrollSummary(dateFrom?: string, dateTo?: string) {
    const scope = await this.resolveScope();

    const runs = await this.prisma.payroll_runs.findMany({
      // F1 · T1.3 (R7): bajo ORGANIZATION, la tienda solo ve sus corridas.
      where: withStoreVisibility(
        this.buildRunWhere(scope, dateFrom, dateTo),
        'payroll_runs',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      orderBy: { period_end: 'desc' },
      include: {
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
      total_earnings: Number(run.total_earnings),
      total_deductions: Number(run.total_deductions),
      employer_costs: Number(run.total_employer_costs),
      net_pay: Number(run.total_net_pay),
      employee_count: run._count.payroll_items,
      payment_date: payrollDay(run.payment_date),
    }));
  }

  /**
   * Reporte: Nomina por Empleado
   * Detalle de cada empleado en el periodo seleccionado
   */
  async getPayrollByEmployee(dateFrom?: string, dateTo?: string) {
    const scope = await this.resolveScope();

    const items = await this.prisma.payroll_items.findMany({
      where: {
        payroll_run: this.buildRunWhere(scope, dateFrom, dateTo),
      },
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
          },
        },
      },
      orderBy: {
        employee: { last_name: 'asc' },
      },
    });

    return items.map((item) => ({
      employee_name: `${item.employee.first_name} ${item.employee.last_name}`,
      position: item.employee.position || '—',
      department: item.employee.department || '—',
      payroll_period: payrollPeriodLabel(
        item.payroll_run.period_start,
        item.payroll_run.period_end,
      ),
      base_salary: Number(item.base_salary),
      worked_days: item.worked_days,
      earnings: Number(item.total_earnings),
      deductions: Number(item.total_deductions),
      net_pay: Number(item.net_pay),
    }));
  }

  /**
   * Reporte: Provisiones Laborales
   * Cesantias, intereses, primas y vacaciones del rango por empleado: la suma
   * de las provisiones de todas las corridas válidas del rango.
   */
  async getPayrollProvisions(dateFrom?: string, dateTo?: string) {
    const scope = await this.resolveScope();

    const items = await this.prisma.payroll_items.findMany({
      where: { payroll_run: this.buildRunWhere(scope, dateFrom, dateTo) },
      select: { employee_id: true, provisions: true },
    });

    const provisionsByEmployee = new Map<number, PayrollProvisionAmounts>();
    for (const item of items) {
      provisionsByEmployee.set(
        item.employee_id,
        addProvisions(provisionsByEmployee.get(item.employee_id), item.provisions),
      );
    }

    // Con fiscal STORE solo empleados asignados a la tienda en contexto: ni
    // los de otra tienda ni sus filas en $0.
    const storeFilter = scope.store_id
      ? { employee_stores: { some: { store_id: scope.store_id } } }
      : {};

    const employees = await this.prisma.employees.findMany({
      where: {
        organization_id: scope.organization_id,
        ...storeFilter,
        OR: [
          { status: 'active' },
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
  /**
   * FV6 · TV6: Nómina por centro de costo. Los MISMOS ítems de
   * {@link getPayrollByEmployee} (mismo alcance, mismas corridas, mismo
   * rango por `period_end`) agrupados por el centro de costo del empleado
   * (`employees.cost_center`, el campo que usa la causación).
   */
  async getPayrollByCostCenter(dateFrom?: string, dateTo?: string) {
    const scope = await this.resolveScope();

    const items = await this.prisma.payroll_items.findMany({
      where: {
        payroll_run: this.buildRunWhere(scope, dateFrom, dateTo),
      },
      select: {
        employee_id: true,
        total_earnings: true,
        total_deductions: true,
        total_employer_costs: true,
        net_pay: true,
        employee: { select: { cost_center: true } },
      },
    });

    return buildCostCenterRows(
      items.map((item) => ({
        employee_id: item.employee_id,
        cost_center: item.employee?.cost_center,
        total_earnings: item.total_earnings,
        total_deductions: item.total_deductions,
        total_employer_costs: item.total_employer_costs,
        net_pay: item.net_pay,
      })),
    );
  }

  /**
   * FV6 · TV6: empleados activos por centro de costo, con el mismo alcance
   * de los reportes (con fiscal STORE, solo los asignados a la tienda).
   */
  async getCostCenterHeadcount(): Promise<
    Array<{ cost_center: CostCenterKey; active_employees: number }>
  > {
    const scope = await this.resolveScope();
    const storeFilter = scope.store_id
      ? { employee_stores: { some: { store_id: scope.store_id } } }
      : {};
    const employees = await this.prisma.employees.findMany({
      where: {
        organization_id: scope.organization_id,
        ...storeFilter,
        status: 'active',
      },
      select: { cost_center: true },
    });
    const counts = new Map<CostCenterKey, number>(
      COST_CENTER_KEYS.map((key) => [key, 0]),
    );
    for (const emp of employees) {
      const key = costCenterOf(emp.cost_center);
      counts.set(key, counts.get(key)! + 1);
    }
    return COST_CENTER_KEYS.map((key) => ({
      cost_center: key,
      active_employees: counts.get(key)!,
    }));
  }
}

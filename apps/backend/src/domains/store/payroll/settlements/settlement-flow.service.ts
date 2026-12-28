import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { withStoreVisibility } from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { PayrollRulesService } from '../calculation/payroll-rules.service';
import {
  SETTLEMENT_CALCULATION_VERSION,
  SettlementCalculationService,
} from './settlement-calculation.service';
import { SettlementCalculation } from './interfaces/settlement-calculation.interface';
import {
  monthsBefore,
  salaryPeriodFromPayrollItem,
} from './settlement-salary-base';
import {
  countLeaveDays,
  countVacationDaysTaken,
} from './settlement-vacation-days';
import {
  resolveSettlementExpenseDate,
  settlementExpenseDateOptions,
  settlementToday,
} from './settlement-expense-date';
import { SettlementsService } from './settlements.service';
import {
  MANUAL_ENTRY_NO_RETRY,
  closedMonthOfPendingEntry,
} from '../../accounting/auto-entries/closed-month-warning.util';
import { CreateSettlementDto } from './dto/create-settlement.dto';
import { ApproveSettlementDto } from './dto/approve-settlement.dto';

type SettlementStatus =
  | 'draft'
  | 'calculated'
  | 'approved'
  | 'paid'
  | 'cancelled';

const VALID_TRANSITIONS: Record<SettlementStatus, SettlementStatus[]> = {
  draft: ['calculated', 'cancelled'],
  calculated: ['approved', 'cancelled'],
  approved: ['paid', 'cancelled'],
  paid: [],
  cancelled: [],
};

/** Payroll runs whose figures are final enough to average a salary. */
const SETTLED_PAYROLL_STATUSES = [
  'approved',
  'sent',
  'accepted',
  'paid',
] as const;

/** A vacation counts as taken only when its payroll is settled. */
function isInSettledPayroll(novelty: {
  status: string;
  payroll_run: { status: string } | null;
}): boolean {
  return (
    novelty.status === 'applied' &&
    SETTLED_PAYROLL_STATUSES.some(
      (status) => status === novelty.payroll_run?.status,
    )
  );
}

const SETTLEMENT_DETAIL_INCLUDE = {
  employee: {
    select: {
      id: true,
      employee_code: true,
      first_name: true,
      last_name: true,
      document_type: true,
      document_number: true,
      position: true,
      department: true,
    },
  },
  approved_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  accounting_entry: true,
};

@Injectable()
export class SettlementFlowService {
  private readonly logger = new Logger(SettlementFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly calculation_service: SettlementCalculationService,
    private readonly settlements_service: SettlementsService,
    private readonly payroll_rules_service: PayrollRulesService,
    private readonly event_emitter: EventEmitter2,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async getSettlement(id: number) {
    const settlement = await this.prisma.payroll_settlements.findFirst({
      where: withStoreVisibility(
        { id },
        'payroll_settlements',
        await resolveStoreVisibilityContext(this.fiscalScope),
      ),
      include: SETTLEMENT_DETAIL_INCLUDE,
    });

    if (!settlement) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_FIND_001);
    }

    return settlement;
  }

  private validateTransition(
    current_status: string,
    target_status: SettlementStatus,
  ): void {
    const valid_targets =
      VALID_TRANSITIONS[current_status as SettlementStatus] || [];
    if (!valid_targets.includes(target_status)) {
      throw new VendixHttpException(
        ErrorCodes.SETTLEMENT_STATUS_001,
        `Invalid status transition: cannot change from '${current_status}' to '${target_status}'. ` +
          `Valid transitions from '${current_status}': [${valid_targets.join(', ') || 'none (terminal state)'}]`,
      );
    }
  }

  /**
   * Gathers what the calculation needs (rules of the year, vacation already
   * enjoyed, payrolls of the last year) and runs it. Creation and
   * recalculation share it, so both always liquidate the same way.
   */
  private async calculateFor(
    employee: {
      id: number;
      base_salary: unknown;
      salary_type: string;
      hire_date: Date;
      contract_type: string;
      contract_end_date: Date | null;
    },
    input: {
      termination_date: Date;
      termination_reason: string;
      store_id: number | null | undefined;
      pending_salary_days: number;
      /** Typed by the user; null = use the vacation recorded in payroll. */
      vacation_days_taken: number | null;
      /** Typed for this settlement; null = use the employee record. */
      contract_end_date: string | null;
    },
  ): Promise<SettlementCalculation> {
    const { termination_date } = input;
    // Checked here so recalculating with a corrected hire date is covered too.
    const day = (value: Date): string => value.toISOString().slice(0, 10);
    if (day(termination_date) < day(employee.hire_date)) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_002);
    }
    if (input.pending_salary_days < 0) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_003);
    }
    const rules = await this.payroll_rules_service.getRulesForYear(
      termination_date.getUTCFullYear(),
      input.store_id,
    );

    const [
      vacations,
      unpaid_leaves,
      payroll_items,
      published_legal_values,
      works_in_another_store,
    ] = await Promise.all([
      this.prisma.payroll_novelties.findMany({
        where: {
          employee_id: employee.id,
          novelty_type: 'vacation',
          status: { in: ['applied', 'pending'] },
          date_start: { gte: employee.hire_date, lte: termination_date },
        },
        select: {
          date_start: true,
          date_end: true,
          days: true,
          status: true,
          payroll_run: { select: { status: true } },
        },
      }),
      this.prisma.payroll_novelties.findMany({
        where: {
          employee_id: employee.id,
          novelty_type: 'leave_unpaid',
          status: { in: ['applied', 'pending'] },
          date_start: { gte: employee.hire_date, lte: termination_date },
        },
        select: { date_start: true, date_end: true, days: true },
      }),
      this.prisma.payroll_items.findMany({
        where: {
          employee_id: employee.id,
          payroll_run: {
            status: { in: [...SETTLED_PAYROLL_STATUSES] },
            period_end: { gte: monthsBefore(termination_date, 12) },
            period_start: { lte: termination_date },
          },
        },
        select: {
          base_salary: true,
          earnings: true,
          payroll_run: { select: { period_start: true, period_end: true } },
        },
      }),
      this.payroll_rules_service.getPublishedLegalValues(
        termination_date.getUTCFullYear(),
      ),
      this.worksInAnotherStore(employee.id, input.store_id),
    ]);

    // Calculating a payroll already marks its novelties as applied, but that
    // payroll can still be cancelled: only an approved one consumes the balance.
    const settled_vacations = vacations.filter(isInSettledPayroll);
    const calculation = this.calculation_service.calculateSettlement({
      base_salary: Number(employee.base_salary),
      salary_type: employee.salary_type,
      hire_date: employee.hire_date,
      termination_date,
      termination_reason: input.termination_reason,
      contract_type: employee.contract_type,
      rules,
      published_legal_values,
      pending_salary_days: input.pending_salary_days,
      vacation_days_taken:
        input.vacation_days_taken ?? countVacationDaysTaken(settled_vacations),
      vacation_days_confirmed: input.vacation_days_taken !== null,
      // Art. 64 CST: la indemnización de contrato a término fijo / obra-labor
      // necesita la fecha de fin de contrato para liquidar el tiempo faltante.
      contract_end_date: input.contract_end_date
        ? new Date(input.contract_end_date)
        : (employee.contract_end_date ?? undefined),
      salary_history: payroll_items.map(salaryPeriodFromPayrollItem),
    });

    if (
      input.vacation_days_taken === null &&
      settled_vacations.length < vacations.length
    ) {
      calculation.detail.warnings.push(
        'Hay vacaciones registradas que todavía no están en una nómina aprobada: no se restaron. Confirma si ya se disfrutaron.',
      );
    }

    // Typed days settle the vacation, never the pay earned in the other store.
    if (works_in_another_store) {
      calculation.detail.warnings.push(
        'El empleado está o estuvo asignado a otra tienda: el salario, las comisiones y las horas extra pagados allá pueden no estar en este cálculo. Compáralo con las nóminas de todas sus tiendas.' +
          (input.vacation_days_taken === null
            ? ' Las vacaciones registradas allá no se ven aquí ni se restaron: confirma los días disfrutados.'
            : ''),
      );
    }

    // Art. 53 CST allows the employer to discount them; it is not automatic.
    const unpaid_leave_days = countLeaveDays(unpaid_leaves, termination_date);
    if (unpaid_leave_days > 0) {
      calculation.detail.warnings.push(
        `Hay ${unpaid_leave_days.toLocaleString('es-CO')} días de licencia no remunerada registrados y no se descontaron del tiempo trabajado. El empleador puede descontarlos en vacaciones y cesantías (CST art. 53): revísalo con tu contador.`,
      );
    }

    // Already paid in payroll, so the whole rest is subtracted; the days after
    // the termination are the accountant's call, never a silent one.
    if (
      input.vacation_days_taken === null &&
      settled_vacations.some(
        (novelty: { date_end: Date | null }) =>
          novelty.date_end !== null && novelty.date_end > termination_date,
      )
    ) {
      calculation.detail.warnings.push(
        'Hay vacaciones de una nómina aprobada que terminan después del retiro: se restaron completas. Confirma si corresponde.',
      );
    }

    // Kept so a recalculation repeats what the user typed, and nothing else.
    calculation.detail.vacation_days_taken_input = input.vacation_days_taken;
    calculation.detail.contract_end_date = input.contract_end_date;
    return calculation;
  }

  /**
   * True when the employee is, or was, assigned to a store other than the one
   * settling. Unscoped on purpose: it only answers yes or no, and the figures
   * of the other store are never read.
   */
  private async worksInAnotherStore(
    employee_id: number,
    store_id: number | null | undefined,
  ): Promise<boolean> {
    // An organization request already reads the novelties of every store.
    if (store_id == null) return false;
    const other = await this.prisma.withoutScope().employee_stores.findFirst({
      where: { employee_id, store_id: { not: store_id } },
      select: { id: true },
    });
    return other !== null;
  }

  /**
   * Create and calculate a settlement for an employee.
   * The settlement is created in 'calculated' status directly.
   */
  async createAndCalculate(dto: CreateSettlementDto) {
    const context = this.getContext();

    // Validate employee exists and is active
    const employee = await this.prisma.employees.findFirst({
      where: { id: dto.employee_id },
    });

    if (!employee) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_001);
    }

    if (employee.status === 'terminated') {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_001);
    }

    if (employee.status !== 'active') {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_CALC_001);
    }

    // Check no active settlement exists for this employee
    const existing_settlement = await this.prisma.payroll_settlements.findFirst(
      {
        where: {
          employee_id: dto.employee_id,
          status: { in: ['draft', 'calculated', 'approved'] },
        },
      },
    );

    if (existing_settlement) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_CALC_002);
    }

    const termination_date = new Date(dto.termination_date);
    const calculation = await this.calculateFor(employee, {
      termination_date,
      termination_reason: dto.termination_reason,
      store_id: context.store_id,
      pending_salary_days: dto.pending_salary_days || 0,
      vacation_days_taken: dto.vacation_days_taken ?? null,
      contract_end_date: dto.contract_end_date ?? null,
    });
    const accounting_entity =
      await this.fiscalScope.resolveAccountingEntityForFiscal({
        organization_id: context.organization_id!,
        store_id: context.store_id ?? null,
      });

    // Generate settlement number
    const settlement_number =
      await this.settlements_service.generateSettlementNumber(
        accounting_entity.id,
      );

    // Create the settlement record
    const settlement = await this.prisma.payroll_settlements.create({
      data: {
        organization_id: context.organization_id,
        store_id: context.store_id || null,
        accounting_entity_id: accounting_entity.id,
        employee_id: dto.employee_id,
        settlement_number,
        status: 'calculated',
        termination_date,
        termination_reason: dto.termination_reason as any,
        hire_date: employee.hire_date,
        days_worked: calculation.days_worked,
        base_salary: new Prisma.Decimal(Number(employee.base_salary)),
        contract_type: employee.contract_type,
        severance: new Prisma.Decimal(calculation.severance),
        severance_interest: new Prisma.Decimal(calculation.severance_interest),
        bonus: new Prisma.Decimal(calculation.bonus),
        vacation: new Prisma.Decimal(calculation.vacation),
        pending_salary: new Prisma.Decimal(calculation.pending_salary),
        indemnification: new Prisma.Decimal(calculation.indemnification),
        health_deduction: new Prisma.Decimal(calculation.health_deduction),
        pension_deduction: new Prisma.Decimal(calculation.pension_deduction),
        other_deductions: new Prisma.Decimal(0),
        total_deductions: new Prisma.Decimal(calculation.total_deductions),
        gross_settlement: new Prisma.Decimal(calculation.gross_settlement),
        net_settlement: new Prisma.Decimal(calculation.net_settlement),
        calculation_detail: calculation.detail as any,
        notes: dto.notes || null,
        created_by_user_id: context.user_id,
      },
      include: SETTLEMENT_DETAIL_INCLUDE,
    });

    this.event_emitter.emit('settlement.calculated', {
      settlement_id: settlement.id,
      employee_id: dto.employee_id,
      net_settlement: calculation.net_settlement,
    });

    this.logger.log(
      `Settlement #${settlement.id} (${settlement_number}) created for employee #${dto.employee_id}: ` +
        `net=${calculation.net_settlement}`,
    );

    return settlement;
  }

  /** Avisa y espera a quien contabiliza. Si algo falla, la liquidación ya quedó. */
  private async announce(event: string, payload: object): Promise<void> {
    try {
      await this.event_emitter.emitAsync(event, payload);
    } catch (error) {
      this.logger.error(`A listener of ${event} failed: ${(error as Error).message}`);
    }
  }

  /** QUI-1419: el mes del asiento está cerrado y quedó en la bandeja. */
  private async withPendingEntryWarning<
    T extends { id: number; organization_id: number },
  >(settlement: T, source_type: string, state: 'aprobada' | 'pagada') {
    const closed_month = await closedMonthOfPendingEntry(
      this.prisma,
      {
        organization_id: settlement.organization_id,
        source_type,
        source_id: settlement.id,
      },
      'settlement.approved',
    );
    if (!closed_month) return settlement;
    return {
      ...settlement,
      accounting_warnings: [
        `La liquidación quedó ${state}, pero ${closed_month} está cerrado en Contabilidad y su asiento quedó pendiente. ` +
          `Si se puede, reabre ese mes y pídele a Vex, o a Soporte (en Ayuda) si no tienes Vex, que reintente los asientos pendientes de esta liquidación, o pide a tu contador que lo registre en un mes abierto. ${MANUAL_ENTRY_NO_RETRY}`,
      ],
    };
  }

  /** Libros donde queda la liquidación; no los crea si la tienda no los tiene. */
  private async booksOf(settlement: {
    organization_id: number;
    store_id: number | null;
    accounting_entity_id: number | null;
  }) {
    const { organization_id, store_id } = settlement;
    return {
      organization_id,
      accounting_entity_id:
        settlement.accounting_entity_id ??
        (await this.fiscalScope.findFiscalAccountingEntityId({
          organization_id,
          store_id,
        })),
    };
  }

  /** QUI-1454: fechas posibles del gasto y meses cerrados, para elegir al aprobar. */
  async getExpenseDateOptions(id: number) {
    const settlement = await this.getSettlement(id);
    const client = this.prisma.withoutScope();
    return settlementExpenseDateOptions(
      client,
      await this.booksOf(settlement),
      settlement.termination_date,
      await settlementToday(client, settlement.store_id, new Date()),
    );
  }

  /** QUI-1454: lo que eligió quien aprueba. Sin elección, nada cambia. */
  private async chosenExpenseDate(
    settlement: Awaited<ReturnType<SettlementFlowService['getSettlement']>>,
    dto?: ApproveSettlementDto,
  ) {
    if (!dto?.expense_month) {
      // Una fecha sin decir de qué opción es no se ignora en silencio.
      if (dto?.expense_date) {
        throw new VendixHttpException(ErrorCodes.SETTLEMENT_VALIDATE_005);
      }
      return null;
    }
    const client = this.prisma.withoutScope();
    return {
      expense_month: dto.expense_month,
      expense_date: await resolveSettlementExpenseDate(
        client,
        await this.booksOf(settlement),
        settlement.termination_date,
        { month: dto.expense_month, shown: dto.expense_date },
        await settlementToday(client, settlement.store_id, new Date()),
      ),
    };
  }

  /**
   * Approves only what is still calculated: with two approvals at once, the
   * saved choice is always the one of the entry.
   */
  private async updateCalculated(id: number, data: any) {
    try {
      return await this.prisma.payroll_settlements.update({
        where: { id, status: 'calculated' },
        data,
        include: SETTLEMENT_DETAIL_INCLUDE,
      });
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2025') throw error;
      throw new VendixHttpException(
        ErrorCodes.SETTLEMENT_STATUS_001,
        'La liquidación cambió mientras tanto. Recarga la página.',
      );
    }
  }

  /**
   * Approve a calculated settlement.
   * Transitions: calculated -> approved
   */
  async approve(id: number, dto?: ApproveSettlementDto) {
    const settlement = await this.getSettlement(id);
    const context = this.getContext();

    this.validateTransition(settlement.status, 'approved');

    // Amounts of a previous formula are wrong by law: recalculate first.
    if (
      (settlement.calculation_detail?.calculation_version ?? 1) <
      SETTLEMENT_CALCULATION_VERSION
    ) {
      throw new VendixHttpException(ErrorCodes.SETTLEMENT_STATUS_002);
    }

    const approved_at = new Date();
    const chosen = await this.chosenExpenseDate(settlement, dto);

    const update_data: any = {
      ...chosen,
      status: 'approved',
      approved_by_user_id: context.user_id,
      approved_at,
    };

    if (dto?.notes) {
      update_data.notes = dto.notes;
    }

    const updated = await this.updateCalculated(id, update_data);

    // QUI-1419: se espera el asiento para avisar si quedó pendiente por un mes cerrado.
    await this.announce('settlement.approved', {
      settlement_id: id,
      settlement_number: settlement.settlement_number,
      organization_id: settlement.organization_id,
      store_id: settlement.store_id,
      accounting_entity_id: settlement.accounting_entity_id,
      employee_id: settlement.employee_id,
      employee_name:
        `${settlement.employee?.first_name || ''} ${settlement.employee?.last_name || ''}`.trim(),
      // Conceptos devengados — necesarios para el asiento de causación (DR
      // gasto/provisiones / CR 2505) que se reconoce en este momento.
      severance: Number(settlement.severance),
      severance_interest: Number(settlement.severance_interest),
      bonus: Number(settlement.bonus),
      vacation: Number(settlement.vacation),
      pending_salary: Number(settlement.pending_salary),
      // Included in pending_salary; the accrual books it on its own account.
      pending_transport_subsidy: Number(
        settlement.calculation_detail?.pending_transport_subsidy ?? 0,
      ),
      indemnification: Number(settlement.indemnification),
      // Solo mueve la fecha del gasto; el pago queda el día en que se paga.
      expense_date: chosen?.expense_date,
      net_settlement: Number(settlement.net_settlement),
      approved_by: context.user_id,
      // Su asiento va ese día aunque se contabilice después.
      approved_at,
    });

    this.logger.log(`Settlement #${id} approved by user #${context.user_id}`);

    return this.withPendingEntryWarning(updated, 'settlement.approved', 'aprobada');
  }

  /**
   * Mark settlement as paid and terminate the employee.
   * Transitions: approved -> paid
   * This is done in a transaction to ensure both operations succeed.
   */
  async pay(id: number) {
    const settlement = await this.getSettlement(id);
    const context = this.getContext();

    this.validateTransition(settlement.status, 'paid');
    const paid_at = new Date();

    const updated = await this.prisma.$transaction(async (tx: any) => {
      // Update settlement status
      const updated_settlement = await tx.payroll_settlements.update({
        where: { id },
        data: {
          status: 'paid',
        },
        include: SETTLEMENT_DETAIL_INCLUDE,
      });

      // Terminate the employee
      await tx.employees.update({
        where: { id: settlement.employee_id },
        data: {
          status: 'terminated',
          termination_date: settlement.termination_date,
          termination_reason: settlement.termination_reason,
        },
      });

      return updated_settlement;
    });

    await this.announce('settlement.paid', {
      settlement_id: id,
      settlement_number: settlement.settlement_number,
      organization_id: settlement.organization_id,
      store_id: settlement.store_id,
      accounting_entity_id: settlement.accounting_entity_id,
      employee_id: settlement.employee_id,
      employee_name:
        `${settlement.employee?.first_name || ''} ${settlement.employee?.last_name || ''}`.trim(),
      severance: Number(settlement.severance),
      severance_interest: Number(settlement.severance_interest),
      bonus: Number(settlement.bonus),
      vacation: Number(settlement.vacation),
      pending_salary: Number(settlement.pending_salary),
      indemnification: Number(settlement.indemnification),
      health_deduction: Number(settlement.health_deduction),
      pension_deduction: Number(settlement.pension_deduction),
      net_settlement: Number(settlement.net_settlement),
      gross_settlement: Number(settlement.gross_settlement),
      user_id: context.user_id,
      // Su asiento va ese día aunque espere a la causación.
      paid_at,
    });

    this.logger.log(
      `Settlement #${id} paid. Employee #${settlement.employee_id} terminated.`,
    );

    return this.withPendingEntryWarning(updated, 'settlement.paid', 'pagada');
  }

  /**
   * Recalculate a settlement (only if draft or calculated).
   */
  async recalculate(id: number) {
    const settlement = await this.getSettlement(id);

    if (!['draft', 'calculated'].includes(settlement.status)) {
      throw new VendixHttpException(
        ErrorCodes.SETTLEMENT_STATUS_001,
        `Cannot recalculate settlement in '${settlement.status}' status. Only draft or calculated settlements can be recalculated.`,
      );
    }

    const employee = await this.prisma.employees.findFirst({
      where: { id: settlement.employee_id },
    });

    if (!employee) {
      throw new VendixHttpException(ErrorCodes.PAYROLL_FIND_001);
    }

    const previous_detail = settlement.calculation_detail;
    const calculation = await this.calculateFor(employee, {
      termination_date: settlement.termination_date,
      termination_reason: settlement.termination_reason,
      store_id: settlement.store_id,
      pending_salary_days: previous_detail?.pending_salary_days || 0,
      vacation_days_taken: previous_detail?.vacation_days_taken_input ?? null,
      contract_end_date: previous_detail?.contract_end_date ?? null,
    });

    const updated = await this.prisma.payroll_settlements.update({
      where: { id },
      data: {
        status: 'calculated',
        days_worked: calculation.days_worked,
        // The amounts follow the current record, so the data shown must too.
        hire_date: employee.hire_date,
        contract_type: employee.contract_type,
        base_salary: new Prisma.Decimal(Number(employee.base_salary)),
        severance: new Prisma.Decimal(calculation.severance),
        severance_interest: new Prisma.Decimal(calculation.severance_interest),
        bonus: new Prisma.Decimal(calculation.bonus),
        vacation: new Prisma.Decimal(calculation.vacation),
        pending_salary: new Prisma.Decimal(calculation.pending_salary),
        indemnification: new Prisma.Decimal(calculation.indemnification),
        health_deduction: new Prisma.Decimal(calculation.health_deduction),
        pension_deduction: new Prisma.Decimal(calculation.pension_deduction),
        total_deductions: new Prisma.Decimal(calculation.total_deductions),
        gross_settlement: new Prisma.Decimal(calculation.gross_settlement),
        net_settlement: new Prisma.Decimal(calculation.net_settlement),
        calculation_detail: calculation.detail as any,
      },
      include: SETTLEMENT_DETAIL_INCLUDE,
    });

    this.logger.log(
      `Settlement #${id} recalculated: net=${calculation.net_settlement}`,
    );

    return updated;
  }

  /**
   * Cancel a settlement.
   * Transitions: draft|calculated|approved -> cancelled
   */
  async cancel(id: number) {
    const settlement = await this.getSettlement(id);

    this.validateTransition(settlement.status, 'cancelled');

    const updated = await this.prisma.payroll_settlements.update({
      where: { id },
      data: {
        status: 'cancelled',
      },
      include: SETTLEMENT_DETAIL_INCLUDE,
    });
    // QUI-1419: los asientos que esperaban en la bandeja ya no corresponden, tampoco
    // el paso de sus prestaciones entre libros (lleva el id de la liquidación).
    if (settlement.status === 'approved') {
      await this.prisma.withoutScope().accounting_entry_failures.updateMany({
        where: {
          organization_id: settlement.organization_id,
          source_type: {
            in: [
              'settlement.approved',
              'settlement.carried_out',
              'settlement.carried_in',
            ],
          },
          source_id: id,
          resolved_at: null,
        },
        data: { resolved_at: new Date() },
      });
    }

    this.logger.log(`Settlement #${id} cancelled`);

    return updated;
  }

  /**
   * Get valid transitions for a given status.
   */
  getValidTransitions(current_status: string): SettlementStatus[] {
    return VALID_TRANSITIONS[current_status as SettlementStatus] || [];
  }
}

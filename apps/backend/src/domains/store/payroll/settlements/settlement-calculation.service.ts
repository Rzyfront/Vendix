import { Injectable } from '@nestjs/common';
import { PayrollRules } from '../calculation/interfaces/payroll-rules.interface';
import {
  commercialDaysInclusive,
  FSP_MIN_SMMLV,
  INTEGRAL_IBC_FACTOR,
} from '../calculation/colombian-rules';
import {
  SettlementCalculation,
  SettlementCalculationStep,
} from './interfaces/settlement-calculation.interface';
import {
  PublishedLegalValues,
  resolveSettlementLegalValues,
} from './settlement-legal-values';
import {
  averageSalary,
  monthsBefore,
  payrollCoverage,
  SalaryAverage,
  salaryChangedBeforeYear,
  salaryChangedWithin,
  SalaryPeriod,
  withinContract,
} from './settlement-salary-base';

/** Version stamped in `calculation_detail`; 1 = settlements without steps. */
export const SETTLEMENT_CALCULATION_VERSION = 2;

interface SettlementCalculationParams {
  base_salary: number;
  /** `integral` already includes cesantías, interest and prima (CST 132). */
  salary_type?: string;
  hire_date: Date;
  termination_date: Date;
  termination_reason: string;
  contract_type: string;
  rules: PayrollRules;
  /** Legal figures published for the termination year, when there are any. */
  published_legal_values?: PublishedLegalValues | null;
  pending_salary_days?: number;
  /**
   * Vacation days already ENJOYED but still unpaid (paid as salary, so they
   * are social-security base). Not the days to subtract: see
   * `vacation_days_taken`.
   */
  enjoyed_vacation_days?: number;
  /** Business days of vacation already enjoyed or paid during the contract. */
  vacation_days_taken?: number;
  /** True when the user typed those days, zero included. */
  vacation_days_confirmed?: boolean;
  contract_end_date?: Date;
  /** Payrolls of the last year, used when the salary varied. */
  salary_history?: SalaryPeriod[];
}

interface SalaryBase {
  amount: number;
  /** Payroll average behind the amount; null = last salary. */
  average: SalaryAverage | null;
  /**
   * Last-year average whose variable pay was added to the last salary because
   * no payroll of the settled period is approved yet; null = not needed.
   */
  variable_year: SalaryAverage | null;
  /**
   * Last fixed salary plus the same variable average, when only the variable
   * pay caused a different fixed salary to be averaged; null = no difference.
   */
  last_fixed_amount: number | null;
}

interface IndemnificationResult {
  amount: number;
  days: number;
  explanation: string;
  legal_basis: string;
}

const MONEY = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });
const MONEY_WITH_CENTS = new Intl.NumberFormat('es-CO', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
/** Whole pesos, or two decimals when there are cents (never a single one). */
const money = (value: number): string =>
  `$${(Math.round(value * 100) % 100 === 0 ? MONEY : MONEY_WITH_CENTS).format(value)}`;
const num = (value: number): string => MONEY.format(value);
const variablePay = (average: SalaryAverage | null): number =>
  (average?.commissions ?? 0) + (average?.overtime ?? 0);
const isPartial = (average: SalaryAverage | null): average is SalaryAverage =>
  average !== null && average.days_used < average.window_days;

@Injectable()
export class SettlementCalculationService {
  /**
   * Minimum indemnification for obra/labor contracts (Art. 64 CST):
   * the remaining time to finish the work, never below 15 days of salary.
   */
  private static readonly OBRA_LABOR_MIN_DAYS = 15;
  /** Vacation: 15 business days per year of service (Art. 186 CST). */
  private static readonly VACATION_DAYS_PER_YEAR = 15;
  /** From this salary on, the indemnification uses the lower table. */
  private static readonly HIGH_SALARY_SMMLV = 10;
  /** Minimum integral salary: 10 SMMLV + 30% (Art. 132 CST). */
  private static readonly INTEGRAL_MIN_SMMLV = 13;
  /**
   * Share of the cesantías salary from which the variable average of the last
   * twelve months is considered to differ from the one used.
   */
  private static readonly VARIABLE_GAP_NOTICE = 0.05;

  /**
   * Calculate full settlement for an employee based on Colombian labor law.
   * Pure: every amount comes with the operation that produced it.
   */
  calculateSettlement(
    params: SettlementCalculationParams,
  ): SettlementCalculation {
    const {
      base_salary,
      salary_type = 'ordinary',
      hire_date,
      termination_date,
      termination_reason,
      contract_type,
      rules,
      pending_salary_days = 0,
      enjoyed_vacation_days = 0,
      vacation_days_taken = 0,
      vacation_days_confirmed = false,
      contract_end_date,
    } = params;
    const salary_history = withinContract(
      params.salary_history ?? [],
      hire_date,
      termination_date,
    );

    const steps: SettlementCalculationStep[] = [];
    const warnings: string[] = [];
    const is_integral = salary_type === 'integral';
    const year = termination_date.getUTCFullYear();
    const legal = resolveSettlementLegalValues(
      year,
      rules,
      params.published_legal_values,
    );

    if (legal.unverified) {
      warnings.push(
        `Vendix no tiene cargado el decreto de salario mínimo y auxilio de transporte de ${year}. Se usó ${money(legal.minimum_wage)} y ${money(legal.transport_subsidy)}: hay que confirmarlos.`,
      );
    }

    const days_worked = this.calculateWorkedDays360(
      hire_date,
      termination_date,
    );

    // The current cesantías period starts after the last 31-Dec consignment
    // (Jan 1 of the termination year) or on the hire date when it is later:
    // earlier years were already consigned to the fund, never re-paid here.
    const year_start = new Date(Date.UTC(year, 0, 1));
    const severance_start = hire_date > year_start ? hire_date : year_start;
    const days_in_year = this.calculateWorkedDays360(
      severance_start,
      termination_date,
    );
    const semester_start = this.semesterStart(hire_date, termination_date);
    const days_in_semester = this.calculateWorkedDays360(
      semester_start,
      termination_date,
    );

    // ── Salary bases ──
    const one_year_ago = monthsBefore(termination_date, 12);
    const last_year_start = hire_date > one_year_ago ? hire_date : one_year_ago;
    const last_year = averageSalary(
      salary_history,
      last_year_start,
      termination_date,
      base_salary,
    );
    const severance_salary = this.averagedBase(
      salary_history,
      severance_start,
      termination_date,
      base_salary,
      // Art. 253 CST: a change older than three months keeps the last salary.
      monthsBefore(termination_date, 3),
      last_year,
    );
    const bonus_salary = this.averagedBase(
      salary_history,
      semester_start,
      termination_date,
      base_salary,
      semester_start,
      last_year,
    );
    // Vacation (Art. 192 CST): last salary plus the average of commissions;
    // overtime and mandatory-rest work are excluded, and so is the subsidy.
    const vacation_base = this.round(
      base_salary + (last_year?.commissions ?? 0),
    );
    // Indemnification: last salary plus the average of everything variable.
    const indemnification_base = this.round(
      base_salary + variablePay(last_year),
    );

    // A bonus of the only month in Vendix must not pass for a yearly average.
    const partial_average = [
      variablePay(last_year) > 0 ? last_year : null,
      ...(is_integral ? [] : [severance_salary.average, bonus_salary.average]),
    ].find(isPartial);
    if (partial_average) {
      warnings.push(
        `El promedio salarial usa solo ${num(partial_average.days_used)} de los ${num(partial_average.window_days)} días del período: los demás no tienen nómina aprobada en Vendix. Compáralo con lo pagado en esos días.`,
      );
    } else {
      // Fixed pay in the visible payrolls says nothing about the missing ones.
      const coverage = payrollCoverage(
        salary_history,
        last_year_start,
        termination_date,
      );
      if (coverage.covered_days < coverage.window_days) {
        // Integral salary has no cesantías or prima for a raise to lower.
        const raise_note = is_integral
          ? ''
          : ' Y si hubo un aumento reciente, las cesantías o la prima pueden ser menores.';
        warnings.push(
          `Solo ${num(coverage.covered_days)} de los ${num(coverage.window_days)} días del último año anteriores al mes de retiro tienen nómina aprobada en Vendix. Si en los demás hubo comisiones, horas extra u otros pagos variables, el valor real puede ser mayor.${raise_note}`,
        );
      }
    }

    // Half a month approved without variable pay, when the rest of the year had
    // it: the commissions usually come with the payroll that is still missing.
    if (!is_integral && variablePay(last_year) > 0) {
      const without_variable = [
        {
          name: 'Las cesantías se calcularon',
          start: severance_start,
          days: days_in_year,
        },
        {
          name: 'La prima se calculó',
          start: semester_start,
          days: days_in_semester,
        },
      ].filter(({ start, days }) => {
        const period = averageSalary(
          salary_history,
          start,
          termination_date,
          base_salary,
        );
        return (
          period !== null &&
          variablePay(period) === 0 &&
          period.payroll_days < Math.min(days, 30)
        );
      });
      for (const { name } of without_variable) {
        warnings.push(
          `${name} sin pagos variables: las nóminas aprobadas de su período no llegan a un mes y no los traen, aunque el último año promedia ${money(this.round(variablePay(last_year)))} al mes. Si el empleado ganó comisiones u horas extra en esos días, el valor real es mayor.`,
        );
      }
    }

    // Payroll has no "prima" novelty: one paid as a bonus would be averaged.
    const averaged_bonuses = this.round(last_year?.bonuses_total ?? 0);
    if (averaged_bonuses > 0) {
      warnings.push(
        `El promedio salarial incluye ${money(averaged_bonuses)} pagados como bonificación en la nómina. Confirma que son salario: la prima de servicios no lo es (CST art. 307) y no debe promediarse.`,
      );
    }

    const subsidy_limit =
      legal.minimum_wage * rules.transport_subsidy_threshold;
    const subsidyFor = (salary: number): number =>
      !is_integral && salary <= subsidy_limit ? legal.transport_subsidy : 0;

    const severance_subsidy = subsidyFor(severance_salary.amount);
    const severance_base = this.round(
      severance_salary.amount + severance_subsidy,
    );
    const bonus_subsidy = subsidyFor(bonus_salary.amount);
    const bonus_base = this.round(bonus_salary.amount + bonus_subsidy);

    // ── Cesantías, their interest and prima ──
    const severance = is_integral
      ? 0
      : this.round((severance_base * days_in_year) / 360);
    const severance_interest = this.round(
      (severance * rules.severance_interest_rate * days_in_year) / 360,
    );
    const bonus = is_integral
      ? 0
      : this.round((bonus_base * days_in_semester) / 360);

    if (is_integral) {
      const explanation =
        'No se paga aparte: el salario integral ya incluye cesantías, intereses y prima.';
      const legal_basis = 'CST art. 132';
      steps.push(
        { concept: 'severance', amount: 0, explanation, legal_basis },
        { concept: 'severance_interest', amount: 0, explanation, legal_basis },
        { concept: 'bonus', amount: 0, explanation, legal_basis },
      );
      const integral_minimum =
        legal.minimum_wage * SettlementCalculationService.INTEGRAL_MIN_SMMLV;
      if (base_salary < integral_minimum) {
        warnings.push(
          `El salario integral no puede ser menor a 13 salarios mínimos (${money(integral_minimum)} en ${year}). Revisa el tipo de salario en la ficha del empleado.`,
        );
      }
    } else {
      // The fixed salary is only averaged inside the settled year.
      if (
        salaryChangedBeforeYear(
          salary_history,
          monthsBefore(termination_date, 3),
          year_start,
          base_salary,
        )
      ) {
        warnings.push(
          `El salario cambió a finales de ${year - 1} y ese cambio no se promedió en las cesantías. Con el promedio del último año (CST art. 253) serían menores si subió, o mayores si bajó: revísalo con tu contador.`,
        );
      }
      // Which average rules for variable pay is the accountant's call, so the
      // amount stays and both figures are shown.
      const year_variable = this.round(variablePay(last_year));
      const used_variable = this.round(
        variablePay(severance_salary.average ?? severance_salary.variable_year),
      );
      if (
        Math.abs(year_variable - used_variable) >=
        severance_salary.amount *
          SettlementCalculationService.VARIABLE_GAP_NOTICE
      ) {
        warnings.push(
          `Las comisiones y horas extra promedian ${money(year_variable)} al mes en los últimos 12 meses, pero en las cesantías se usó ${money(used_variable)}, el promedio de este año. Confirma con tu contador cuál corresponde (CST art. 253): el valor puede cambiar.`,
        );
      }
      // Variable pay averages the whole salary (CST art. 253), so a small
      // overtime can lower the cesantías of someone who got a raise. The amount
      // stays and both figures are shown.
      if (severance_salary.last_fixed_amount !== null) {
        const last_fixed = severance_salary.last_fixed_amount;
        const with_last_fixed = this.round(
          (this.round(last_fixed + subsidyFor(last_fixed)) * days_in_year) /
            360,
        );
        warnings.push(
          `Como hubo horas extra o comisiones este año, en las cesantías el salario fijo también se promedió (CST art. 253): dieron ${money(severance)}. Con el último salario fijo más el promedio de esos pagos serían ${money(with_last_fixed)}. Confirma con tu contador cuál corresponde.`,
        );
      }
      // Apprentices and contractors are not paid a legal minimum wage.
      if (
        base_salary < legal.minimum_wage &&
        !['apprentice', 'service'].includes(contract_type)
      ) {
        warnings.push(
          `El salario de la ficha (${money(base_salary)}) es menor al salario mínimo (${money(legal.minimum_wage)}). Si trabaja jornada completa, corrige la ficha: el valor real es mayor.`,
        );
      }
      steps.push(
        {
          concept: 'severance',
          amount: severance,
          explanation: `(${this.describeBase(severance_salary, severance_subsidy)}) × ${days_in_year} días del año ÷ 360. Los años anteriores se suponen ya consignados en el fondo.${this.describeFallback(severance_salary, 'este año')}`,
          legal_basis: 'CST art. 249 y 253; Ley 1 de 1963 art. 7',
        },
        {
          concept: 'severance_interest',
          amount: severance_interest,
          explanation: `Cesantías ${money(severance)} × ${num(rules.severance_interest_rate * 100)} % × ${days_in_year} días ÷ 360`,
          legal_basis: 'Ley 50 de 1990 art. 99',
        },
        {
          concept: 'bonus',
          amount: bonus,
          explanation: `(${this.describeBase(bonus_salary, bonus_subsidy)}) × ${days_in_semester} días del semestre ÷ 360. Se supone que la prima de este semestre no se ha pagado.${this.describeFallback(bonus_salary, 'este semestre')}`,
          legal_basis: 'CST art. 306; Ley 1 de 1963 art. 7',
        },
      );
      // CST art. 306: prima is paid in June and December, maybe before this.
      if ([5, 11].includes(termination_date.getUTCMonth())) {
        warnings.push(
          `La prima de este semestre (${money(bonus)}) se sumó completa. Si ya se le pagó al empleado, ese valor está de más.`,
        );
      }
      // Ley 50 de 1990 art. 99: last year's cesantías are due by February 14.
      const consignment_deadline = new Date(Date.UTC(year, 1, 15));
      if (hire_date < year_start && termination_date < consignment_deadline) {
        warnings.push(
          `Las cesantías de ${year - 1} y sus intereses no están incluidos: se suponen ya pagados, pero el plazo para consignarlas en el fondo vence el 14 de febrero de ${year}. Si aún se deben, hay que pagárselos al empleado además de este valor.`,
        );
      }
    }

    // ── Vacation compensated in money ──
    const vacation_days_accrued =
      (days_worked * SettlementCalculationService.VACATION_DAYS_PER_YEAR) / 360;
    const vacation_days_pending = Math.max(
      vacation_days_accrued - vacation_days_taken,
      0,
    );
    const vacation = this.round((vacation_base / 30) * vacation_days_pending);
    steps.push({
      concept: 'vacation',
      amount: vacation,
      explanation: `${this.describeVariableBase(base_salary, vacation_base, last_year)} ÷ 30 × ${num(vacation_days_pending)} días pendientes (${num(vacation_days_accrued)} causados menos ${num(vacation_days_taken)} ya disfrutados). No lleva auxilio de transporte.`,
      legal_basis: 'CST art. 186, 189 y 192; Ley 995 de 2005',
    });
    if (vacation_days_taken > vacation_days_accrued) {
      warnings.push(
        `Hay más vacaciones disfrutadas (${num(vacation_days_taken)} días) que causadas (${num(vacation_days_accrued)}): no se pagan vacaciones y el exceso no se descuenta.`,
      );
    } else if (
      vacation_days_taken === 0 &&
      !vacation_days_confirmed &&
      days_worked > 360
    ) {
      warnings.push(
        'No hay vacaciones disfrutadas registradas, así que se pagan las de todo el contrato. Confirma si el empleado ya disfrutó días.',
      );
    } else if (
      // More than two years pending: the record may only be the latest rest.
      !vacation_days_confirmed &&
      vacation_days_pending >
        SettlementCalculationService.VACATION_DAYS_PER_YEAR * 2
    ) {
      warnings.push(
        `Solo hay ${num(vacation_days_taken)} días de vacaciones disfrutadas y se pagan ${num(vacation_days_pending)}, más de dos años. Confirma si el empleado disfrutó otros días que no están registrados en Vendix.`,
      );
    }

    // Vacaciones disfrutadas pendientes de pago: salary, so SS base.
    const vacation_enjoyed = this.round(
      (base_salary / 30) * enjoyed_vacation_days,
    );

    // ── Unpaid salary days, with the transport subsidy of those days ──
    const pending_wages = this.round((base_salary / 30) * pending_salary_days);
    const pending_subsidy = this.round(
      (subsidyFor(base_salary) / 30) * pending_salary_days,
    );
    const pending_salary = this.round(pending_wages + pending_subsidy);
    steps.push({
      concept: 'pending_salary',
      amount: pending_salary,
      explanation:
        pending_salary_days > 0
          ? `Salario ${money(base_salary)} ÷ 30 × ${num(pending_salary_days)} días` +
            (pending_subsidy > 0
              ? ` + auxilio de transporte ${money(legal.transport_subsidy)} ÷ 30 × ${num(pending_salary_days)} días`
              : '')
          : 'No se indicaron días de salario pendientes.',
      legal_basis: 'CST art. 65 y 127',
    });

    // ── Indemnification (Art. 64 CST) - only for without_just_cause ──
    const indemnification = this.calculateIndemnification({
      monthly_base: indemnification_base,
      base_salary,
      last_year,
      days_worked,
      termination_date,
      termination_reason,
      contract_type,
      minimum_wage: legal.minimum_wage,
      contract_end_date,
      warnings,
    });
    steps.push({
      concept: 'indemnification',
      amount: indemnification.amount,
      explanation: indemnification.explanation,
      legal_basis: indemnification.legal_basis,
    });

    const gross_settlement = this.round(
      severance +
        severance_interest +
        bonus +
        vacation +
        vacation_enjoyed +
        pending_salary +
        indemnification.amount,
    );

    // Health/pension (employee 4% + 4%) apply ONLY on the salary base: salary
    // worked and vacation enjoyed. Cesantias, their interest, prima, transport
    // subsidy, vacation compensated in money and indemnification are not.
    // Integral salary contributes on 70% (Art. 18 Ley 100 de 1993).
    const integral_factor = is_integral ? INTEGRAL_IBC_FACTOR : 1;
    const deductible_base = this.round(
      (pending_wages + vacation_enjoyed) * integral_factor,
    );
    const health_deduction = this.round(
      deductible_base * rules.health_employee_rate,
    );
    const pension_deduction = this.round(
      deductible_base * rules.pension_employee_rate,
    );
    const total_deductions = this.round(health_deduction + pension_deduction);
    const contribution_note = is_integral
      ? ' (70 % del salario integral pendiente)'
      : ' de salario pendiente, sin auxilio de transporte';
    steps.push(
      {
        concept: 'health_deduction',
        amount: health_deduction,
        explanation: `${num(rules.health_employee_rate * 100)} % × ${money(deductible_base)}${contribution_note}`,
        legal_basis: 'Ley 100 de 1993 art. 18 y 204',
      },
      {
        concept: 'pension_deduction',
        amount: pension_deduction,
        explanation: `${num(rules.pension_employee_rate * 100)} % × ${money(deductible_base)}${contribution_note}`,
        legal_basis: 'Ley 100 de 1993 art. 18 y 20',
      },
    );

    const net_settlement = this.round(gross_settlement - total_deductions);

    // ── What this settlement does not cover ──
    if (contract_type === 'service') {
      warnings.push(
        'El contrato es de prestación de servicios: por regla general no genera prestaciones, vacaciones ni indemnización. Confírmalo con tu contador.',
      );
    }
    if (contract_type === 'apprentice') {
      warnings.push(
        'Contrato de aprendizaje: las prestaciones corresponden a la fase práctica o a la formación dual, no a la fase lectiva (Ley 2466 de 2025 art. 21). Confirma la fase con tu contador.',
      );
    }
    // Commissions and overtime count too, not only the fixed salary.
    const highest_monthly_income = Math.max(
      indemnification_base,
      severance_salary.amount,
      bonus_salary.amount,
    );
    if (
      highest_monthly_income * integral_factor >=
      legal.minimum_wage * FSP_MIN_SMMLV
    ) {
      warnings.push(
        'No se descuentan retención en la fuente ni fondo de solidaridad pensional: por el nivel de ingresos pueden aplicar. Pide a tu contador que los calcule.',
      );
    }

    return {
      days_worked,
      days_in_semester,
      severance,
      severance_interest,
      bonus,
      vacation,
      vacation_enjoyed,
      pending_salary,
      indemnification: indemnification.amount,
      gross_settlement,
      health_deduction,
      pension_deduction,
      total_deductions,
      net_settlement,
      detail: {
        calculation_version: SETTLEMENT_CALCULATION_VERSION,
        base_salary,
        salary_type,
        hire_date: hire_date.toISOString(),
        termination_date: termination_date.toISOString(),
        termination_reason,
        contract_type,
        contract_end_date: null,
        days_in_year,
        days_in_semester,
        pending_salary_days,
        pending_transport_subsidy: pending_subsidy,
        enjoyed_vacation_days,
        vacation_days_taken_input: null,
        vacation_days_taken,
        vacation_days_accrued: this.round(vacation_days_accrued),
        vacation_days_pending: this.round(vacation_days_pending),
        minimum_wage: legal.minimum_wage,
        transport_subsidy: legal.transport_subsidy,
        legal_values_source: legal.source,
        severance_base: is_integral ? 0 : severance_base,
        bonus_base: is_integral ? 0 : bonus_base,
        vacation_base,
        indemnification_base,
        indemnification_days: this.round(indemnification.days),
        deductible_base,
        health_rate: rules.health_employee_rate,
        pension_rate: rules.pension_employee_rate,
        steps,
        warnings,
      },
    };
  }

  /**
   * Monthly salary for cesantías or prima: the last one, or the average of the
   * settled period when the salary is variable or changed since `change_since`.
   *
   * A period that starts in the month of the termination (January or July) has
   * no approved payroll yet: the variable pay of the last year is used then
   * (Art. 253 CST), instead of assuming there was none.
   */
  private averagedBase(
    history: SalaryPeriod[],
    period_start: Date,
    period_end: Date,
    base_salary: number,
    change_since: Date,
    last_year: SalaryAverage | null,
  ): SalaryBase {
    const average = averageSalary(
      history,
      period_start,
      period_end,
      base_salary,
    );
    if (!average) {
      const year_variable = variablePay(last_year);
      return {
        amount: this.round(base_salary + year_variable),
        average: null,
        variable_year: year_variable > 0 ? last_year : null,
        last_fixed_amount: null,
      };
    }

    const variable = variablePay(average);
    const changed = salaryChangedWithin(
      history,
      change_since > period_start ? change_since : period_start,
      period_end,
      base_salary,
    );
    if (variable <= 0 && !changed) {
      return {
        amount: base_salary,
        average: null,
        variable_year: null,
        last_fixed_amount: null,
      };
    }
    return {
      amount: this.round(average.fixed + variable),
      average,
      variable_year: null,
      last_fixed_amount:
        !changed && Math.abs(average.fixed - base_salary) >= 0.01
          ? this.round(base_salary + variable)
          : null,
    };
  }

  private describeBase(salary: SalaryBase, subsidy: number): string {
    if (salary.variable_year) {
      const variable = this.round(variablePay(salary.variable_year));
      return (
        this.describeVariable(
          this.round(salary.amount - variable),
          variable,
          salary.variable_year,
        ) + (subsidy > 0 ? ` + auxilio de transporte ${money(subsidy)}` : '')
      );
    }
    const label = isPartial(salary.average)
      ? `Salario promedio de ${num(salary.average.days_used)} de ${num(salary.average.window_days)} días`
      : salary.average
        ? 'Salario promedio'
        : 'Salario';
    return (
      `${label} ${money(salary.amount)}` +
      (subsidy > 0 ? ` + auxilio de transporte ${money(subsidy)}` : '')
    );
  }

  private describeFallback(salary: SalaryBase, period: string): string {
    return salary.variable_year
      ? ` No hay nómina aprobada de ${period}: se usó el pago variable del último año.`
      : '';
  }

  private describeVariable(
    base_salary: number,
    variable: number,
    average: SalaryAverage | null,
  ): string {
    const span = isPartial(average)
      ? `de ${num(average.days_used)} de ${num(average.window_days)} días`
      : 'del último año';
    return `Salario ${money(base_salary)} + promedio variable ${span} ${money(variable)}`;
  }

  private describeVariableBase(
    base_salary: number,
    base: number,
    average: SalaryAverage | null,
  ): string {
    const variable = this.round(base - base_salary);
    return variable > 0
      ? `(${this.describeVariable(base_salary, variable, average)})`
      : `Salario ${money(base_salary)}`;
  }

  /**
   * Calculate indemnification per Art. 64 CST.
   * Only applies when termination_reason is 'without_just_cause'. The formula
   * branches by contract_type (which comes from the employee record):
   * - fixed_term: wages for the remaining time until contract_end_date.
   * - obra_labor: wages for the remaining time to finish the work, min 15 days.
   * - indefinite: tiered day count based on tenure and salary bracket.
   * - apprentice / service: not subject to Art. 64 indemnification.
   */
  private calculateIndemnification(params: {
    monthly_base: number;
    base_salary: number;
    last_year: SalaryAverage | null;
    days_worked: number;
    termination_date: Date;
    termination_reason: string;
    contract_type: string;
    minimum_wage: number;
    contract_end_date?: Date;
    warnings: string[];
  }): IndemnificationResult {
    const { monthly_base, contract_type, contract_end_date, warnings } = params;
    const legal_basis = 'CST art. 64';
    const none = (explanation: string): IndemnificationResult => ({
      amount: 0,
      days: 0,
      explanation,
      legal_basis,
    });

    if (params.termination_reason !== 'without_just_cause') {
      return none('Solo aplica en el despido sin justa causa.');
    }

    const base = this.describeVariableBase(
      params.base_salary,
      monthly_base,
      params.last_year,
    );
    const pay = (days: number, how: string): IndemnificationResult => ({
      amount: this.round((monthly_base / 30) * days),
      days,
      explanation: `${base} ÷ 30 × ${num(days)} días (${how}). No lleva auxilio de transporte.`,
      legal_basis,
    });
    // Days left AFTER the termination date: that day was already worked.
    const remaining_days = contract_end_date
      ? Math.max(
          commercialDaysInclusive(params.termination_date, contract_end_date) -
            1,
          0,
        )
      : 0;

    switch (contract_type) {
      // Contrato a término fijo -> salarios del tiempo que falta para el fin.
      case 'fixed_term': {
        if (!contract_end_date) {
          warnings.push(
            'Falta la fecha de fin del contrato a término fijo: la indemnización quedó en $0.',
          );
          return none('Falta la fecha de fin del contrato en la ficha.');
        }
        if (remaining_days === 0) {
          // Leaving on the 30th of a contract that ends on the 31st.
          const ends_later = contract_end_date > params.termination_date;
          warnings.push(
            ends_later
              ? 'El contrato terminaba el día 31 y el retiro fue el 30: como el mes se cuenta de 30 días, no quedaron días por indemnizar y la indemnización quedó en $0. Confírmalo con tu contador.'
              : 'Según la fecha de fin del contrato, no quedaban días por indemnizar después del retiro: la indemnización quedó en $0. Revisa si el contrato se renovó.',
          );
          return none(
            'No quedaban días de contrato después de la fecha de retiro.',
          );
        }
        return pay(
          remaining_days,
          'tiempo que faltaba para terminar el contrato',
        );
      }

      // Obra o labor -> tiempo que falta para terminarla, mínimo 15 días.
      case 'obra_labor': {
        const minimum = SettlementCalculationService.OBRA_LABOR_MIN_DAYS;
        if (!contract_end_date) {
          warnings.push(
            `No hay fecha estimada de fin de la obra: se usó el mínimo legal de ${minimum} días de indemnización.`,
          );
        }
        return remaining_days > minimum
          ? pay(remaining_days, 'tiempo que faltaba para terminar la obra')
          : pay(minimum, 'mínimo legal para obra o labor');
      }

      // Contrato de aprendizaje y prestación de servicios: sin tabla propia.
      case 'apprentice':
      case 'service':
        return none('No se calcula para este tipo de contrato.');

      // Término indefinido: primer año + proporción por cada año siguiente.
      case 'indefinite':
      default: {
        const is_high_salary =
          monthly_base >=
          params.minimum_wage * SettlementCalculationService.HIGH_SALARY_SMMLV;
        const first_year_days = is_high_salary ? 20 : 30;
        const days_per_extra_year = is_high_salary ? 15 : 20;
        const extra_years = Math.max(params.days_worked / 360 - 1, 0);
        return pay(
          first_year_days + extra_years * days_per_extra_year,
          `${first_year_days} por el primer año` +
            (extra_years > 0
              ? ` + ${days_per_extra_year} × ${num(extra_years)} años siguientes`
              : ''),
        );
      }
    }
  }

  /**
   * First day of the current prima semester (Jan 1 or Jul 1), or the hire
   * date when the employee joined later.
   */
  private semesterStart(hire_date: Date, termination_date: Date): Date {
    const semester_start = new Date(
      Date.UTC(
        termination_date.getUTCFullYear(),
        termination_date.getUTCMonth() < 6 ? 0 : 6,
        1,
      ),
    );
    return hire_date > semester_start ? hire_date : semester_start;
  }

  /**
   * Calculate worked days between two dates using Colombian 30/360 standard.
   */
  private calculateWorkedDays360(start: Date, end: Date): number {
    return Math.max(commercialDaysInclusive(new Date(start), new Date(end)), 1);
  }

  private round(value: number): number {
    return Math.round(value * 100) / 100;
  }
}

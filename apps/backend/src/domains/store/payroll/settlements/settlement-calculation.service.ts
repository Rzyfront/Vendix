import { Injectable, Logger } from '@nestjs/common';
import { PayrollRules } from '../calculation/interfaces/payroll-rules.interface';
import { commercialDaysInclusive } from '../calculation/colombian-rules';
import { SettlementCalculation } from './interfaces/settlement-calculation.interface';

interface SettlementCalculationParams {
  base_salary: number;
  hire_date: Date;
  termination_date: Date;
  termination_reason: string;
  contract_type: string;
  rules: PayrollRules;
  pending_salary_days?: number;
  /**
   * Vacation days already ENJOYED (paid as salary, so they are social-security
   * base). Kept apart from the proportional vacation compensated in money.
   */
  enjoyed_vacation_days?: number;
  contract_end_date?: Date;
}

@Injectable()
export class SettlementCalculationService {
  private readonly logger = new Logger(SettlementCalculationService.name);

  /**
   * Minimum indemnification for obra/labor contracts (Art. 64 CST):
   * the remaining time to finish the work, never below 15 days of salary.
   */
  private static readonly OBRA_LABOR_MIN_DAYS = 15;

  /**
   * Calculate full settlement for an employee based on Colombian labor law.
   */
  calculateSettlement(
    params: SettlementCalculationParams,
  ): SettlementCalculation {
    const {
      base_salary,
      hire_date,
      termination_date,
      termination_reason,
      contract_type,
      rules,
      pending_salary_days = 0,
      enjoyed_vacation_days = 0,
      contract_end_date,
    } = params;

    const days_worked = this.calculateWorkedDays360(
      hire_date,
      termination_date,
    );

    // Cesantias = (salario x dias del periodo vigente) / 360.
    // The current period starts after the last 31-Dec consignment (Jan 1 of
    // the termination year) or on the hire date when it is later: earlier
    // years were already consigned to the fund, never re-paid here.
    const year_start = new Date(
      Date.UTC(termination_date.getUTCFullYear(), 0, 1),
    );
    const severance_start = hire_date > year_start ? hire_date : year_start;
    const days_in_year = this.calculateWorkedDays360(
      severance_start,
      termination_date,
    );
    const severance = this.round((base_salary * days_in_year) / 360);

    // Intereses de cesantias = (cesantias x dias x 12%) / 360, over the same
    // period as the cesantias.
    const severance_interest = this.round(
      (severance * rules.severance_interest_rate * days_in_year) / 360,
    );

    // Prima proporcional = (salario x dias_semestre) / 360
    // dias_semestre = days from Jan 1 or Jul 1 to termination_date
    const days_in_semester = this.calculateDaysInSemester(
      hire_date,
      termination_date,
    );
    const bonus = this.round((base_salary * days_in_semester) / 360);

    // Vacaciones compensadas en dinero = (salario_base x dias_trabajados) / 720
    const vacation = this.round((base_salary * days_worked) / 720);

    // Vacaciones disfrutadas pendientes de pago: salary, so SS base.
    const vacation_enjoyed = this.round(
      (base_salary / 30) * enjoyed_vacation_days,
    );

    // Pending salary = (salario / 30) x pending_salary_days
    const pending_salary = this.round((base_salary / 30) * pending_salary_days);

    // Indemnification (Art. 64 CST) - only for without_just_cause
    const indemnification = this.calculateIndemnification(
      base_salary,
      hire_date,
      termination_date,
      termination_reason,
      contract_type,
      rules,
      contract_end_date,
    );

    const gross_settlement = this.round(
      severance +
        severance_interest +
        bonus +
        vacation +
        vacation_enjoyed +
        pending_salary +
        indemnification,
    );

    // Health/pension (employee 4% + 4%) apply ONLY on the salary base: salary
    // worked and vacation enjoyed. Cesantias, their interest, prima,
    // vacation compensated in money and indemnification are not salary.
    const deductible_base = this.round(pending_salary + vacation_enjoyed);
    const health_deduction = this.round(
      deductible_base * rules.health_employee_rate,
    );
    const pension_deduction = this.round(
      deductible_base * rules.pension_employee_rate,
    );
    const total_deductions = this.round(health_deduction + pension_deduction);

    const net_settlement = this.round(gross_settlement - total_deductions);

    return {
      days_worked,
      days_in_semester,
      severance,
      severance_interest,
      bonus,
      vacation,
      vacation_enjoyed,
      pending_salary,
      indemnification,
      gross_settlement,
      health_deduction,
      pension_deduction,
      total_deductions,
      net_settlement,
      detail: {
        base_salary,
        hire_date: hire_date.toISOString(),
        termination_date: termination_date.toISOString(),
        termination_reason,
        contract_type,
        days_in_year,
        days_in_semester,
        pending_salary_days,
        enjoyed_vacation_days,
        deductible_base,
        health_rate: rules.health_employee_rate,
        pension_rate: rules.pension_employee_rate,
      },
    };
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
  private calculateIndemnification(
    base_salary: number,
    hire_date: Date,
    termination_date: Date,
    termination_reason: string,
    contract_type: string,
    rules: PayrollRules,
    contract_end_date?: Date,
  ): number {
    if (termination_reason !== 'without_just_cause') {
      return 0;
    }

    const daily_salary = base_salary / 30;

    switch (contract_type) {
      // Art. 64 CST inc. 1: contrato a término fijo -> salarios del tiempo
      // faltante entre la fecha de terminación y la fecha de fin de contrato.
      case 'fixed_term': {
        if (!contract_end_date) {
          this.logger.warn(
            'Indemnización de contrato a término fijo sin contract_end_date: ' +
              'no se puede calcular el tiempo faltante (Art. 64 CST inc. 1). ' +
              'Se retorna 0; requiere revisión manual de la fecha de fin de contrato.',
          );
          return 0;
        }
        const remaining_days = this.calculateWorkedDays360(
          termination_date,
          contract_end_date,
        );
        return this.round(daily_salary * remaining_days);
      }

      // Art. 64 CST: contrato por obra o labor -> salarios del tiempo faltante
      // para terminar la obra, nunca inferior a 15 días.
      case 'obra_labor': {
        let remaining_days = SettlementCalculationService.OBRA_LABOR_MIN_DAYS;
        if (contract_end_date) {
          remaining_days = Math.max(
            this.calculateWorkedDays360(termination_date, contract_end_date),
            SettlementCalculationService.OBRA_LABOR_MIN_DAYS,
          );
        } else {
          this.logger.warn(
            'Indemnización de contrato por obra/labor sin fecha estimada de ' +
              'terminación de la obra: se aplica el mínimo legal de ' +
              `${SettlementCalculationService.OBRA_LABOR_MIN_DAYS} días (Art. 64 CST).`,
          );
        }
        return this.round(daily_salary * remaining_days);
      }

      // Contrato de aprendizaje y prestación de servicios: no generan
      // indemnización por Art. 64 CST.
      case 'apprentice':
      case 'service':
        return 0;

      // Art. 64 CST inc. 4: contrato a término indefinido (comportamiento base).
      case 'indefinite':
      default:
        return this.calculateIndefiniteIndemnification(
          base_salary,
          hire_date,
          termination_date,
          daily_salary,
          rules,
        );
    }
  }

  /**
   * Indemnification for an indefinite-term contract (Art. 64 CST inc. 4).
   * <= 10 SMLMV: 30 days first year + 20 days per additional year.
   * >  10 SMLMV: 20 days first year + 15 days per additional year.
   */
  private calculateIndefiniteIndemnification(
    base_salary: number,
    hire_date: Date,
    termination_date: Date,
    daily_salary: number,
    rules: PayrollRules,
  ): number {
    const total_days_worked = this.calculateWorkedDays360(
      hire_date,
      termination_date,
    );
    const years_worked = total_days_worked / 360;
    const is_high_salary = base_salary > rules.minimum_wage * 10;

    if (is_high_salary) {
      // > 10 SMLMV: 20 days first year + 15 days per additional year
      const first_year_days = 20;
      const additional_years = Math.max(years_worked - 1, 0);
      const additional_days = Math.ceil(additional_years) * 15;
      return this.round(daily_salary * (first_year_days + additional_days));
    }

    // <= 10 SMLMV: 30 days first year + 20 days per additional year
    const first_year_days = 30;
    const additional_years = Math.max(years_worked - 1, 0);
    const additional_days = Math.ceil(additional_years) * 20;
    return this.round(daily_salary * (first_year_days + additional_days));
  }

  /**
   * Calculate days in current semester for bonus (prima) calculation.
   * Semester 1: Jan 1 - Jun 30, Semester 2: Jul 1 - Dec 31.
   * If employee was hired mid-semester, use hire_date as start.
   */
  private calculateDaysInSemester(
    hire_date: Date,
    termination_date: Date,
  ): number {
    const month = termination_date.getUTCMonth();
    const year = termination_date.getUTCFullYear();
    const semester_start =
      month < 6
        ? new Date(Date.UTC(year, 0, 1)) // Jan 1
        : new Date(Date.UTC(year, 6, 1)); // Jul 1

    const effective_start =
      hire_date > semester_start ? hire_date : semester_start;
    return this.calculateWorkedDays360(effective_start, termination_date);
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

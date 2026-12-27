import type { PayrollTestDocument } from '../providers/dian-payroll/dian-payroll.provider';

const pad = (value: number) => String(value).padStart(2, '0');

/** Not a number any person has: cédulas do not reach this range. */
const FICTIONAL_DOCUMENT_BASE = 9_999_990_000;

/**
 * Payment of a FICTIONAL employee for the previous month, invented here: no
 * employee, contract or payroll of the store is ever read.
 */
export function buildFictionalPayroll(
  employee: number,
  options: { today: string; location: PayrollTestLocation; correction?: boolean },
): PayrollTestDocument['data'] {
  const [year, month] = options.today.split('-').map(Number);
  const previous = new Date(Date.UTC(year, month - 2, 1));
  const y = previous.getUTCFullYear();
  const m = previous.getUTCMonth() + 1;
  const last_day = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const settlement_end = `${y}-${pad(m)}-${pad(last_day)}`;

  const salary = 4_000_000 + (employee % 50) * 100_000;
  const contribution = salary * 0.04;

  return {
    settlement_start: `${y}-${pad(m)}-01`,
    settlement_end,
    payroll_period: '5',
    notes: 'Documento de prueba con datos ficticios',
    worker: {
      worker_type: '01',
      sub_type: '00',
      high_risk_pension: false,
      document_type: '13',
      document_number: String(FICTIONAL_DOCUMENT_BASE + employee),
      first_name: 'Empleado',
      other_names: 'Ficticio',
      last_name: 'Prueba',
      second_last_name: 'Vendix',
      work_country: 'CO',
      work_department: options.location.department,
      work_city: options.location.city,
      work_address: options.location.address,
      integral_salary: false,
      contract_type: '2',
      salary,
      employee_code: `PRUEBA${employee}`,
      hire_date: `${y - 1}-01-01`,
    },
    payment: { form: '1', method: '10', payment_dates: [settlement_end] },
    earnings: {
      worked_days: 30,
      base_salary: salary,
      // What a replacement note corrects: a commission that was left out.
      ...(options.correction && { commissions: 50_000 }),
    },
    deductions: {
      health_pct: 4,
      health_amount: contribution,
      pension_pct: 4,
      pension_amount: contribution,
    },
  };
}

export interface PayrollTestLocation {
  department: string;
  city: string;
  address: string;
}

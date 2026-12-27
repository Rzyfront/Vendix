export type InstallmentFrequency = 'weekly' | 'biweekly' | 'monthly';

export interface InstallmentPreview {
  amount: number;
  /** `YYYY-MM-DD`. */
  due_date: string;
}

export interface InstallmentPreviewParams {
  /** Saldo a financiar (total menos el pago inicial). */
  total: number;
  count: number;
  frequency: InstallmentFrequency;
  /** `YYYY-MM-DD`. */
  firstDate: string;
  /** Tal como se escribe: 24 o 0.24 significan 24 % anual. */
  interestRate: number;
  interestType: 'simple' | 'compound';
}

const PERIODS_PER_YEAR: Record<InstallmentFrequency, number> = {
  weekly: 52,
  biweekly: 26,
  monthly: 12,
};

/**
 * Espejo de `calculateSchedule` del servidor
 * (`apps/backend/src/domains/store/orders/utils/installment-schedule-calculator.ts`),
 * que es quien guarda las cuotas: mismas fechas y mismo redondeo. Si cambia una
 * regla allá, cambia aquí; los specs de ambos lados comparten los casos.
 */
export function previewInstallments(params: InstallmentPreviewParams): InstallmentPreview[] {
  const { total, count, frequency, firstDate, interestRate, interestType } = params;
  const annualRate = interestRate > 1 ? interestRate / 100 : interestRate;
  const periodicRate = annualRate / PERIODS_PER_YEAR[frequency];

  let scheduleTotal = total;
  if (annualRate > 0) {
    scheduleTotal =
      interestType === 'compound'
        ? Math.round(total * Math.pow(1 + periodicRate, count) * 100) / 100
        : total + Math.round(total * periodicRate * count * 100) / 100;
  }

  // Cuotas iguales hacia abajo al centavo; la última absorbe la diferencia.
  const base = Math.floor((scheduleTotal / count) * 100) / 100;
  let remaining = scheduleTotal;
  return Array.from({ length: count }, (_, i) => {
    const amount = i === count - 1 ? Math.round(remaining * 100) / 100 : base;
    remaining = Math.round((remaining - amount) * 100) / 100;
    return { amount, due_date: addPeriods(firstDate, frequency, i) };
  });
}

/**
 * Semanal +7 días, quincenal +15 días, mensual por mes calendario. Un día que
 * no existe en el mes pasa al siguiente (31-ene → 3-mar), igual que en el
 * servidor. En UTC, como el servidor: la fecha no depende del equipo.
 */
function addPeriods(firstDate: string, frequency: InstallmentFrequency, periods: number): string {
  const date = new Date(`${firstDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '';
  if (frequency === 'monthly') date.setUTCMonth(date.getUTCMonth() + periods);
  else date.setUTCDate(date.getUTCDate() + (frequency === 'weekly' ? 7 : 15) * periods);
  return date.toISOString().slice(0, 10);
}

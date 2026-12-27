import { FiscalPeriod } from '../../../interfaces/accounting.interface';

type PeriodRange = Pick<FiscalPeriod, 'id' | 'start_date' | 'end_date'>;

/**
 * Período vigente en `today` (`YYYY-MM-DD`, día de la tienda). Si se cruzan
 * varios (año y mes), gana el que empezó más tarde. Si ninguno cubre el día,
 * el último que ya empezó y, si todos son futuros, el primero por venir.
 */
export function currentFiscalPeriod<T extends PeriodRange>(
  periods: readonly T[],
  today: string,
): T | null {
  const day = (value: string) => value.slice(0, 10);
  const latestFirst = [...periods].sort((a, b) =>
    day(b.start_date).localeCompare(day(a.start_date)),
  );
  const started = latestFirst.filter((p) => day(p.start_date) <= today);
  return (
    started.find((p) => day(p.end_date) >= today) ?? started[0] ?? latestFirst.at(-1) ?? null
  );
}

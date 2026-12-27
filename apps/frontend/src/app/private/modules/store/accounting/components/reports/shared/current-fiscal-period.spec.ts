import { currentFiscalPeriod } from './current-fiscal-period';

describe('currentFiscalPeriod', () => {
  const period = (id: number, start_date: string, end_date: string) => ({
    id,
    start_date: `${start_date}T00:00:00.000Z`,
    end_date: `${end_date}T00:00:00.000Z`,
  });
  const year = period(1, '2026-01-01', '2026-12-31');
  const november = period(2, '2026-11-01', '2026-11-30');
  const december = period(3, '2026-12-01', '2026-12-31');

  it('elige el que cubre el día, también en su primer y último día', () => {
    expect(currentFiscalPeriod([december, november], '2026-12-01')?.id).toBe(3);
    expect(currentFiscalPeriod([december, november], '2026-11-30')?.id).toBe(2);
  });

  it('entre el año y el mes, elige el mes', () => {
    expect(currentFiscalPeriod([year, december], '2026-12-25')?.id).toBe(3);
  });

  it('si ninguno cubre el día, el último que ya empezó; si no, el primero por venir', () => {
    expect(currentFiscalPeriod([november, december], '2027-02-10')?.id).toBe(3);
    expect(currentFiscalPeriod([december, november], '2026-10-10')?.id).toBe(2);
  });

  it('sin períodos no hay vigente', () => {
    expect(currentFiscalPeriod([], '2026-12-25')).toBeNull();
  });
});

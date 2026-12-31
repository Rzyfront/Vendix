import { PeriodPlanner, periodName, periodOrigin, periodOriginRef, type PeriodLine } from './import-periods.rules';

/** «date debit credit» of a voucher. */
const line = (key: string, date: string | null, debit: number, credit = 0): PeriodLine => ({
  key,
  date,
  debit: BigInt(Math.round(debit * 100)),
  credit: BigInt(Math.round(credit * 100)),
  total: false,
});
const entry = (key: string, date: string, amount: number, rows = 2): PeriodLine[] => {
  const half = rows - 1;
  return [...Array.from({ length: half }, (_, i) => line(key, date, i ? 1 : amount - (half - 1))), line(key, date, 0, amount)];
};
const planOf = (lines: readonly PeriodLine[], max: number) => {
  const planner = new PeriodPlanner();
  lines.forEach((l) => planner.add(l));
  const planned = planner.plan(max);
  if (!planned.ok) throw new Error((planned as { reason: string }).reason);
  return planned.plan;
};

/**
 * Como contador, quiero que los asientos de varios años se repartan por mes y
 * en orden sin partir un comprobante, para que cada parte cuadre como el libro.
 */
describe('reparto de asientos por año y mes (§18.2, u6-12)', () => {
  it('junta meses seguidos del mismo año hasta el tope, en orden, y nunca dos años', () => {
    const lines = ['2023-11', '2023-12', '2024-01', '2024-02', '2024-03'].flatMap((month, i) => entry(`v${i}`, `${month}-10`, 100, 4));
    const { parts, years, total } = planOf([...lines].reverse(), 8);
    expect(parts.map(({ part, from, to, rows }) => [part, from, to, rows])).toEqual([
      [1, '2023-11', '2023-12', 8],
      [2, '2024-01', '2024-02', 8],
      [3, '2024-03', '2024-03', 4],
    ]);
    expect(years).toEqual([
      { year: '2023', rows: 8, debit: '200.00', credit: '200.00' },
      { year: '2024', rows: 12, debit: '300.00', credit: '300.00' },
    ]);
    expect(total).toEqual({ rows: 20, debit: '500.00', credit: '500.00' });
  });

  it('una fila de total sin fecha no abre una parte: va con la última que tiene campo', () => {
    const total = { ...line('fila-99', null, 50, 50), total: true };
    const lines = [...entry('a', '2023-01-10', 10, 4), ...entry('b', '2024-01-10', 10, 3), total];
    const plan = planOf(lines, 4);
    expect(plan.parts.map((p) => [p.from, p.rows, p.debit])).toEqual([['2023-01', 4, '10.00'], ['2024-01', 4, '10.00']]);
    expect(plan.partOf(total)).toBe(2);
    expect(plan.total).toEqual({ rows: 8, debit: '20.00', credit: '20.00' });
    // The last one is full: with the one before.
    expect(planOf([...entry('a', '2023-01-10', 10, 3), ...entry('b', '2024-01-10', 10, 4), total], 4).partOf(total)).toBe(1);
    // A line of an entry without a date is not a total: it is told first.
    expect(planOf([...lines, line('x', null, 5)], 4).parts[0].from).toBeNull();
  });

  it('un comprobante en el borde del mes no se parte: va entero al mes de su primera fecha', () => {
    // It only balances whole: 31 of January against 1 of February.
    const edge = [line('ce-9', '2024-01-31', 500), line('ce-9', '2024-02-01', 0, 500)];
    const plan = planOf([...entry('ce-8', '2024-01-05', 10, 3), ...edge, ...entry('ce-10', '2024-02-02', 10, 3)], 5);
    expect(edge.map((l) => plan.partOf(l))).toEqual([1, 1]);
    expect(plan.parts.map((p) => [p.rows, p.debit, p.credit])).toEqual([
      [5, '510.00', '510.00'],
      [3, '10.00', '10.00'],
    ]);
  });

  it('un número que vuelve a empezar cada mes o cada año es un asiento en cada fecha', () => {
    const lines = [...entry('1', '2023-01-31', 10), ...entry('1', '2024-01-31', 20)];
    const plan = planOf(lines, 100);
    expect(lines.map((l) => plan.partOf(l))).toEqual([1, 1, 2, 2]);
    // One year does not balance by date: it stays whole without taking the other with it.
    const odd = [...entry('7', '2023-05-01', 10), line('7', '2024-01-31', 5), line('7', '2024-02-01', 0, 5)];
    expect(odd.map((l) => planOf(odd, 100).partOf(l))).toEqual([1, 1, 2, 2]);
  });

  it('una línea sin fecha va con su comprobante; si ninguna trae, va primero y aparte', () => {
    const lines = [...entry('a', '2024-03-01', 10), line('a', null, 0), line('sin', null, 3)];
    const plan = planOf(lines, 100);
    expect(plan.parts.map(({ from, rows }) => [from, rows])).toEqual([[null, 1], ['2024-03', 3]]);
    expect(lines.map((l) => plan.partOf(l))).toEqual([2, 2, 2, 1]);
  });

  it('un mes más grande que una importación se reparte por comprobante; uno que solo no cabe se dice', () => {
    const lines = Array.from({ length: 5 }, (_, i) => entry(`v${i}`, '2024-01-15', 10, 4)).flat();
    expect(planOf(lines, 8).parts.map((p) => p.rows)).toEqual([8, 8, 4]);
    expect(() => planOf(entry('grande', '2024-01-15', 10, 9), 8)).toThrow(/Un solo comprobante tiene 9 líneas/);
  });

  it('una línea de «Total» cuenta como fila y no suma', () => {
    const plan = planOf([...entry('a', '2024-01-01', 10), { ...line('a', '2024-01-01', 10, 10), total: true }], 100);
    expect(plan.total).toEqual({ rows: 3, debit: '10.00', credit: '10.00' });
  });

  it('dice de dónde viene una porción y cómo se llama su periodo', () => {
    expect(periodOrigin(periodOriginRef(7, 42n))).toEqual({ run_id: 7, table_id: 42n });
    expect(periodOrigin('replaces_source:3')).toBeNull();
    expect(periodName({ from: '2023-01', to: '2023-03' })).toBe('ene 2023 a mar 2023');
    expect(periodName({ from: null, to: null })).toBe('sin fecha');
  });
});

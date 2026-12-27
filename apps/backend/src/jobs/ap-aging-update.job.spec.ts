import { ApAgingUpdateJob } from './ap-aging-update.job';

/**
 * QUI-1421 — la fecha de pago escogida no tiene hora: la cuenta sigue al día
 * durante todo ese día en Colombia y pasa a vencida al siguiente.
 */
describe('ApAgingUpdateJob — el día del vencimiento', () => {
  const DUE = new Date('2027-01-20T00:00:00.000Z');

  async function runAt(now: string) {
    jest.useFakeTimers().setSystemTime(new Date(now));
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn(async ({ where }: any) =>
      DUE < where.due_date.lt ? [{ id: 1, due_date: DUE }] : [],
    );
    await new ApAgingUpdateJob({
      accounts_payable: { findMany, update, updateMany: jest.fn() },
    } as any).handleAgingUpdate();
    return update.mock.calls.map(([{ data }]) => [data.status, data.days_overdue]);
  }

  afterEach(() => jest.useRealTimers());

  it.each([
    ['1 a. m. UTC del día 20 (8 p. m. del 19 en Colombia)', '2027-01-20T01:00:00Z'],
    ['1 a. m. del día 20 en Colombia', '2027-01-20T06:00:00Z'],
    ['1 a. m. UTC del día 21 (8 p. m. del 20 en Colombia)', '2027-01-21T01:00:00Z'],
  ])('sigue al día: %s', async (_n, now) => {
    expect(await runAt(now)).toEqual([]);
  });

  it('vencida con 1 día desde el 21 en Colombia', async () => {
    expect(await runAt('2027-01-21T06:00:00Z')).toEqual([['overdue', 1]]);
  });
});

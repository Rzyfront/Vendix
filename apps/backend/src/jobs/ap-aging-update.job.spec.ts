import { ApAgingUpdateJob } from './ap-aging-update.job';

/**
 * QUI-1421 — la fecha de pago escogida no tiene hora: la cuenta sigue al día
 * durante todo ese día en Colombia y pasa a vencida al siguiente.
 */
describe('ApAgingUpdateJob — el día del vencimiento', () => {
  const DUE = new Date('2027-01-20T00:00:00.000Z');

  /** `changed`: entre la lectura y la escritura, otra persona la pagó o castigó. */
  async function runAt(now: string, changed = false) {
    jest.useFakeTimers().setSystemTime(new Date(now));
    const saved: unknown[] = [];
    const updateMany = jest.fn(async ({ where, data }: any) => {
      if (!where.id) return { count: 0 };
      const status = changed ? 'written_off' : 'open';
      if (where.status && !where.status.in.includes(status)) return { count: 0 };
      saved.push([data.status, data.days_overdue]);
      return { count: 1 };
    });
    const findMany = jest.fn(async ({ where }: any) =>
      DUE < where.due_date.lt ? [{ id: 1, due_date: DUE }] : [],
    );
    await new ApAgingUpdateJob({
      accounts_payable: { findMany, updateMany },
    } as any).handleAgingUpdate();
    return saved;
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

  it('no reabre una cuenta castigada o pagada mientras corría la tarea', async () => {
    expect(await runAt('2027-01-21T06:00:00Z', true)).toEqual([]);
  });

  it('corre a la 1 a. m. de Colombia', () => {
    expect(
      Reflect.getMetadata(
        'SCHEDULE_CRON_OPTIONS',
        ApAgingUpdateJob.prototype.handleAgingUpdate,
      ),
    ).toMatchObject({ timeZone: 'America/Bogota' });
  });
});

import {
  BATCH_UPDATE_SQL,
  BackfillDb,
  MAX_BATCH_SIZE,
  backfillLineStore,
  parseBackfillArgs,
} from './backfill-accounting-entry-line-store.logic';

/** FT1 · M6 (fix P2-1): relleno de store_id en lotes acotados con pausa. */
describe('backfillLineStore', () => {
  const fakeDb = (ids: number[], pending = 7) => {
    const calls: Array<[number, number]> = [];
    let left = pending;
    const db: BackfillDb = {
      async query<T>(sql: string): Promise<T[]> {
        if (sql.includes('MIN(id)')) return [{ min_id: ids[0], max_id: ids[ids.length - 1] }] as T[];
        return [{ n: left }] as T[];
      },
      async execute(sql: string, params: unknown[]) {
        expect(sql).toBe(BATCH_UPDATE_SQL);
        const [from, to] = params as [number, number];
        calls.push([from, to]);
        const n = ids.filter((id) => id >= from && id < to).length;
        left = Math.max(left - n, 0);
        return n;
      },
    };
    return { db, calls };
  };

  it('dry-run por defecto: solo cuenta, no escribe', async () => {
    const { db, calls } = fakeDb([1, 2, 3]);
    const report = await backfillLineStore(db, parseBackfillArgs([]));
    expect(report).toEqual(expect.objectContaining({ dry_run: true, pending_before: 7, updated: 0, batches: 0 }));
    expect(calls).toHaveLength(0);
  });

  it('con --run recorre la PK en rangos acotados con pausa entre lotes', async () => {
    const { db, calls } = fakeDb([1, 2, 3, 4, 5, 6, 7], 7);
    const sleep = jest.fn(async () => undefined);
    const report = await backfillLineStore(db, parseBackfillArgs(['--run', '--batch-size=3', '--pause-ms=50']), sleep);
    expect(calls).toEqual([[1, 4], [4, 7], [7, 10]]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(50);
    expect(report).toEqual(expect.objectContaining({ updated: 7, batches: 3, pending_after: 0, last_id: 7 }));
  });

  it('reanuda desde --from-id y acota el tamaño de lote', async () => {
    const { db, calls } = fakeDb([1, 2, 3, 4, 5, 6], 6);
    await backfillLineStore(db, parseBackfillArgs(['--run', '--from-id=5', '--batch-size=100']), async () => undefined);
    expect(calls).toEqual([[5, 105]]);
    expect(parseBackfillArgs(['--batch-size=999999']).batch_size).toBe(MAX_BATCH_SIZE);
  });

  it('idempotente: una segunda corrida sin pendientes no escribe nada', async () => {
    const { db, calls } = fakeDb([1, 2, 3], 3);
    const first = await backfillLineStore(db, parseBackfillArgs(['--run']), async () => undefined);
    expect(first).toEqual(expect.objectContaining({ updated: 3, pending_after: 0 }));
    calls.length = 0;
    const second = await backfillLineStore(db, parseBackfillArgs(['--run']), async () => undefined);
    expect(calls).toHaveLength(0);
    expect(second).toEqual(expect.objectContaining({ pending_before: 0, updated: 0, batches: 0, pending_after: 0 }));
  });

  it('el UPDATE solo toca store_id NULL de asientos con tienda, dentro del rango', () => {
    expect(BATCH_UPDATE_SQL).toMatch(/SET store_id = e\.store_id/);
    expect(BATCH_UPDATE_SQL).toMatch(/l\.store_id IS NULL/);
    expect(BATCH_UPDATE_SQL).toMatch(/e\.store_id IS NOT NULL/);
    expect(BATCH_UPDATE_SQL).toMatch(/l\.id >= \$1\s+AND l\.id < \$2/);
  });
});

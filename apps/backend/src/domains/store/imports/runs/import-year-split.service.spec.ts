/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { FULL_IMPORT_SCOPE, useImportScope } from '../contracts/testing/import-scope.testing';
import { importPeriodsOf } from '../extract/tabular/tabular-limits';
import { IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
import { LEDGER_HEADERS, lineCells, LargeFilesWorld, ledger, ledgerCsv, sumsByYear, type LargeRun, type LargeStore, type Line } from './import-large-files.pg-fixtures-spec';

/**
 * u6-12 · asientos de varios años por periodos (§18.2; D6, D21).
 *
 * Como contador de una tienda que se pasa a Vendix, quiero subir el libro
 * diario de cuatro años en un solo archivo y confirmarlo una vez, para no
 * partirlo a mano ni vigilar cada mes.
 *
 * Pasos en pantalla: Importar → subir el libro → «Cargar los asientos por
 * periodos» → responder y «Importar» → un solo avance → Contabilidad →
 * Asientos tiene los cuatro años.
 *
 * The REAL graph, analysis, load and archive over a disposable Postgres.
 * Doubles: Redis, the queues (their jobs run here) and S3. The cap of an
 * import is lowered so that a book of some lines is shared out like a big one;
 * the real sizes are in `archive/import-archive-large.postgres.spec.ts`.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/runs/import-year-split.service.spec.ts
 */
const CAP = 40;
const YES = { movement: 'journal_entry', period: 'create' };

describeDestructiveE2E('u6-12 · asientos de varios años por periodos (Postgres)', () => {
  jest.setTimeout(600_000);
  useImportScope({ ...FULL_IMPORT_SCOPE, max_rows: CAP, large_files: true });
  let world: LargeFilesWorld;

  beforeAll(async () => {
    assertDisposableDatabase();
    world = await LargeFilesWorld.open();
  });
  beforeEach(() => {
    world.jobs.length = 0;
    world.before = null;
    world.mayFail = false;
  });
  afterAll(() => world?.close());

  const book = (rows = 200): Line[] => [...ledger(rows)];
  /** Up to the preview of the first part, with its cards answered. */
  async function divided(store: LargeStore, lines: Line[]): Promise<LargeRun> {
    const run = await world.upload(store, 'libro diario.csv', ledgerCsv(lines));
    await world.choose(store, run, 'periods');
    await world.answer(store, run, YES);
    return run;
  }
  const sumsOf = async (store: LargeStore) => {
    const out: Line[] = [];
    for (const entry of await world.entries(store)) {
      for (const l of entry.accounting_entry_lines) {
        out.push({ date: entry.entry_date.toISOString().slice(0, 10), voucher: '', account: '', note: '', debit: Number(l.debit_amount), credit: Number(l.credit_amount) });
      }
    }
    return sumsByYear(out);
  };

  it('cuatro años en un archivo: una sola confirmación los carga en orden, sin partir un comprobante y con las sumas del archivo', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    const planned = await world.parts(run);
    expect(planned.length).toBeGreaterThan(4);
    expect(planned.slice(1).map((p) => p.status)).toEqual(planned.slice(1).map(() => 'uploaded'));
    expect(await world.entries(store)).toHaveLength(0);

    const finished: number[] = [];
    world.before = async (job) => {
      if (job.queue !== IMPORT_APPLY_QUEUE || job.name.includes('archive')) return;
      const { split_part } = await world.row({ id: job.data.run_id });
      if (!finished.includes(split_part)) finished.push(split_part);
    };
    await world.confirm(store, run);

    const parts = await world.parts(run);
    expect(parts.map((p) => [p.split_part, p.status, importPeriodsOf(p.context)?.stopped ?? false])).toEqual(parts.map((_, i) => [i + 1, 'completed', false]));
    expect(finished).toEqual(parts.map((_, i) => i + 1));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));

    // Every voucher is one entry, of one part.
    const entries = await world.entries(store);
    expect(entries).toHaveLength(new Set(lines.map((l) => l.voucher)).size);
    const homes = new Map<string, Set<number>>();
    for (const part of parts) {
      const rows = await world.db().import_staging_rows.findMany({ where: { run_id: part.id }, select: { data: true } });
      expect(rows.length).toBeLessThanOrEqual(CAP);
      for (const { data } of rows as any[]) homes.set(data.voucher, (homes.get(data.voucher) ?? new Set()).add(part.id));
    }
    expect([...homes.values()].filter((h) => h.size > 1)).toEqual([]);

    const { split } = (await world.view(store, run)) as any;
    expect(split.periods.years.map((y: any) => [y.year, { rows: y.rows, debit: y.debit, credit: y.credit }])).toEqual([...sumsByYear(lines)]);
  });

  it('el último día de un mes: el comprobante queda entero en su parte', async () => {
    const store = await world.store();
    const two = (voucher: string, date: string): Line[] => [
      { date, voucher, account: '510506', note: 'x', debit: 100, credit: 0 },
      { date, voucher, account: '110505', note: 'x', debit: 0, credit: 100 },
    ];
    const lines = [
      ...Array.from({ length: 18 }, (_, i) => two(`A-${i}`, '2024-01-20')).flat(),
      ...two('BORDE', '2024-01-31').flatMap((l) => [l, l, l]),
      ...Array.from({ length: 18 }, (_, i) => two(`B-${i}`, '2024-02-01')).flat(),
    ];
    const run = await divided(store, lines);
    await world.confirm(store, run);
    const border = (await world.entries(store)).filter((e) => e.accounting_entry_lines.length === 6);
    expect(border).toHaveLength(1);
    expect((await sumsOf(store)).get('2024')).toEqual(sumsByYear(lines).get('2024'));
  });

  it('las primeras 500 líneas no dicen si va primero el día o el mes: lo dicen las demás, en cualquiera de los dos órdenes', async () => {
    const store = await world.store();
    const lines = book(700).map((l) => (l.date < '2025' ? { ...l, date: `${l.date.slice(0, 8)}05` } : l));
    for (const order of ['dmy', 'mdy']) {
      const text = lines.map((l) => {
        const [year, month, day] = l.date.split('-');
        return [`${order === 'dmy' ? `${day}/${month}` : `${month}/${day}`}/${year}`, ...lineCells(l).slice(1)].join(';');
      });
      const run = await world.upload(store, `libro ${order}.csv`, Buffer.from(`${[LEDGER_HEADERS.join(';'), ...text].join('\n')}\n`));
      await world.choose(store, run, 'periods');
      const years = importPeriodsOf((await world.row(run)).context)?.plan?.years ?? [];
      expect(new Map(years.map(({ year, ...sums }) => [year, sums]))).toEqual(sumsByYear(lines));
    }
  });

  it('la parte 3 falla: la 1 y la 2 no se repiten, y «Continuar» sigue desde la 3', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    // Its slice is gone from the storage when the analysis reads it.
    const third = (await world.parts(run)).find((p) => p.split_part === 3);
    const [source] = await world.db().import_sources.findMany({ where: { run_id: third.id } });
    const kept = world.bucket.versionsOf(source.s3_key)[0].body as Buffer;
    await world.bucket.send(new (jest.requireActual('@aws-sdk/client-s3').PutObjectCommand)({ Key: source.s3_key, Body: Buffer.from([0, 1, 2, 3]) }));
    world.mayFail = true;
    await world.confirm(store, run);

    const stopped = await world.parts(run);
    expect(stopped.slice(0, 2).map((p) => p.status)).toEqual(['completed', 'completed']);
    expect(stopped[2].status).toBe('failed');
    expect(new Set(stopped.slice(3).map((p) => p.status))).toEqual(new Set(['uploaded']));
    const before = (await world.entries(store)).map((e) => e.id);
    const { split } = (await world.view(store, run)) as any;
    expect(split.periods.stopped_at).toBe(3);

    await world.bucket.send(new (jest.requireActual('@aws-sdk/client-s3').PutObjectCommand)({ Key: source.s3_key, Body: kept }));
    await world.as(store, () => world.periods.resume(run.public_id));
    await world.pump();
    const live = (await world.parts(run)).filter((p) => !importPeriodsOf(p.context)?.made_again);
    expect(live.map((p) => [p.split_part, p.status])).toEqual(live.map((_, i) => [i + 1, 'completed']));
    const after = await world.entries(store);
    expect(after.slice(0, before.length).map((e) => e.id)).toEqual(before);
    expect(after).toHaveLength(new Set(lines.map((l) => l.voucher)).size);
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('una parte con algo que la persona debe mirar se detiene ahí, sin cargar las siguientes', async () => {
    const store = await world.store();
    const lines = book();
    // Its account is not in the chart: the plan would leave the voucher out with only a warning.
    const odd = lines.find((l) => l.date.startsWith('2023-06')) as Line;
    odd.account = '999999';
    const run = await divided(store, lines);
    await world.confirm(store, run);
    const parts = await world.parts(run);
    const at = parts.findIndex((p) => p.status !== 'completed');
    expect(at).toBeGreaterThan(0);
    expect(parts[at].status).toBe('ready');
    expect(importPeriodsOf(parts[at].context)?.stopped).toBe(true);
    expect(new Set(parts.slice(at + 1).map((p) => p.status))).toEqual(new Set(['uploaded']));
    await expect(world.as(store, () => world.periods.resume(run.public_id))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });

    // Seen and confirmed by the person, the rest goes on by itself.
    await world.confirm(store, parts[at]);
    expect(new Set((await world.parts(run)).map((p) => p.status))).toEqual(new Set(['completed']));
    const left = new Set(lines.filter((l) => l.voucher === odd.voucher));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines.filter((l) => !left.has(l))));
  });

  it('a quien le quitaron el permiso no le siguen cargando partes', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    world.before = (job) => {
      if (job.queue === IMPORT_APPLY_QUEUE && !job.name.includes('archive')) world.granted = [];
    };
    const all = world.granted;
    try {
      // The load of the first part still runs with the permissions of its confirmation.
      await world.confirm(store, run).catch(() => undefined);
    } finally {
      world.granted = all;
    }
    const parts = await world.parts(run);
    expect(parts.slice(1).filter((p) => p.confirmed_at)).toEqual([]);
  });

  it('otra tienda no ve ni mueve las partes', async () => {
    const [store, other] = [await world.store(), await world.store()];
    const run = await divided(store, book());
    const moves: (() => Promise<unknown>)[] = [
      () => world.periods.resume(run.public_id),
      () => world.periods.choose(run.public_id, { mode: 'archive', revision: 0 }),
    ];
    for (const move of moves) {
      await expect(world.as(other, move)).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    }
    const { split_group_id } = await world.row(run);
    await world.periods.advance({ store_id: other.store_id, split_group_id });
    expect((await world.parts(run)).slice(1).every((p) => p.status === 'uploaded')).toBe(true);
  });

  it('descartar antes de confirmar cancela las demás partes', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    await world.db().import_runs.update({ where: { id: run.id }, data: { status: 'cancelled' } });
    const { split_group_id } = await world.row(run);
    await world.periods.advance({ store_id: store.store_id, split_group_id });
    expect(new Set((await world.parts(run)).map((p) => p.status))).toEqual(new Set(['cancelled']));
  });
});

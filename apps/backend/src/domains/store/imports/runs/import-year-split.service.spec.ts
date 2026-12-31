/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { FULL_IMPORT_SCOPE, useImportScope } from '../contracts/testing/import-scope.testing';
import { importPeriodsOf } from '../extract/tabular/tabular-limits';
import { IMPORT_ANALYZE_QUEUE, IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { IMPORT_ORIGINAL_COPYING } from '../archive/import-source-archive.service';
import { ImportRunAccessService, STAGING_EDIT_LEASE_KEY } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { ImportSplitService } from '../split/import-split.service';
import { ImportsController } from '../imports.controller';
import { ImportRunTransitionHooks } from './import-run-hooks';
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
  const stoppedAt = async (store: LargeStore, run: LargeRun): Promise<number | undefined> => ((await world.view(store, run)) as any).split.periods.stopped_at;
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
    // The progress says it is all loaded: nothing waits any more.
    expect(await stoppedAt(store, run)).toBeUndefined();
    expect((await world.parts(run)).filter((p) => importPeriodsOf(p.context)?.stopped)).toEqual([]);
  });

  it('«cargar sin las filas con error» en la parte 1 no vale para las que nadie ha visto: la siguiente con algo raro se detiene', async () => {
    const store = await world.store();
    const lines = book();
    (lines.find((l) => l.date.startsWith('2023-06')) as Line).account = '999999';
    const run = await divided(store, lines);
    const { revision } = await world.row(run);
    await world.as(store, () => world.get(ImportsController).confirm(run.public_id, { revision, skip_invalid: true } as any));
    await world.pump();
    const parts = await world.parts(run);
    const at = parts.findIndex((p) => p.status !== 'completed');
    expect(at).toBeGreaterThan(0);
    expect([parts[at].status, await stoppedAt(store, run)]).toEqual(['ready', parts[at].split_part]);
  });

  it('el avance dice cuántas líneas quedaron por fuera, sin contar totales ni líneas en cero, y hasta cuándo están los archivos', async () => {
    const store = await world.store();
    const lines = book();
    const odd = lines.find((l) => l.date.startsWith('2023-06')) as Line;
    odd.account = '999999';
    const zero = { ...lines[lines.length - 1], debit: 0, credit: 0 };
    const run = await divided(store, [...lines, zero]);
    await world.confirm(store, run);
    const waiting = ((await world.view(store, run)) as any).split.periods;
    const [oldest] = await world.db().import_sources.findMany({ where: { split_group_id: (await world.row(run)).split_group_id, deleted_at: null }, orderBy: { created_at: 'asc' }, take: 1 });
    expect(waiting.files_until).toBe(new Date(oldest.created_at.getTime() + 72 * 3_600_000).toISOString());

    const at = waiting.stopped_at;
    await world.confirm(store, (await world.parts(run)).find((p) => p.split_part === at));
    const { periods } = ((await world.view(store, run)) as any).split;
    expect(periods.files_until).toBeUndefined();
    const out = lines.filter((l) => l.voucher === odd.voucher).length;
    expect(periods.parts.filter((p: any) => p.left_out_rows).map((p: any) => [p.part, p.left_out_rows])).toEqual([[at, out]]);
  });

  it('un archivo guardado para consulta que se corrige con uno pequeño vuelve a cargarse', async () => {
    const store = await world.store();
    const run = await world.upload(store, 'libro diario.csv', ledgerCsv(book()));
    await world.choose(store, run, 'archive');
    expect(((await world.view(store, run)) as any).confirm_mode).toBe('save_only');
    const [source] = await world.db().import_sources.findMany({ where: { run_id: run.id } });
    const lifecycle = world.get(ImportRunLifecycleService);
    await world.as(store, () => lifecycle.uploadSmall(run.public_id, { buffer: ledgerCsv(book(20)), mimetype: 'text/csv', originalname: 'corregido.csv' }, { replaces_source_id: source.id }));
    await world.as(store, async () => lifecycle.analyze(run.public_id, { revision: (await world.row(run)).revision }));
    await world.pump();
    await world.answer(store, run, YES);
    expect((await world.row(run)).context.large_mode).toBeUndefined();
    expect(((await world.view(store, run)) as any).confirm_mode).toBe('load');
  });

  it('mientras carga la parte que la persona confirmó, el avance no dice que está detenido', async () => {
    const store = await world.store();
    const lines = book();
    (lines.find((l) => l.date.startsWith('2023-06')) as Line).account = '999999';
    const run = await divided(store, lines);
    await world.confirm(store, run);
    const at = await stoppedAt(store, run);
    const part = (await world.parts(run)).find((p) => p.split_part === at);
    const seen: (number | undefined)[] = [];
    world.before = async (job) => {
      if (job.queue === IMPORT_APPLY_QUEUE && !job.name.includes('archive')) seen.push(await stoppedAt(store, run));
    };
    await world.confirm(store, part);
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set([undefined]));
  });

  it('la tienda ya tiene los periodos del primer año: lo que la persona responde en la parte que pregunta vale para las que siguen', async () => {
    const store = await world.store();
    await world.db().fiscal_periods.createMany({
      data: Array.from({ length: 12 }, (_, m) => ({
        organization_id: store.organization_id, accounting_entity_id: store.entity, name: `2022-${m + 1}`,
        start_date: new Date(Date.UTC(2022, m, 1)), end_date: new Date(Date.UTC(2022, m + 1, 0)), status: 'open',
      })),
    });
    const lines = book();
    const run = await world.upload(store, 'libro diario.csv', ledgerCsv(lines));
    await world.choose(store, run, 'periods');
    expect(await world.answer(store, run, YES)).not.toContain('period');
    await world.confirm(store, run);

    // The first part of 2023 asks once.
    const at = (await stoppedAt(store, run)) as number;
    const part = (await world.parts(run)).find((p) => p.split_part === at);
    expect(part.status).toBe('needs_input');
    expect(await world.answer(store, part, YES)).toEqual(['period']);
    await world.confirm(store, part);
    expect((await world.parts(run)).map((p) => p.status)).toEqual((await world.parts(run)).map(() => 'completed'));
    expect(await stoppedAt(store, run)).toBeUndefined();
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('una línea en cero y una fila de total no detienen la carga: una sola confirmación', async () => {
    const store = await world.store();
    const lines = book();
    const at = lines.findIndex((l) => l.date.startsWith('2024-06'));
    const withZero = [...lines.slice(0, at + 1), { ...lines[at], debit: 0, credit: 0 }, ...lines.slice(at + 1)];
    const total = ['', '', '', 'TOTAL GENERAL', '1000', '1000'].join(';');
    const run = await world.upload(store, 'libro diario.csv', Buffer.concat([ledgerCsv(withZero), Buffer.from(`${total}\n`)]));
    await world.choose(store, run, 'periods');
    await world.answer(store, run, YES);
    await world.confirm(store, run);
    const parts = await world.parts(run);
    expect(parts.map((p) => p.status)).toEqual(parts.map(() => 'completed'));
    const loaded = await sumsOf(store);
    for (const [year, { debit, credit }] of sumsByYear(lines)) expect(loaded.get(year)).toMatchObject({ debit, credit });
  });

  it('deshacer una parte detiene las que faltan hasta «Continuar»', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    // Undone as soon as it loads, before the next one is asked for.
    let undone = false;
    world.before = async (job) => {
      if (undone || job.queue !== IMPORT_ANALYZE_QUEUE) return;
      const { split_part } = await world.row({ id: job.data.run_id });
      if (split_part !== 3) return;
      undone = true;
      const [, second] = await world.parts(run);
      await world.db().import_runs.update({ where: { id: second.id }, data: { status: 'reverted' } });
    };
    await world.confirm(store, run);
    expect((await world.parts(run)).map((p) => p.status).slice(0, 4)).toEqual(['completed', 'reverted', 'needs_input', 'uploaded']);
    expect(await stoppedAt(store, run)).toBe(2);
    await world.as(store, () => world.periods.resume(run.public_id));
    await world.pump();
    expect((await world.parts(run)).map((p) => p.status)).toEqual((await world.parts(run)).map((p) => (p.split_part === 2 ? 'reverted' : 'completed')));
    expect(await stoppedAt(store, run)).toBeUndefined();
  });

  it('la parte 1 falla después de confirmada: «Continuar» la deja otra vez para revisar, y al confirmarla sigue el resto', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    world.before = async (job) => {
      if (job.queue !== IMPORT_APPLY_QUEUE || job.name.includes('archive')) return;
      world.jobs.length = 0;
      await world.db().import_runs.update({ where: { id: run.id }, data: { status: 'failed', failure_code: 'IMPORT_LOAD_FAILED' } });
    };
    await world.confirm(store, run);
    world.before = null;
    expect(await stoppedAt(store, run)).toBe(1);

    const again = await world.as(store, () => world.periods.resume(run.public_id));
    expect(again.part).toBe(1);
    expect(again.public_id).not.toBe(run.public_id);
    await world.pump();
    const first = (await world.parts(run)).find((p) => p.public_id === again.public_id);
    await world.answer(store, first, YES);
    await world.confirm(store, first);
    const live = (await world.parts(run)).filter((p) => !importPeriodsOf(p.context)?.made_again);
    expect(live.map((p) => [p.split_part, p.status])).toEqual(live.map((_, i) => [i + 1, 'completed']));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('una parte que cargó a medias y ya no se puede continuar no traba las demás', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    let half: any;
    world.before = async (job) => {
      const { split_part } = await world.row({ id: job.data.run_id });
      if (half || split_part !== 3 || job.queue !== IMPORT_ANALYZE_QUEUE) return;
      [, half] = await world.parts(run);
      await world.db().import_runs.update({ where: { id: half.id }, data: { status: 'partial', undo_until: new Date(Date.now() + 48 * 3_600_000) } });
    };
    await world.confirm(store, run);
    expect(await stoppedAt(store, run)).toBe(2);
    // It can still be continued: that goes first.
    await expect(world.as(store, () => world.periods.resume(run.public_id))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
    await world.db().import_runs.update({ where: { id: half.id }, data: { undo_until: new Date(Date.now() - 1) } });
    await world.as(store, () => world.periods.resume(run.public_id));
    await world.pump();
    expect((await world.parts(run)).map((p) => p.status)).toEqual((await world.parts(run)).map((p) => (p.split_part === 2 ? 'partial' : 'completed')));
    // The progress knows that nobody waits for it any more, from any part and from its own page.
    const { split } = (await world.view(store, run)) as any;
    expect(split.siblings.filter((s: any) => s.left_out).map((s: any) => s.part)).toEqual([2]);
    expect(split.left_out).toBeUndefined();
    expect(((await world.view(store, half)) as any).split.left_out).toBe(true);
  });

  it('dos «Continuar» a la vez dejan una sola copia de la parte que falló', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    world.before = async (job) => {
      if (job.queue !== IMPORT_APPLY_QUEUE || job.name.includes('archive')) return;
      const { id, split_part } = await world.row({ id: job.data.run_id });
      if (split_part !== 2) return;
      world.jobs.length = 0;
      await world.db().import_runs.update({ where: { id }, data: { status: 'failed', failure_code: 'IMPORT_LOAD_FAILED' } });
    };
    await world.confirm(store, run);
    world.before = null;
    expect(await stoppedAt(store, run)).toBe(2);

    // Both read the part before either of them makes it again.
    const periods = world.periods as any;
    const again = periods.again.bind(periods);
    let both: () => void = () => undefined;
    const read = new Promise<void>((resolve) => (both = resolve));
    let arrived = 0;
    const racing = jest.spyOn(periods, 'again').mockImplementation(async (part) => {
      arrived += 1;
      if (arrived === 2) both();
      await read;
      return again(part);
    });
    let clicks: PromiseSettledResult<unknown>[];
    try {
      clicks = await Promise.allSettled([1, 2].map(() => world.as(store, () => world.periods.resume(run.public_id))));
    } finally {
      racing.mockRestore();
    }
    expect(clicks.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((clicks.find((c) => c.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ errorCode: 'IMPORT_RUN_STATE_CONFLICT' });
    await world.pump();
    const parts = await world.parts(run);
    expect(parts.filter((p) => p.split_part === 2)).toHaveLength(2);
    const live = parts.filter((p) => !importPeriodsOf(p.context)?.made_again);
    expect(live.map((p) => [p.split_part, p.status])).toEqual(live.map((_, i) => [i + 1, 'completed']));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('quien tardó más que su turno no suelta el de quien lo tomó después', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    const first = await world.row(run);
    const periods = world.periods as any;
    const late = await periods.takeTurn(first);
    expect(late).toBeTruthy();
    await world.db().$executeRawUnsafe(`UPDATE import_runs SET context = jsonb_set(context, '{periods_turn,until}', to_jsonb(now() - interval '1 minute')) WHERE id = ${first.id}`);
    const now = await periods.takeTurn(first);
    expect(now).toBeTruthy();
    expect(await periods.leaveTurn(first, late)).toBe(false);
    // Still taken: this one leaves word, and who has it finds it.
    expect(await periods.takeTurn(first)).toBeFalsy();
    expect(await periods.leaveTurn(first, now)).toBe(true);
    expect((await world.row(run)).context.periods_turn).toBeUndefined();
  });

  it('dos trabajos reparten el mismo archivo: el que llega tarde no borra los archivos de las partes', async () => {
    const store = await world.store();
    const lines = book();
    const periods = world.periods as any;
    const create = periods.create.bind(periods);
    const late = jest.spyOn(periods, 'create').mockImplementationOnce(async (...args) => {
      await create(...args);
      return create(...args);
    });
    try {
      const run = await divided(store, lines);
      expect(late).toHaveBeenCalledTimes(1);
      await world.confirm(store, run);
      expect(await sumsOf(store)).toEqual(sumsByYear(lines));
    } finally {
      late.mockRestore();
    }
  });

  it('dos avisos a la vez dan un solo paso, y nadie recibe un «necesita revisión» de una parte que sigue sola', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    const { split_group_id } = await world.row(run);
    const group = { store_id: store.store_id, split_group_id };
    world.before = async () => {
      void world.periods.advance(group);
      void world.periods.advance(group);
    };
    // The worst moment, once: the other notice takes the revision of the part between the reading and the confirmation of this one.
    const splitter = world.get(ImportSplitService);
    const order = splitter.assertConfirmOrder.bind(splitter);
    const signal = () => {
      let done: () => void = () => undefined;
      const wait = new Promise<void>((resolve) => {
        done = () => resolve();
      });
      return { wait, done: () => done() };
    };
    const [taken, lost] = [signal(), signal()];
    let turn: 'none' | 'racing' | 'over' = 'none';
    const racing = jest.spyOn(splitter, 'assertConfirmOrder').mockImplementation(async (public_id, revision) => {
      if (public_id === run.public_id || turn === 'over') return order(public_id, revision);
      if (turn === 'none') {
        turn = 'racing';
        await Promise.race([world.periods.advance(group), taken.wait]);
        turn = 'over';
        setTimeout(lost.done, 1000);
        return order(public_id, revision);
      }
      const now = await order(public_id, revision);
      taken.done();
      await lost.wait;
      return now;
    });
    try {
      await world.confirm(store, run);
      world.before = null;
      await Promise.all([1, 2, 3, 4].map(() => world.periods.advance(group)));
      await world.pump();
    } finally {
      racing.mockRestore();
    }
    expect(turn).toBe('over');
    const parts = await world.parts(run);
    expect(parts.map((p) => [p.status, importPeriodsOf(p.context)?.stopped ?? false])).toEqual(parts.map(() => ['completed', false]));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('un servicio que no responde un momento no detiene la cadena; si sigue sin responder, avisa', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    const lifecycle = world.get(ImportRunLifecycleService);
    const analyze = lifecycle.analyze.bind(lifecycle);
    const down = jest.spyOn(lifecycle, 'analyze').mockRejectedValue(new Error('connect ECONNREFUSED'));
    const { split_group_id } = await world.row(run);
    const group = { store_id: store.store_id, split_group_id };
    const second = async () => (await world.parts(run))[1];
    try {
      await world.confirm(store, run);
      expect([(await second()).status, importPeriodsOf((await second()).context)?.stopped, await stoppedAt(store, run)]).toEqual(['uploaded', undefined, undefined]);
      for (let i = 0; i < 5; i += 1) await world.periods.advance(group);
      expect(await stoppedAt(store, run)).toBe(2);
      down.mockImplementation(analyze);
      await world.as(store, () => world.periods.resume(run.public_id));
      await world.pump();
    } finally {
      down.mockRestore();
    }
    expect(new Set((await world.parts(run)).map((p) => p.status))).toEqual(new Set(['completed']));
  });

  describe('un paso que se corta después de cambiar la revisión de la parte', () => {
    /** Up to where the first part is loaded and the second one meets what `cut` breaks. */
    async function chain(cut: (part: string) => jest.SpyInstance) {
      const store = await world.store();
      const lines = book();
      const run = await divided(store, lines);
      const { split_group_id } = await world.row(run);
      const second = async () => (await world.parts(run))[1];
      const down = cut((await second()).public_id);
      const again = async (times: number) => {
        for (let i = 0; i < times; i += 1) await world.periods.advance({ store_id: store.store_id, split_group_id });
        await world.pump();
      };
      return { store, lines, run, second, down, again };
    }
    const loaded = async (store: LargeStore, run: LargeRun, lines: Line[]) => {
      expect(new Set((await world.parts(run)).map((p) => p.status))).toEqual(new Set(['completed']));
      expect(await sumsOf(store)).toEqual(sumsByYear(lines));
    };
    /** `confirm` of that part fails those times; the rest is the real one. */
    const confirmFails = (error: () => Error, times = Infinity) => (part: string) => {
      const lifecycle = world.get(ImportRunLifecycleService);
      const confirm = lifecycle.confirm.bind(lifecycle);
      let left = times;
      return jest.spyOn(lifecycle, 'confirm').mockImplementation(async (...args) => {
        if (args[0] !== part || left <= 0) return confirm(...args);
        left -= 1;
        throw error();
      });
    };

    it.each<[string, () => Error]>([
      ['no hay conexión', () => new Error('connect ECONNREFUSED')],
      ['la cola no responde', () => new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED)],
      ['otra copia del archivo no ha terminado', () => new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'x', { reason: IMPORT_ORIGINAL_COPYING })],
    ])('%s una vez al confirmarla: la cadena sigue sola y carga todo', async (_, error) => {
      const { store, lines, run, down, again } = await chain(confirmFails(error, 1));
      try {
        await world.confirm(store, run);
        await again(1);
      } finally {
        down.mockRestore();
      }
      await loaded(store, run, lines);
    });

    it('si nunca responde, se detiene y avisa una vez; al confirmarla la persona sigue el resto', async () => {
      const { store, lines, run, second, down, again } = await chain(confirmFails(() => new Error('connect ECONNREFUSED')));
      const told = jest.spyOn(world.get(ImportRunTransitionHooks), 'afterMove');
      try {
        await world.confirm(store, run);
        expect([(await second()).status, await stoppedAt(store, run)]).toEqual(['ready', undefined]);
        told.mockClear();
        await again(8);
        expect(await stoppedAt(store, run)).toBe(2);
        expect(told.mock.calls.map(([move]) => [move.run_id, move.to.status])).toEqual([[(await second()).id, 'ready']]);
      } finally {
        told.mockRestore();
        down.mockRestore();
      }
      await world.confirm(store, await second());
      await loaded(store, run, lines);
    });

    it('un corte entre la revisión y la confirmación, o a mitad de la revisión, no la deja como si la persona la hubiera tocado', async () => {
      const seen: [number, number | undefined][] = [];
      const { store, lines, run, second, down, again } = await chain((part) => {
        const validation = world.get(ImportStagingValidationService);
        const revalidate = validation.revalidateTable.bind(validation);
        let cut = false;
        return jest.spyOn(validation, 'revalidateTable').mockImplementation(async (...args) => {
          const row = await world.db().import_runs.findUniqueOrThrow({ where: { id: args[0].id } });
          if (row.public_id !== part || row.status !== 'ready' || cut) return revalidate(...args);
          cut = true;
          seen.push([row.revision, importPeriodsOf(row.context)?.auto_revision]);
          throw new Error('Connection terminated unexpectedly');
        });
      });
      try {
        await world.confirm(store, run);
        // What a process that dies there leaves in the database.
        expect(seen).toEqual([[seen[0][0], seen[0][0]]]);
        // Its lease is still alive: it waits, and does not call the person.
        const { id, context } = await second();
        const lease = { token: 'x', revision: 0, until: new Date(Date.now() + 60_000).toISOString() };
        await world.db().import_runs.update({ where: { id }, data: { context: { ...context, [STAGING_EDIT_LEASE_KEY]: lease } } });
        await again(6);
        expect([(await second()).status, await stoppedAt(store, run)]).toEqual(['ready', undefined]);
        await world.db().import_runs.update({ where: { id }, data: { context } });
        await again(1);
      } finally {
        down.mockRestore();
      }
      await loaded(store, run, lines);
    });

    it('lo que la persona cambia en la parte sigue siendo de ella: la cadena no la confirma', async () => {
      const { store, run, second, down, again } = await chain(confirmFails(() => new Error('connect ECONNREFUSED'), 1));
      try {
        await world.confirm(store, run);
        const access = world.get(ImportRunAccessService);
        const part = await second();
        await world.as(store, () => access.edit(part, part.revision, async () => undefined));
        await again(8);
        const now = await second();
        expect([now.status, now.revision, down.mock.calls.filter(([id]) => id === part.public_id).length]).toEqual(['ready', part.revision + 1, 1]);
        expect(new Set((await world.parts(run)).slice(2).map((p) => p.status))).toEqual(new Set(['uploaded']));
      } finally {
        down.mockRestore();
      }
    });
  });

  it('un corte después de repetir la respuesta de la persona en otra parte no detiene la cadena', async () => {
    const store = await world.store();
    const lines = book();
    const run = await divided(store, lines);
    const staging = world.get(ImportStagingService);
    const decide = staging.decide.bind(staging);
    let cut = 0;
    const down = jest.spyOn(staging, 'decide').mockImplementation(async (...args) => {
      const done = await decide(...args);
      if (cut++ === 0) throw new Error('Connection terminated unexpectedly');
      return done;
    });
    try {
      await world.confirm(store, run);
      const { split_group_id } = await world.row(run);
      await world.periods.advance({ store_id: store.store_id, split_group_id });
      await world.pump();
    } finally {
      down.mockRestore();
    }
    expect(cut).toBeGreaterThan(0);
    expect(new Set((await world.parts(run)).map((p) => p.status))).toEqual(new Set(['completed']));
    expect(await sumsOf(store)).toEqual(sumsByYear(lines));
  });

  it('a quien le quitaron el permiso no le siguen cargando partes', async () => {
    const store = await world.store();
    const run = await divided(store, book());
    const all = world.granted;
    const advance = world.periods.advance.bind(world.periods);
    // Taken away when the first part has loaded: from there on it goes with the permissions of that moment.
    const moved = jest.spyOn(world.periods, 'advance').mockImplementation(async (group) => {
      if ((await world.parts(run))[0].status === 'completed') world.granted = [];
      return advance(group);
    });
    try {
      await world.confirm(store, run);
    } finally {
      moved.mockRestore();
      world.granted = all;
    }
    const parts = await world.parts(run);
    expect(parts.slice(0, 3).map((p) => [p.status, importPeriodsOf(p.context)?.stopped ?? false])).toEqual([['completed', false], ['uploaded', true], ['uploaded', false]]);
    expect(parts.slice(1).filter((p) => p.confirmed_at)).toEqual([]);
    expect(await stoppedAt(store, run)).toBe(2);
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
    // It was never confirmed: there is no part to open and review.
    await expect(world.as(store, () => world.periods.resume(run.public_id))).rejects.toMatchObject({ message: expect.stringContaining('Vuelve a subir el archivo') });
  });
});

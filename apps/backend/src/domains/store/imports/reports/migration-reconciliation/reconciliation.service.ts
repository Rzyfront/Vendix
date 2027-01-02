import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { buildReportFilename } from '@common/reports/report-response.util';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { formatStoreDate, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { mergeStoreSettingsWithDefaults } from '../../../settings/defaults/default-store-settings';
import { booksReader } from '../../accounting/shared-books';
import { hiddenPayrollTables } from '../../archive/import-archive-payroll';
import { IMPORT_TARGET_LABELS } from '../../classify/cascade/target-labels';
import { importScopedTx, tenantWhere } from '../../common/import-tenant-sql';
import { IMPORT_ENABLED_SCOPE } from '../../contracts/import-decisions';
import { IMPORT_PERMISSIONS, IMPORT_RUN_ACTIVE_STATUSES, type ImportRunStatus, type ImportTargetKey } from '../../contracts/imports-contract';
import { tableLabel } from '../../outcomes/import-row-outcomes.service';
import { IMPORT_OUTCOME_CODES, type ImportRunTally } from '../../outcomes/import-row-outcomes.types';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import type { StagingRunRecord } from '../../staging/staging.types';
import { importCanReadTarget } from '../import-report-permissions';
import { buildReconciliationPdf } from './reconciliation.pdf';
import { RepeatedCache } from './reconciliation.cache';
import { MAX_REPEATED, NO_REPEATED, repeatedRecords, type RepeatedRecords } from './reconciliation.records';
import { figureText, lineLabel, missingReasonText, overallStatus, reconcile, shareRows, type CountedRun, unreadFiles } from './reconciliation.rules';
import { UNCOMPARED_TARGETS, consultGroups, fixableRuns, leftOutTargets, lockMigrations, migrationRunIds, missingGroups, missingRows, readResults, retriedFigures, setMigration, sharedRecords, unsolvedTargets } from './reconciliation.store';
import {
  RECONCILIATION_TARGETS,
  baseOf,
  isCountLine,
  isMoneyLine,
  type DeclaredTotal,
  type DeclaredTotals,
  type ReconciliationCandidate,
  type ReconciliationFile,
  type ReconciliationImport,
  type ReconciliationMissing,
  type ReconciliationMissingRow,
  type ReconciliationStatus,
  type ReconciliationView,
  type StoredReconciliation,
  type StoredReconciliationTable,
} from './reconciliation.types';
import { buildReconciliationWorkbook } from './reconciliation.xlsx';

/** Rows of the workbook: all of them unless a whole file was left out. */
const MAX_FILE_ROWS = 10_000;
const MAX_CANDIDATES = 100;
const SHARED_BOOKS: readonly ImportTargetKey[] = ['journal_entries', 'opening_balances'];
/** What the business owes, is owed and spent: without it, it is not whole here. */
const ACCOUNTING_KINDS: ReadonlySet<string> = new Set<ImportTargetKey>(['expenses', 'receivables_opening', 'payables_opening', 'opening_balances', 'journal_entries', 'wallets_opening', 'layaway_opening']);
/** Nothing of these stayed in the store. */
const LEFT_NOTHING = ['cancelled', 'expired', 'failed'];

const RUN = {
  id: true, public_id: true, number: true, user_id: true, status: true, split_group_id: true, parent_run_id: true,
  completed_at: true, created_at: true, tally: true, reconciliation: true, migration_id: true,
} as const;

type RunOfReport = Prisma.import_runsGetPayload<{ select: typeof RUN }>;

/** The imports of a migration and what each one kept. */
interface Scope {
  run: StagingRunRecord;
  /** All of them, and the ones that count, in the order they were loaded. */
  found: RunOfReport[];
  counted: RunOfReport[];
  stored: (CountedRun & { tables: readonly StoredReconciliationTable[] })[];
  run_ids: number[];
  /** Lines whoever asks may see, and the targets they may read. */
  visible: (line: string) => boolean;
  readable: ReadonlySet<ImportTargetKey>;
  currency: string;
}

/** Everything the report is made of, read once. */
interface Migration extends Scope {
  view: ReconciliationView;
  /** Rows another file of the migration already solved. */
  solved: RepeatedRecords['solved'];
}

const storedOf = (value: unknown): StoredReconciliation | null =>
  value && typeof value === 'object' && Array.isArray((value as StoredReconciliation).tables) ? (value as StoredReconciliation) : null;

/** The totals written for some of these imports and for no other one. */
const totalsWithin = (totals: DeclaredTotals, ids: readonly number[]): DeclaredTotals =>
  Object.fromEntries(
    Object.entries(totals).flatMap(([line, written]): [string, DeclaredTotal[]][] => {
      const own = written.filter((total) => total.runs.every((id) => ids.includes(id)));
      return own.length > 0 ? [[line, own]] : [];
    }),
  );

const isActive = (status: string): boolean => IMPORT_RUN_ACTIVE_STATUSES.includes(status as ImportRunStatus);

/** Why the totals of an import are not in the report. */
function stateOf({ status, reconciliation }: { status: string; reconciliation: unknown }): string | null {
  if (status === 'reverted') return 'Se deshizo: no cuenta en el informe.';
  if (status === 'failed') return 'Falló: no cargó nada.';
  if (status === 'cancelled') return 'Se canceló: no cargó nada.';
  if (status === 'expired') return 'Venció sin cargarse.';
  if (storedOf(reconciliation)) return null;
  return isActive(status) ? 'Todavía no termina.' : 'No tiene guardados los totales de su carga.';
}

const listed = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names.at(-1)}`);

/** Imports with their retries and the other parts of their file, the first one of each family in front. */
function familiesOf<T extends { id: number; parent_run_id: number | null; split_group_id: string | null }>(runs: readonly T[]): T[][] {
  const families: T[][] = [];
  for (const run of runs) {
    const kin = families.filter((family) =>
      family.some((other) => other.parent_run_id === run.id || run.parent_run_id === other.id || (run.split_group_id !== null && run.split_group_id === other.split_group_id)));
    const [first, ...rest] = kin;
    if (!first) {
      families.push([run]);
      continue;
    }
    first.push(run, ...rest.flat());
    for (const family of rest) families.splice(families.indexOf(family), 1);
  }
  return families.map((family) => family.sort((a, b) => a.id - b.id));
}

/**
 * Informe de cuadre (§18.2, S26b; u6-13). It adds up what each import kept when
 * it ended: nothing is worked out again from the store.
 */
@Injectable()
export class ReconciliationService {
  private readonly repeats = new RepeatedCache();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    @Optional() private readonly fiscalScope?: FiscalScopeService,
  ) {}

  async view(publicId: string): Promise<ReconciliationView> {
    return (await this.migration(publicId)).view;
  }

  async rows(publicId: string, query: { line: string; page?: number; limit?: number }) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const scope = await this.scope(publicId);
    if (!scope.visible(query.line)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    // One page of rows does not work out the whole report again.
    const { solved } = await this.repeated(scope.run.store_id, scope.stored);
    const { data, total } = await this.missing({ ...scope, solved }, query.line, (page - 1) * limit, limit);
    return { data, total, page, limit };
  }

  async pdf(publicId: string): Promise<ReconciliationFile> {
    const migration = await this.migration(publicId);
    const [issued, rows] = await Promise.all([this.issued(migration.run.store_id), this.allMissing(migration)]);
    return {
      buffer: await buildReconciliationPdf(migration.view, rows, issued),
      filename: buildReportFilename(`cuadre-importacion-${migration.run.number}`, { tz: issued.tz, date: issued.at, extension: 'pdf' }),
    };
  }

  async xlsx(publicId: string): Promise<ReconciliationFile> {
    const migration = await this.migration(publicId);
    const [issued, rows] = await Promise.all([this.issued(migration.run.store_id), this.allMissing(migration)]);
    return {
      buffer: await buildReconciliationWorkbook(migration.view, rows, issued),
      filename: buildReportFilename(`cuadre-importacion-${migration.run.number}`, { tz: issued.tz, date: issued.at }),
    };
  }

  /** Imports of the store that may be of this migration, the ones that already are first. */
  async imports(publicId: string): Promise<ReconciliationCandidate[]> {
    this.assertOn();
    const run = await this.access.visible(publicId);
    const [own, grouped] = await Promise.all([
      migrationRunIds(this.prisma, run.store_id, run.id, false),
      migrationRunIds(this.prisma, run.store_id, run.id),
    ]);
    const others = grouped.filter((id) => !own.includes(id));
    const select = { id: true, public_id: true, number: true, user_id: true, parent_run_id: true, split_group_id: true, completed_at: true, created_at: true, sources: { select: { file_name: true }, orderBy: { id: 'asc' } } } as const;
    const where = { reconciliation: { not: Prisma.DbNull }, status: { notIn: [...LEFT_NOTHING, 'reverted'] } };
    // Asked to the database: a list cut first and filtered later would hide the ones of whoever asks.
    const mine = { user_id: this.access.context().user_id };
    const free = this.access.canOpen({ user_id: -1 }) ? { OR: [mine, { migration_id: null }] } : mine;
    const [inside, outside, tz] = await Promise.all([
      // Also the ones without totals: what is not on the list is taken out when it is saved.
      this.prisma.import_runs.findMany({ where: { id: { in: others } }, select: { ...select, status: true, reconciliation: true }, orderBy: { id: 'desc' } }),
      this.prisma.import_runs.findMany({ where: { ...where, ...free, id: { notIn: grouped } }, select, orderBy: { id: 'desc' }, take: MAX_CANDIDATES }),
      resolveStoreTimezone(this.prisma, run.store_id),
    ]);
    const states = new Map<number, string | null>(inside.map((other) => [other.id, stateOf(other)]));
    return familiesOf([...inside, ...outside].filter((other) => this.access.canOpen(other))).map(([first, ...rest]) => ({
      public_id: first.public_id,
      number: first.number,
      file_names: [...new Set([first, ...rest].flatMap((other) => other.sources.map((source) => source.file_name)))],
      with: rest.map((other) => other.number),
      date: formatStoreDate(first.completed_at ?? first.created_at, tz),
      state: states.get(first.id) ?? null,
      included: others.includes(first.id),
    }));
  }

  /** The imports the person says are of the same migration: the ones not named stop being. */
  async group(publicId: string, publicIds: readonly string[]): Promise<ReconciliationView> {
    this.assertOn();
    const run = await this.access.authored(publicId);
    const chosen = await this.prisma.import_runs.findMany({
      where: { public_id: { in: publicIds.map((id) => id.toLowerCase()) } },
      select: { id: true, user_id: true, migration_id: true },
    });
    if (chosen.length !== publicIds.length || !chosen.every((other) => this.access.canOpen(other))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    }
    const store = { store_id: run.store_id };
    await importScopedTx(this.prisma, store, async (tx) => {
      await lockMigrations(tx, run.store_id);
      const own = await migrationRunIds(tx, run.store_id, run.id, false);
      const before = await migrationRunIds(tx, run.store_id, run.id);
      // The report of another person is not taken apart from here.
      const theirs = chosen.filter((other) => !this.access.isAuthor(other) && other.migration_id !== null && !before.includes(other.id));
      if (theirs.length > 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'Una de esas importaciones ya está en el informe de otra persona.', { reason: 'migration_of_other' });
      const together = new Set(own);
      for (const other of chosen) for (const id of await migrationRunIds(tx, run.store_id, other.id, false)) together.add(id);
      const removed = before.filter((id) => !together.has(id));
      // Whoever may not open one of them does not take it out without knowing.
      const kept = (await tx.import_runs.findMany({ where: tenantWhere(store, { id: { in: removed } }), select: { id: true, user_id: true } }))
        .filter((other) => !this.access.canOpen(other)).map((other) => other.id);
      for (const id of kept) together.add(id);
      await this.takeOut(tx, run, removed.filter((id) => !together.has(id)));
      if (together.size === own.length && before.length === own.length) return;
      const ids = [...together];
      const mine = await this.ensureMigration(tx, run, own);
      const joined = await tx.import_migrations.findMany({
        where: tenantWhere(store, { id: { not: mine.id }, runs: { some: { id: { in: ids } } } }),
        orderBy: { id: 'asc' },
      });
      // Each total stays with the imports it was written for: they add up, and go back with them.
      const totals: DeclaredTotals = { ...mine.totals };
      for (const other of joined) {
        for (const [line, written] of Object.entries(totalsWithin(other.source_totals as unknown as DeclaredTotals, ids))) totals[line] = [...(totals[line] ?? []), ...written];
        await this.forget(tx, other, ids);
      }
      await setMigration(tx, run.store_id, ids, mine.id);
      await this.saveTotals(tx, run.store_id, mine.id, totals);
    });
    return this.view(publicId);
  }

  /** The total of the previous system, as the person reads it there. */
  async saveTotal(publicId: string, line: string, amount: string | null): Promise<ReconciliationView> {
    this.assertOn();
    const run = await this.access.authored(publicId);
    const { visible } = await this.scope(publicId);
    if (!visible(line)) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const by = this.access.context().user_id;
    await importScopedTx(this.prisma, { store_id: run.store_id }, async (tx) => {
      await lockMigrations(tx, run.store_id);
      const own = await migrationRunIds(tx, run.store_id, run.id);
      if (amount === null && (await tx.import_runs.count({ where: tenantWhere({ store_id: run.store_id }, { id: { in: own }, migration_id: { not: null } }) })) === 0) return;
      const { id, totals } = await this.ensureMigration(tx, run, own);
      const { [line]: before = [], ...rest } = totals;
      // Taken away, no other one shows up in its place; written again, the ones of each import wait for when they are apart.
      const kept = before.filter(({ runs }) => !runs.every((other) => own.includes(other)) || (amount !== null && !own.every((other) => runs.includes(other))));
      const written = amount === null ? kept : [...kept, { amount, by, at: new Date().toISOString(), runs: own }];
      await this.saveTotals(tx, run.store_id, id, { ...rest, ...(written.length > 0 ? { [line]: written } : {}) });
    });
    return this.view(publicId);
  }

  /** Imports that leave the migration, each one with the totals that were written for it alone. */
  private async takeOut(tx: Prisma.TransactionClient, run: StagingRunRecord, ids: readonly number[]): Promise<void> {
    const store = { store_id: run.store_id };
    const left = new Set(ids);
    const from = await tx.import_migrations.findFirst({ where: tenantWhere(store, { runs: { some: { id: { in: [...ids] } } } }), orderBy: { id: 'asc' } });
    for (const id of ids) {
      if (!left.has(id)) continue;
      const own = (await migrationRunIds(tx, run.store_id, id, false)).filter((other) => left.has(other));
      for (const other of own) left.delete(other);
      const totals = totalsWithin((from?.source_totals ?? {}) as unknown as DeclaredTotals, own);
      if (from) await this.forget(tx, from, own);
      const alone = from && Object.keys(totals).length > 0
        ? await tx.import_migrations.create({ data: { ...store, organization_id: run.organization_id, created_by: from.created_by, source_totals: totals as unknown as Prisma.InputJsonValue } })
        : null;
      await setMigration(tx, run.store_id, own, alone?.id ?? null);
    }
  }

  /** The totals of the imports that go to another migration do not stay in this one. */
  private async forget(tx: Prisma.TransactionClient, from: { id: number; store_id: number }, ids: readonly number[]): Promise<void> {
    const { source_totals } = await tx.import_migrations.findFirstOrThrow({ where: tenantWhere({ store_id: from.store_id }, { id: from.id }), select: { source_totals: true } });
    const rest = Object.entries(source_totals as unknown as DeclaredTotals).flatMap(([line, written]): [string, DeclaredTotal[]][] => {
      const others = written.filter((total) => !total.runs.every((id) => ids.includes(id)));
      return others.length > 0 ? [[line, others]] : [];
    });
    await this.saveTotals(tx, from.store_id, from.id, Object.fromEntries(rest));
  }

  /** The migration of these imports; the first change creates it. */
  private async ensureMigration(tx: Prisma.TransactionClient, run: StagingRunRecord, ids: readonly number[]): Promise<{ id: number; totals: DeclaredTotals }> {
    const store = { store_id: run.store_id };
    const found = await tx.import_migrations.findFirst({ where: tenantWhere(store, { runs: { some: { id: { in: [...ids] } } } }), orderBy: { id: 'asc' } });
    const migration = found ?? (await tx.import_migrations.create({
      data: { store_id: run.store_id, organization_id: run.organization_id, created_by: this.access.context().user_id },
    }));
    // A retry made afterwards comes in without being asked for.
    await setMigration(tx, run.store_id, ids, migration.id);
    return { id: migration.id, totals: (migration.source_totals ?? {}) as unknown as DeclaredTotals };
  }

  private async saveTotals(tx: Prisma.TransactionClient, store_id: number, id: number, totals: DeclaredTotals): Promise<void> {
    await tx.import_migrations.updateMany({ where: tenantWhere({ store_id }, { id }), data: { source_totals: totals as unknown as Prisma.InputJsonValue } });
  }

  private assertOn(): void {
    if (!IMPORT_ENABLED_SCOPE.reconciliation) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'El informe de cuadre todavía no está disponible.', { reason: 'reconciliation_off' });
    }
  }

  private async scope(publicId: string): Promise<Scope> {
    this.assertOn();
    const run = await this.access.visible(publicId);
    const { store_id } = run;
    const ids = await migrationRunIds(this.prisma, store_id, run.id);
    const [found, settings] = await Promise.all([
      this.prisma.import_runs.findMany({ where: { id: { in: ids } }, select: RUN, orderBy: { id: 'asc' } }),
      this.prisma.store_settings.findFirst({ where: { store_id }, select: { settings: true } }),
    ]);
    const currency = mergeStoreSettingsWithDefaults(settings?.settings)?.general?.currency || 'COP';
    // In the order they were loaded: the last word is the one of the last import.
    const loadedAt = (r: RunOfReport) => (r.completed_at ?? r.created_at).getTime();
    const counted = found.filter((r) => this.access.canOpen(r) && r.status !== 'reverted' && !LEFT_NOTHING.includes(r.status) && storedOf(r.reconciliation))
      .sort((a, b) => loadedAt(a) - loadedAt(b) || a.id - b.id);
    const stored = counted.map((r) => ({ run_id: r.id, split_group_id: r.split_group_id, tables: storedOf(r.reconciliation)!.tables }));
    const readable = await this.readableTargets();
    const every = stored.flatMap((r) => r.tables);
    const visible = (line: string): boolean => {
      const base = baseOf(line);
      const own = every.filter((table) => Object.keys(table.lines).some((key) => baseOf(key) === base)).map((table) => table.target_key);
      return own.length > 0 ? own.every((target) => readable.has(target)) : RECONCILIATION_TARGETS[base].some((target) => readable.has(target));
    };
    return { run, found, counted, stored, run_ids: counted.map((r) => r.id), visible, readable, currency };
  }

  private async migration(publicId: string): Promise<Migration> {
    const scope = await this.scope(publicId);
    const { run, found, counted, stored, run_ids, visible, readable, currency } = scope;
    const { store_id } = run;
    const notices: string[] = [];
    const numbers = (runs: readonly RunOfReport[]) => `${runs.length === 1 ? 'La importación' : 'Las importaciones'} ${listed(runs.map((r) => `#${r.number}`))}`;
    const say = (runs: readonly RunOfReport[], one: string, many: string) => {
      if (runs.length > 0) notices.push(`${numbers(runs)} ${runs.length === 1 ? one : many}`);
    };

    const open = found.filter((r) => this.access.canOpen(r));
    say(found.filter((r) => !open.includes(r)), 'es de otra persona y no puedes verla: sus totales no están aquí, y una fila que sale como faltante puede estar cargada en ella.', 'son de otra persona y no puedes verlas: sus totales no están aquí, y una fila que sale como faltante puede estar cargada en ellas.');
    say(open.filter((r) => r.user_id !== run.user_id), 'la hizo otra persona: su informe muestra estos mismos totales.', 'las hizo otra persona: su informe muestra estos mismos totales.');
    const undone = open.filter((r) => r.status === 'reverted');
    say(undone, 'se deshizo: no cuenta en el informe.', 'se deshicieron: no cuentan en el informe.');
    const nothing = (status: string) => open.filter((r) => r.status === status);
    say(nothing('failed'), 'falló y no cargó nada: no cuenta en el informe.', 'fallaron y no cargaron nada: no cuentan en el informe.');
    say(nothing('cancelled'), 'se canceló y no cargó nada: no cuenta en el informe.', 'se cancelaron y no cargaron nada: no cuentan en el informe.');
    say(nothing('expired'), 'venció sin cargarse: no cuenta en el informe.', 'vencieron sin cargarse: no cuentan en el informe.');
    say(counted.filter((r) => r.status === 'partially_reverted'), 'se deshizo en parte después: aquí están los totales del momento de la carga.', 'se deshicieron en parte después: aquí están los totales del momento de la carga.');
    const rest = open.filter((r) => r.status !== 'reverted' && !LEFT_NOTHING.includes(r.status) && !storedOf(r.reconciliation));
    const active = (r: RunOfReport) => isActive(r.status);
    say(rest.filter(active), 'todavía no termina: sus totales no están aquí.', 'todavía no terminan: sus totales no están aquí.');
    say(rest.filter((r) => !active(r)), 'no tiene guardados los totales de su carga y no se puede comparar.', 'no tienen guardados los totales de su carga y no se pueden comparar.');

    say(counted.filter((r) => storedOf(r.reconciliation)?.unkeyed), 'no guardó con qué reconocer un registro repetido: si está en otro archivo o en otra hoja, cuenta cada vez.', 'no guardaron con qué reconocer un registro repetido: si está en otro archivo o en otra hoja, cuenta cada vez.');

    const migration_id = found.find((r) => r.migration_id !== null)?.migration_id ?? null;
    const repeated = await this.repeated(store_id, stored);
    const [saved, [missing, retried], consult] = await Promise.all([
      migration_id === null ? null : this.prisma.import_migrations.findFirst({ where: { id: migration_id }, select: { source_totals: true } }),
      run_ids.length
        ? readResults(this.prisma, store_id, async (tx) => [await missingGroups(tx, store_id, run_ids, repeated.solved), await retriedFigures(tx, store_id, run_ids)] as const)
        : ([[], []] as const),
      run_ids.length ? consultGroups(this.prisma, store_id, run_ids) : [],
    ]);
    const mine = counted.filter((r) => this.access.isAuthor(r)).map((r) => r.id);
    const [tables, sources, failed] = await Promise.all([
      this.prisma.import_tables.findMany({
        where: { run_id: { in: run_ids } },
        select: { id: true, run_id: true, source_id: true, table_key: true, locator: true, target_key: true, deferred_kind: true, unsupported_kind: true },
      }),
      this.prisma.import_sources.findMany({ where: { run_id: { in: run_ids } }, select: { id: true, run_id: true, file_name: true, sha256: true, origin_ref: true, storage_status: true }, orderBy: { id: 'asc' } }),
      // The rows «Corregir» would take (`retryErrors`): seven days later they are purged.
      fixableRuns(this.prisma, store_id, mine),
    ]);

    const every = stored.flatMap((r) => r.tables);
    const all = reconcile({ runs: stored, missing, retried, repeated, declared: totalsWithin((saved?.source_totals ?? {}) as unknown as DeclaredTotals, found.map((r) => r.id)), currency });
    const lines = all.filter((line) => visible(line.key));
    const hidden = [...new Set(all.filter((line) => !visible(line.key)).flatMap((line) => RECONCILIATION_TARGETS[baseOf(line.key)]))]
      .filter((target) => !readable.has(target) && every.some((table) => table.target_key === target));
    if (hidden.length > 0) notices.push(`Tu usuario no puede ver ${listed(hidden.map((target) => IMPORT_TARGET_LABELS[target]))}: ${hidden.length === 1 ? 'su total no está' : 'sus totales no están'} aquí.`);

    // Without saying so, «Cuadra» would seem to be also of them.
    const uncompared = UNCOMPARED_TARGETS.filter((target) => tables.some((table) => table.target_key === target));
    if (uncompared.length > 0) {
      const names = listed(uncompared.map((target) => IMPORT_TARGET_LABELS[target]));
      notices.push(`Este informe no compara ${names}: mira cuántos se cargaron en el detalle de cada importación.`);
    }
    const unsolved = await unsolvedTargets(this.prisma, store_id, run_ids, tables.filter((table) => UNCOMPARED_TARGETS.includes(table.target_key as ImportTargetKey)));
    if (unsolved.length > 0) {
      notices.push(`Hay filas de ${listed(unsolved.map((target) => IMPORT_TARGET_LABELS[target]))} que no se cargaron: por eso el informe dice «Revisar». Corrígelas o míralas en el detalle de cada importación.`);
    }

    const left_out = await leftOutTargets(this.prisma, store_id, run_ids);
    if (left_out.length > 0) {
      notices.push(`Dejaste por fuera en Revisar ${listed(left_out.map(({ target_key, rows }) => `${rows} ${rows === 1 ? 'fila' : 'filas'} de ${IMPORT_TARGET_LABELS[target_key]}`))}: no ${left_out.length === 1 && left_out[0].rows === 1 ? 'está' : 'están'} en Vendix.`);
    }

    const unread = unreadFiles(sources, new Set(tables.map((table) => table.source_id)));
    if (unread.length > 0) {
      const names = listed(unread.map((name) => `«${name}»`));
      notices.push(unread.length === 1
        ? `El archivo ${names} no se pudo leer: lo que trae no está en este informe. Súbelo de nuevo con el mismo nombre y agrega esa importación con «Sumar otras importaciones».`
        : `Los archivos ${names} no se pudieron leer: lo que traen no está en este informe. Súbelos de nuevo con el mismo nombre y agrega esa importación con «Sumar otras importaciones».`);
    }

    const files = new Map<number, string>(sources.map((source) => [source.id, source.file_name]));
    type Table = (typeof tables)[number];
    const byId = new Map<string, Table>(tables.map((table) => [table.id.toString(), table]));
    const byKey = new Map<string, Table>(tables.map((table) => [`${table.run_id}:${table.source_id}:${table.table_key}`, table]));
    const numberOf = new Map<number, number>(counted.map((r) => [r.id, r.number]));
    const imports = counted.map((r): ReconciliationImport => {
      const tally = r.tally as unknown as ImportRunTally | null;
      return {
        public_id: r.public_id,
        number: r.number,
        file_names: sources.filter((source) => source.run_id === r.id).map((source) => source.file_name),
        received: tally?.total.received ?? 0,
        outcomes: { ...(tally?.total.outcomes ?? {}) },
        can_fix: failed.includes(r.id),
        tables: (tally?.tables ?? []).map((table) => ({
          label: `${tableLabel(byId.get(table.table_id))}${table.retry ? ' (reintento)' : ''}`,
          file_name: files.get(table.source_id) ?? '',
          locator: byId.get(table.table_id)?.locator ?? '',
          received: table.received,
          outcomes: table.outcomes,
        })),
      };
    });
    const baseStatus = overallStatus(all);
    // Its totals are the ones of the load: nobody can say they are still there.
    const undoneInPart = counted.some((r) => r.status === 'partially_reverted');
    const hasUnreadableRuns = found.length > open.length;
    const status: ReconciliationStatus =
      unsolved.length > 0 || ((undoneInPart || unread.length > 0) && baseStatus === 'match')
        ? 'review'
        : lines.length === 0
          ? 'no_data'
          : baseStatus === 'review'
            ? 'review'
            : baseStatus === 'match' && (rest.length > 0 || hasUnreadableRuns)
              ? 'no_data'
              : baseStatus;
    // A sheet the person left out is missing too, unless another import of the migration brought it.
    const shaOf = new Map<number, string | null>(sources.map((source) => [source.id, source.sha256]));
    const leftOut = (group: (typeof consult)[number], kind: string): boolean =>
      group.code === IMPORT_OUTCOME_CODES.tableSkipped &&
      !stored.some((r) => r.run_id !== group.run_id && r.tables.some((table) => table.target_key === kind || (table.table_key === group.table_key && table.sha256 === shaOf.get(group.source_id))));
    /** Nobody knows what a hidden sheet has: until another import brings it, it is missing. */
    const hiddenSheet = (group: (typeof consult)[number]): boolean =>
      !stored.some((r) => r.tables.some((table) => table.table_key === group.table_key && table.sha256 === shaOf.get(group.source_id)));
    // What an import that was undone had brought and no other one brings today.
    const taken_back = [
      ...new Set(undone.flatMap((r) => storedOf(r.reconciliation)?.tables ?? []).map((table) => table.target_key)),
    ].filter((target) => !every.some((table) => table.target_key === target)).map((target) => IMPORT_TARGET_LABELS[target]);
    const only_to_consult = [
      ...new Set(
        consult.flatMap((group) => {
          const table = byKey.get(`${group.run_id}:${group.source_id}:${group.table_key}`);
          if (table?.unsupported_kind === 'hidden_sheet') return hiddenSheet(group) ? [table.locator ? `la hoja oculta «${table.locator}»` : 'una hoja oculta'] : [];
          const kind = table?.target_key ?? table?.deferred_kind;
          const waits = !!kind && !table?.unsupported_kind && (group.outcome === 'out_of_scope' || ACCOUNTING_KINDS.has(kind) || leftOut(group, kind));
          return waits ? [tableLabel(table)] : [];
        }),
      ),
    ];
    const not_loaded = [...new Set([...only_to_consult, ...taken_back])];
    const compared = lines.some((line) => line.status !== 'no_data');
    return {
      ...scope,
      solved: repeated.solved,
      view: {
        public_id: run.public_id,
        number: run.number,
        can_edit: this.access.isAuthor(run),
        status,
        subtitle: [
          compared ? 'Comparé los totales con los de tu sistema anterior.' : 'Escribe los totales de tu sistema anterior y los comparo con los de Vendix.',
          ...(only_to_consult.length > 0 ? [`Todavía falta en Vendix, y quedó solo para consultar: ${listed(only_to_consult)}.`] : []),
          ...(taken_back.length > 0 ? [`Ya no está en Vendix, porque se deshizo: ${listed(taken_back)}.`] : []),
        ].join(' '),
        lines,
        imports,
        consult: consult.map((group) => {
          const table = byKey.get(`${group.run_id}:${group.source_id}:${group.table_key}`);
          return {
            import_number: numberOf.get(group.run_id) ?? 0,
            label: tableLabel(table),
            file_name: files.get(group.source_id) ?? '',
            rows: group.rows,
            reason: missingReasonText(group.outcome, group.code),
          };
        }),
        not_loaded,
        notices,
      },
    };
  }

  /**
   * The same record in two tables of the migration. With only one of each
   * kind there is nothing to look for, and neither among the parts of a book.
   */
  private repeated(store_id: number, runs: readonly CountedRun[]): Promise<RepeatedRecords> {
    const all = runs.flatMap((run) => run.tables.map((table) => ({ ...table, run_id: run.run_id, part: `${table.sha256}|${table.table_key}` })));
    // A part loaded again is still of its book.
    const whole = new Map(all.flatMap((table) => (table.whole ? [[table.part, table.whole] as const] : [])));
    const tables = all.map((table) => ({ ...table, file: whole.get(table.part) ?? table.part, kinds: new Set(Object.keys(table.lines).map(baseOf)) }));
    const shared = tables.filter((table) => tables.some((other) => other !== table && (other.file !== table.file || other.part === table.part) && [...other.kinds].some((kind) => table.kinds.has(kind))));
    if (shared.length === 0) return Promise.resolve(NO_REPEATED);
    return this.repeats.get(JSON.stringify([store_id, runs]), async () => {
      const { rows, alone, over } = await readResults(this.prisma, store_id, (tx) => sharedRecords(tx, store_id, shared, MAX_REPEATED));
      const found = repeatedRecords(rows.map(({ table, ...row }) => ({ ...row, file: shared[table].file, part: shared[table].part })), runs.map((run) => run.run_id));
      // One of each file that is only there says enough: how many they are changes nothing.
      const only = new Set([
        ...alone.map(({ table, line }) => `${line}\n${shared[table].file}`),
        ...over.flatMap((table) => Object.keys(shared[table].lines).map((line) => `${line}\n${shared[table].file}`)),
      ]);
      const chains = [...only].map((one) => {
        const [line, file] = one.split('\n');
        return { line, said: [{ file, amount: null }] };
      });
      return { ...found, chains: [...found.chains, ...chains], over: [...new Set(over.flatMap((table) => [...shared[table].kinds]))] };
    });
  }

  /** Targets whoever asks may read; the ones of the books, with the rule of the books. */
  private async readableTargets(): Promise<Set<ImportTargetKey>> {
    const viewer = this.access.context();
    const books = booksReader(viewer, this.fiscalScope);
    const readable = new Set<ImportTargetKey>();
    for (const target of new Set(Object.values(RECONCILIATION_TARGETS).flat())) {
      if (!importCanReadTarget(target, viewer.permissions ?? [], !!viewer.is_super_admin)) continue;
      if (!SHARED_BOOKS.includes(target) || (await books(target))) readable.add(target);
    }
    return readable;
  }

  private async missing(migration: Pick<Migration, 'run' | 'run_ids' | 'found' | 'solved' | 'currency'>, line: string, offset: number, limit: number): Promise<{ data: ReconciliationMissingRow[]; total: number }> {
    const viewer = this.access.context();
    const { run, run_ids } = migration;
    if (run_ids.length === 0) return { data: [], total: 0 };
    const archive = !!viewer.is_super_admin || (viewer.permissions ?? []).includes(IMPORT_PERMISSIONS.archive_read);
    const rows = await readResults(this.prisma, run.store_id, (tx) => missingRows(tx, run.store_id, run_ids, line, { offset, limit, archive, solved: migration.solved }));
    const [runs, sources, tables] = rows.length === 0 ? [[], [], []] : await Promise.all([
      this.prisma.import_runs.findMany({ where: { id: { in: run_ids } }, select: { id: true, public_id: true, number: true } }),
      this.prisma.import_sources.findMany({ where: { run_id: { in: run_ids } }, select: { id: true, file_name: true } }),
      this.prisma.import_tables.findMany({
        where: { run_id: { in: run_ids } },
        select: { id: true, run_id: true, source_id: true, table_key: true, locator: true, target_key: true, deferred_kind: true, unsupported_kind: true, is_payroll: true, column_map: true, decided_by: true },
      }),
    ]);
    const tableOf = (row: (typeof rows)[number]) => tables.find((t) => t.run_id === row.run_id && t.source_id === row.source_id && t.table_key === row.table_key);
    // A sheet of employees moved to another module still asks for the permission of Nómina: its rows count, their names stay out.
    const shown = new Set(rows.map(tableOf));
    const payroll = new Set<bigint>();
    for (const from of migration.found.filter((r) => rows.some((row) => row.run_id === r.id))) {
      for (const id of await hiddenPayrollTables(this.prisma, from, tables.filter((t) => t.run_id === from.id && shown.has(t)), viewer)) payroll.add(id);
    }
    return {
      total: rows[0]?.total ?? 0,
      data: rows.map((row) => {
        const from = runs.find((r) => r.id === row.run_id);
        const table = tableOf(row);
        return {
          line,
          line_label: lineLabel(line),
          import_public_id: from?.public_id ?? '',
          import_number: from?.number ?? 0,
          file_name: sources.find((source) => source.id === row.source_id)?.file_name ?? '',
          locator: table?.locator ?? '',
          row_number: row.row_number,
          document: table && payroll.has(table.id) ? null : row.document,
          amount: isCountLine(line) || row.amount === null ? null : new Prisma.Decimal(row.amount).toFixed(),
          amount_text: isCountLine(line) ? null : row.amount === null ? 'No se pudo leer' : figureText(row.amount, isMoneyLine(line), migration.currency),
          outcome: row.outcome,
          reason: missingReasonText(row.outcome, row.failure_code),
        };
      }),
    };
  }

  /** The rows of every line for the files. A row is of its amount and of its units: both lines list it. */
  private async allMissing(migration: Migration): Promise<ReconciliationMissing> {
    const lines = migration.view.lines.filter(({ key, missing_rows }) => missing_rows > 0 && !key.endsWith(':all'));
    // Ten thousand products do not leave out the invoice of the portfolio.
    const share = shareRows(lines.map(({ missing_rows }) => missing_rows), MAX_FILE_ROWS);
    const rows: ReconciliationMissingRow[] = [];
    for (const [i, { key }] of lines.entries()) if (share[i] > 0) rows.push(...(await this.missing(migration, key, 0, share[i])).data);
    return {
      rows,
      total: lines.reduce((n, { missing_rows }) => n + missing_rows, 0),
      cut: lines.flatMap(({ label, missing_rows: total }, i) => (share[i] < total ? [{ label, shown: share[i], total }] : [])),
    };
  }

  private async issued(store_id: number): Promise<{ store: string; tz: string; at: Date }> {
    const [store, tz] = await Promise.all([
      this.prisma.stores.findFirst({ where: { id: store_id }, select: { name: true } }),
      resolveStoreTimezone(this.prisma, store_id),
    ]);
    return { store: store?.name ?? '', tz, at: new Date() };
  }
}

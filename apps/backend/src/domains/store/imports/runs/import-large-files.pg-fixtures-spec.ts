/* eslint-disable @typescript-eslint/no-explicit-any */
/* The large files of u6-12 over the REAL graph and a disposable Postgres.
 * `-spec.ts`: out of the production build and out of jest's test match. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getQueueToken } from '@nestjs/bullmq';
import type { TestingModule } from '@nestjs/testing';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { DefaultChartOfAccountsSeederService } from '@common/services/default-chart-of-accounts-seeder.service';
import { FiscalProcessReadinessService } from '@common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { HelpersModule } from '@common/helpers/helpers.module';
import { S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { StorageModule } from '../../../../storage.module';
import { AccountMappingService } from '../../accounting/account-mappings/account-mapping.service';
import { FiscalPeriodsService } from '../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService } from '../../accounting/journal-entries/journal-entries.service';
import { InventoryCostingModule } from '../../inventory/shared/inventory-costing.module';
import { JournalEntriesImportTargetsRegistrar } from '../adapters/accounting/journal-entries-import-targets.registrar';
import { ImportAnalyzeProcessor } from '../analysis/import-analyze.processor';
import { bulkImportApp } from '../apply/import-apply.module.fakes-spec';
import { ImportApplyPermissionsReader } from '../apply/import-apply.ports';
import { ImportApplyProcessor } from '../apply/import-apply.processor';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { IMPORT_ANALYZE_QUEUE, IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
import { importRunPrefix } from '../ingest/import-ingest.service';
import { InMemoryS3Double } from '../ingest/testing/in-memory-s3.double';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportsController } from '../imports.controller';
import { ImportRunLimitsService } from './import-run-limits.service';
import { ImportYearSplitService } from './import-year-split.service';

export interface LargeStore {
  organization_id: number;
  store_id: number;
  user_id: number;
  entity: number;
}
export interface LargeRun {
  id: number;
  public_id: string;
}
interface Job {
  id: string;
  name: string;
  queue: string;
  data: any;
}

const migration = (name: string): string =>
  fs.readFileSync(path.resolve(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] = [
  ...(migration('20270315090000_import_gateway_tables_v2').match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? []),
  ...(migration('20260511170000_chart_of_accounts_per_entity_uniqueness').match(/CREATE UNIQUE INDEX IF NOT EXISTS[^;]*;/g) ?? []),
  ...(migration('20270306090100_drop_legacy_org_unique_indexes').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_[^"]*number[^"]*"[^;]*;/g) ?? []),
  ...(migration('20260517170000_add_invoice_accounting_entity_scope').match(/CREATE UNIQUE INDEX IF NOT EXISTS "accounting_entries_source_entity_uq"[^;]*;/g) ?? []),
];

/** `bulkImportApp` answers `null` for what it does not find: here none of these may be a double. */
const REAL = [S3Service, JournalEntriesService, FiscalPeriodsService, FiscalScopeService, AccountMappingService, FiscalProcessReadinessService, ImportStagingDecisionsService];

export const LARGE_PERMISSIONS = [
  'store:imports:use',
  'store:accounting:journal_entries:create',
  'store:accounting:journal_entries:post',
  'store:accounting:fiscal_periods:create',
];

/** The application with its two workers in this process: what is queued runs when the spec pumps it. */
export class LargeFilesWorld {
  readonly bucket = new InMemoryS3Double({ versioned: true });
  readonly jobs: Job[] = [];
  /** Runs before each job: a throw = the worker that takes it dies. */
  before: ((job: Job) => void | Promise<void>) | null = null;
  /** A job that fails for good ends there, as in the queue, instead of failing the spec. */
  mayFail = false;
  /** What the workers said last: jest keeps the logs of Nest quiet. */
  said = '';
  /** Times the states of an archive started over because its import changed. */
  startedOver = 0;
  granted: readonly string[] | 'all' = LARGE_PERMISSIONS;
  private sequence = 0;
  /** Steps between parts still under way: they start from an event nobody awaits. */
  private moving = 0;
  private readonly tag = `${process.pid}${Date.now().toString(36)}`;

  private constructor(readonly app: TestingModule) {}

  static async open(): Promise<LargeFilesWorld> {
    Object.assign(process.env, { AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'AKIATESTKEY', AWS_SECRET_ACCESS_KEY: 'test-secret', AWS_S3_BUCKET: 'test-bucket', IMPORT_ARCHIVE_SECRET: 'spec-secret-of-the-archive-0123456789' });
    const { app, mocked } = await bulkImportApp([InventoryCostingModule, StorageModule, HelpersModule]);
    const missing = REAL.filter((service) => mocked.includes(service.name));
    if (missing.length) throw new Error(`doubles where the real one is needed: ${missing.map((service) => service.name).join(', ')}`);
    const world = new LargeFilesWorld(app);
    // Some modules bring their own `S3Service`: they all speak to the same bucket.
    const modules: Map<string, { providers: Map<unknown, { instance: object }> }> = (app as any).container.getModules();
    for (const { providers } of modules.values()) {
      const service = providers.get(S3Service)?.instance;
      if (service) world.bucket.installOn(service);
    }
    // u6-30 registers it in the module; here only the spec does.
    const registry = world.get(ImportTargetRegistry);
    if (!registry.has('journal_entries')) {
      new JournalEntriesImportTargetsRegistrar(
        registry, world.get(StorePrismaService), world.get(JournalEntriesService), world.get(FiscalPeriodsService),
        world.get(FiscalScopeService), world.get(AccountMappingService), world.get(FiscalProcessReadinessService),
      ).onModuleInit();
    }
    for (const sql of INDEXES) await world.db().$executeRawUnsafe(sql);
    for (const name of [IMPORT_ANALYZE_QUEUE, IMPORT_APPLY_QUEUE]) {
      const queue = app.get(getQueueToken(name), { strict: false }) as any;
      queue.add = async (job: string, data: any, options: { jobId?: string } = {}) => {
        const id = options.jobId ?? `job-${++world.sequence}`;
        world.jobs.push({ id, name: job, queue: name, data });
        return { id };
      };
      queue.getJob = async (id: string) => (world.jobs.some((j) => j.id === id) ? { getState: async () => 'waiting', remove: async () => undefined } : null);
    }
    const hear = (text: unknown) => (world.said = String(text));
    for (const worker of [ImportAnalyzeProcessor, ImportApplyProcessor]) Object.assign(world.get(worker as any) as object, { logger: { log: hear, debug: hear, warn: hear, error: hear } });
    Object.assign(world.get(ImportArchiveWriterService), { logger: { log: hear, debug: hear, error: hear, warn: (text: string) => { hear(text); if (text.includes('its states start over')) world.startedOver += 1; } } });
    // Its slots are counted in Redis.
    Object.assign(world.get(ImportRunLimitsService), { acquireAnalysisSlot: async () => true, releaseAnalysisSlot: async () => undefined });
    const { periods } = world;
    const advance = periods.advance.bind(periods);
    periods.advance = async (group) => {
      world.moving += 1;
      await advance(group).finally(() => (world.moving -= 1));
    };
    world.get(ImportApplyPermissionsReader).current = async () => world.granted as any;
    return world;
  }

  async close(): Promise<void> {
    await this.get(StorePrismaService).$disconnect();
    await this.app.close();
  }

  get<T>(token: abstract new (...args: any[]) => T): T {
    return this.app.get(token as any, { strict: false });
  }
  db = (): any => this.get(StorePrismaService).withoutScope() as any;
  get periods(): ImportYearSplitService {
    return this.get(ImportYearSplitService);
  }
  as<T>(store: LargeStore, fn: () => Promise<T>, permissions: readonly string[] = LARGE_PERMISSIONS): Promise<T> {
    const { entity: _entity, ...tenant } = store;
    return RequestContextService.runIsolated({ ...tenant, app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions } as any, fn);
  }

  async store(): Promise<LargeStore> {
    const slug = `u612-${this.tag}-${++this.sequence}`;
    const org = await this.db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const store = await this.db().stores.create({ data: { organization_id: org.id, name: slug, slug: `s-${slug}`, tax_id: `9${Date.now() % 100_000_000}${this.sequence}` } });
    const user = await this.db().users.create({
      data: { organization_id: org.id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Contador', last_name: 'A', password: 'not-a-real-hash' },
    });
    const scope = { organization_id: org.id, store_id: store.id };
    const entity = await this.get(FiscalScopeService).resolveAccountingEntityForFiscal(scope);
    const out = { ...scope, user_id: user.id, entity: entity.id };
    await this.as(out, () => new DefaultChartOfAccountsSeederService(this.get(GlobalPrismaService), this.get(FiscalScopeService)).seed(scope));
    return out;
  }

  /** A run whose file is already in S3, as the browser leaves it. */
  async upload(store: LargeStore, file_name: string, body: Buffer, mime = 'text/csv', extra: Record<string, unknown> = {}): Promise<LargeRun> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const last = await this.db().import_runs.aggregate({ where: { store_id: store.store_id }, _max: { number: true } });
    const run = await this.db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: (last._max.number ?? 0) + 1, status: 'uploaded', expires_at: new Date(Date.now() + 72 * 3_600_000), ...extra },
    });
    const sha256 = createHash('sha256').update(body).digest('hex');
    const s3_key = `${importRunPrefix({ ...tenant, public_id: run.public_id })}${sha256}`;
    this.bucket.seed(s3_key, body, mime);
    await this.db().import_sources.create({ data: { ...tenant, run_id: run.id, s3_key, sha256, size_bytes: BigInt(body.length), mime, file_name, storage_status: 'stored' } });
    return { id: run.id, public_id: run.public_id };
  }

  row = (run: { id: number }): Promise<any> => this.db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  view = async (store: LargeStore, run: LargeRun) => this.as(store, async () => this.get(ImportRunViewService).view(await this.row(run)));
  async analyze(store: LargeStore, run: LargeRun): Promise<void> {
    const { revision } = await this.row(run);
    await this.as(store, () => this.get(ImportsController).analyze(run.public_id, { revision } as any));
    await this.pump();
  }
  async choose(store: LargeStore, run: LargeRun, mode: 'archive' | 'periods'): Promise<void> {
    const { revision } = await this.row(run);
    await this.as(store, () => this.periods.choose(run.public_id, { mode, revision }));
    await this.pump();
  }
  async confirm(store: LargeStore, run: LargeRun): Promise<void> {
    const { revision } = await this.row(run);
    await this.as(store, () => this.get(ImportsController).confirm(run.public_id, { revision } as any));
    await this.pump();
  }
  /** Cards of the run that ask something of the person. */
  cards = async (store: LargeStore, run: LargeRun): Promise<any[]> =>
    (await this.as(store, () => this.get(ImportStagingDecisionsService).list(run.id))).filter((d: any) => d.status === 'open' && d.impact === 'high');
  /** Answers every card as the person would, until none is left. */
  async answer(store: LargeStore, run: LargeRun, choices: Record<string, string>): Promise<string[]> {
    const asked: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const [card] = await this.cards(store, run);
      if (!card) break;
      const value = choices[card.kind];
      if (!value) throw new Error(`no answer for ${card.kind}: ${JSON.stringify(card.options)}`);
      asked.push(card.kind);
      const { revision } = await this.row(run);
      await this.as(store, () => this.get(ImportStagingService).decide(run.public_id, card.id, { revision, value }));
    }
    return asked;
  }

  /** Runs what is queued, and what that queues, until nothing moves. */
  async pump(): Promise<void> {
    for (let quiet = 0; quiet < 3; ) {
      const job = this.jobs.shift();
      if (!job) {
        await new Promise((done) => setTimeout(done, 40));
        quiet = this.moving ? 0 : quiet + 1;
        continue;
      }
      quiet = 0;
      await this.work(job);
    }
  }

  async work(job: Job): Promise<void> {
    await this.before?.(job);
    const processor = (job.queue === IMPORT_ANALYZE_QUEUE ? this.get(ImportAnalyzeProcessor) : this.get(ImportApplyProcessor)) as any;
    const live = { ...job, updateData: async (data: any) => void (live.data = data), moveToDelayed: async () => undefined };
    await processor.process(live, 'token').catch(async (error: unknown) => {
      if (this.mayFail && error instanceof UnrecoverableError) return;
      if (!(error instanceof DelayedError)) {
        const [last] = await this.db().import_runs.findMany({ where: { status: 'failed' }, orderBy: { updated_at: 'desc' }, take: 1, select: { stage_progress: true } });
        throw new Error(`${(error as Error)?.message ?? error} · ${this.said} · ${JSON.stringify(last?.stage_progress)}`);
      }
      this.jobs.push({ id: job.id, name: job.name, queue: job.queue, data: live.data });
    });
  }

  /** The parts of a file, in order. */
  parts = async (run: { id: number }): Promise<any[]> => {
    const { split_group_id } = await this.row(run);
    return this.db().import_runs.findMany({ where: { split_group_id }, orderBy: [{ split_part: 'asc' }, { id: 'asc' }] });
  };
  entries = (store: LargeStore): Promise<any[]> =>
    this.db().accounting_entries.findMany({
      where: { accounting_entity_id: store.entity, source_type: 'import_journal' },
      include: { accounting_entry_lines: true },
      orderBy: { id: 'asc' },
    });
}

export interface Line {
  date: string;
  voucher: string;
  account: string;
  note: string;
  debit: number;
  credit: number;
}
export const LEDGER_HEADERS = ['Fecha', 'Comprobante', 'Cuenta', 'Detalle', 'Débito', 'Crédito'];

/**
 * A book of `rows` lines from 2022 on: vouchers of two to five lines, with
 * cents, one after another through every day of the years.
 */
export function* ledger(rows: number, years = [2022, 2023, 2024, 2025]): Generator<Line> {
  const start = Date.UTC(years[0], 0, 1);
  const days = Math.round((Date.UTC(years[years.length - 1] + 1, 0, 1) - start) / 86_400_000);
  const costs = ['510506', '513525', '519530', '613505'];
  for (let line = 0, voucher = 1; line < rows; voucher += 1) {
    let size = 2 + (voucher % 4);
    if (rows - line - size < 2) size = rows - line;
    const date = new Date(start + Math.min(days - 1, Math.floor((line / rows) * days)) * 86_400_000).toISOString().slice(0, 10);
    const amount = 1_000 + (voucher % 977) * 13.25;
    const common = { date, voucher: `CD-${String(voucher).padStart(6, '0')}`, note: `Movimiento ${voucher}` };
    for (let i = 0; i < size - 1; i += 1) yield { ...common, account: costs[i % costs.length], debit: amount + i, credit: 0 };
    yield { ...common, account: '110505', debit: 0, credit: (size - 1) * amount + ((size - 1) * (size - 2)) / 2 };
    line += size;
  }
}

const money = (n: number): string => (n ? n.toFixed(2).replace('.', ',') : '');
export const lineCells = (l: Line): string[] => [l.date.split('-').reverse().join('/'), l.voucher, l.account, l.note, money(l.debit), money(l.credit)];
export function ledgerCsv(lines: Iterable<Line>): Buffer {
  const out = [LEDGER_HEADERS.join(';')];
  for (const line of lines) out.push(lineCells(line).join(';'));
  return Buffer.from(`${out.join('\n')}\n`, 'utf8');
}
export function sumsByYear(lines: Iterable<Line>): Map<string, { rows: number; debit: string; credit: string }> {
  const cents = new Map<string, { rows: number; debit: number; credit: number }>();
  for (const { date, debit, credit } of lines) {
    const year = date.slice(0, 4);
    const sum = cents.get(year) ?? { rows: 0, debit: 0, credit: 0 };
    cents.set(year, { rows: sum.rows + 1, debit: sum.debit + Math.round(debit * 100), credit: sum.credit + Math.round(credit * 100) });
  }
  return new Map([...cents].map(([year, s]) => [year, { rows: s.rows, debit: (s.debit / 100).toFixed(2), credit: (s.credit / 100).toFixed(2) }]));
}

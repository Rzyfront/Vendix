/* eslint-disable @typescript-eslint/no-explicit-any */
import { Catch, HttpException, ValidationPipe, type ArgumentsHost, type INestApplication } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import type { HarnessStore, TwoStoreHarness } from '../../../../../test/imports/two-store.harness';
import { importSourceArchiveKey } from '../cleanup/import-archive-key';
import { FakeRedis } from '../apply/import-apply.fakes-spec';
import { ImportSourceArchiveReleaseService } from '../cleanup/import-source-archive-release.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportArchiveAttachmentsController } from './attachments/import-archive-attachments.controller';
import { ImportArchiveAttachmentsRepository } from './attachments/import-archive-attachments.repository';
import { ImportArchiveAttachmentsService } from './attachments/import-archive-attachments.service';
import { ImportArchiveErasureController } from './erasure/import-archive-erasure.controller';
import { ImportArchiveErasureRepository } from './erasure/import-archive-erasure.repository';
import { ImportArchiveSetErasureService } from './erasure/import-archive-set-erasure.service';
import { ImportArchiveStoreLock } from './erasure/import-archive-store-lock';
import { ImportPersonErasureService } from './erasure/import-person-erasure.service';
import { ImportArchiveController } from './import-archive.controller';
import { ImportArchiveExportProcessor } from './import-archive-export.processor';
import { ImportArchiveExportService, type ImportArchiveExportJobData } from './import-archive-export.service';
import { ImportArchiveQueryService } from './import-archive-query.service';
import { ImportArchiveWriterService } from './import-archive-writer.service';
import { ImportArchiveRepository } from './import-archive.repository';
import { ImportSourceArchiveService } from './import-source-archive.service';
import { CustomerSalesHistoryController } from './sales-history/customer-sales-history.controller';
import { CustomerSalesHistoryService } from './sales-history/customer-sales-history.service';
import { ownTransaction, sha, versionedS3 } from './import-archive.world-spec';

/**
 * World of the u6-04 and u6-14 specs: the real routes with their guard,
 * services, writer and audit over the transaction of the harness. Doubles: the
 * bucket, the queue and Redis. The `-spec.ts` suffix keeps it out of the production build and out of
 * jest's test match (`.spec.ts`).
 */
export const READ = 'store:imports:archive:read';
export const EXPORT = 'store:imports:archive:export';
export const PAYROLL = ['store:payroll:employees:read', 'store:payroll:runs:read'];
export const OWNER = ['store:imports:use', 'store:imports:read', READ, EXPORT, ...PAYROLL];

/** The owner, and whoever they let delete (u6-00b). */
export const DELETE = 'store:imports:archive:delete';

export interface Outcome {
  outcome: string;
  failure_code?: string;
  entity?: string;
  entity_id?: number;
}

export interface KeptSheet {
  /** The header and its rows. */
  lines: string[][];
  table?: Record<string, unknown>;
  result?: (row: number) => Outcome | null;
}

/** A 500 nobody expected says why in the output of the spec. */
@Catch()
class UnexpectedErrors extends BaseExceptionFilter {
  override catch(error: any, host: ArgumentsHost): void {
    if (!(error instanceof HttpException) || error.getStatus() === 500) process.stderr.write(`[500] ${error?.stack ?? error}\n`);
    super.catch(error, host);
  }
}

/** BullMQ as the service sees it. */
export class MemoryQueue {
  readonly jobs = new Map<string, any>();
  private last = 0;
  readonly add = jest.fn(async (name: string, data: ImportArchiveExportJobData, opts: any) => {
    // What goes to Redis: nothing that JSON does not keep.
    const job: any = { id: opts.jobId, name, data: JSON.parse(JSON.stringify(data)), opts, progress: 0, finishedOn: undefined, state: 'waiting', timestamp: (this.last = Math.max(this.last + 1, Date.now())) };
    job.getState = async () => job.state;
    job.updateProgress = async (value: number) => void (job.progress = value);
    job.remove = async () => {
      if (job.state === 'active') throw new Error(`Job ${job.id} could not be removed because it is locked by another worker`);
      this.jobs.delete(job.id);
    };
    this.jobs.set(job.id, job);
    return job;
  });
  readonly getJob = async (id: string) => this.jobs.get(id);
  readonly getJobs = async (states: string[]) => [...this.jobs.values()].filter((job) => states.includes(job.state));
}

/** `sheet_rows`: rows that fit in a sheet of Excel, to cut one without a million of them. */
export async function archiveQueryWorld(h: TwoStoreHarness, sheet_rows?: number) {
  const client: any = new Proxy(h.tx as any, {
    get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => Promise<unknown>) => ownTransaction(h.tx, fn) : target[prop]),
  });
  const prisma: any = new Proxy(client, { get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]) });
  const { s3, bucket, hooks } = versionedS3();
  const alerts = { capture: jest.fn() };
  const quiet = <T>(service: T): T => Object.assign(service as object, { logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }) as T;
  const writer = quiet(new ImportArchiveWriterService(new ImportArchiveRepository(prisma), s3, alerts as any));
  const access = new ImportRunAccessService(prisma);
  const query = quiet(new ImportArchiveQueryService(prisma, access, s3, new AuditService(prisma), alerts as any));
  const queue = new MemoryQueue();
  const downloads = quiet(new ImportArchiveExportService(queue as any, query, access, s3, prisma, sheet_rows));
  const processor = quiet(new ImportArchiveExportProcessor(downloads));

  const audit = new AuditService(prisma);
  const lock = quiet(new ImportArchiveStoreLock(new FakeRedis() as any));
  const release = quiet(new ImportSourceArchiveReleaseService(prisma, s3, alerts as any));
  const originals = quiet(new ImportSourceArchiveService(prisma, s3, new FakeRedis() as any, release, access, audit, alerts as any));
  const files = new ImportArchiveAttachmentsRepository(prisma);
  const attachments = quiet(new ImportArchiveAttachmentsService(files, query, access, s3, lock, alerts as any));
  const erasure = new ImportArchiveErasureRepository(prisma);
  const sets_erasure = quiet(new ImportArchiveSetErasureService(erasure, files, attachments, query, originals, downloads, lock, s3));
  const people = quiet(new ImportPersonErasureService(erasure, files, attachments, query, originals, downloads, access, lock, s3));

  /** Who asks. */
  const who = { user_id: h.a.user_id, store_id: h.a.store_id, organization_id: h.a.organization_id, permissions: OWNER as string[] };
  const as = (store: HarnessStore, permissions: string[] = OWNER, user_id = store.user_id) =>
    Object.assign(who, { store_id: store.store_id, organization_id: store.organization_id, user_id, permissions });

  const module = await Test.createTestingModule({
    controllers: [ImportArchiveController, ImportArchiveAttachmentsController, ImportArchiveErasureController, CustomerSalesHistoryController],
    providers: [
      { provide: ImportArchiveQueryService, useValue: query },
      { provide: ImportArchiveExportService, useValue: downloads },
      { provide: CustomerSalesHistoryService, useValue: new CustomerSalesHistoryService(prisma, access, query, new AuditService(prisma)) },
      { provide: ImportArchiveAttachmentsService, useValue: attachments },
      { provide: ImportArchiveSetErasureService, useValue: sets_erasure },
      { provide: ImportPersonErasureService, useValue: people },
      ResponseService,
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } }));
  // What the JWT guard and the context interceptor leave for the handler.
  app.use((req: any, _res: unknown, next: () => void) => {
    req.user = { id: who.user_id, roles: [], permissions: who.permissions.map((name) => ({ name, path: '', method: 'GET', status: 'active' })) };
    void RequestContextService.runIsolated({ ...who, roles: [], is_super_admin: false, is_owner: false, request_id: 'u604' } as any, async () => next());
  });
  app.useGlobalFilters(new UnexpectedErrors(app.getHttpAdapter()));
  // One server for the whole case: one per request ends now and then in a «socket hang up».
  await app.listen(0, '127.0.0.1');

  /** An import that loaded `sheets` (one CSV each), with its originals kept and its archive not written. */
  async function load(store: HarnessStore, sheets: KeptSheet[], run_values: Record<string, any> = {}) {
    const run = await h.createRun(store, run_values);
    const own = { run_id: run.id, store_id: run.store_id, organization_id: run.organization_id };
    await h.tx.import_tables.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
    await h.tx.import_sources.deleteMany({ where: { run_id: run.id, store_id: run.store_id } });
    const sources: number[] = [];
    for (const [i, { lines, table = {}, result = () => ({ outcome: 'created' }) }] of sheets.entries()) {
      const body = Buffer.from(lines.map((cells) => cells.join(';')).join('\n'));
      const { id } = await h.tx.import_sources.create({
        data: {
          ...own, file_name: `archivo-${i + 1}.csv`, mime: 'text/csv', sha256: sha(body), size_bytes: BigInt(body.length),
          storage_status: 'deleted', archived_at: new Date(),
        },
      });
      const archive_key = importSourceArchiveKey(run, id);
      bucket.seed(archive_key, body, 'text/csv');
      await h.tx.import_sources.updateMany({ where: { id, store_id: run.store_id }, data: { archive_key } });
      const received = lines.length - 1;
      await h.tx.import_tables.create({
        data: {
          ...own, source_id: id, table_key: 's1', locator: `Hoja ${i + 1}`, status: 'ready',
          column_map: lines[0].map((header, column_index) => ({ column_index, header })),
          row_ledger: { received, first_row: 2, last_row: received + 1, discarded: [] },
          ...table,
        } as any,
      });
      const outcomes = Array.from({ length: received }, (_, at) => ({ row_number: at + 2, outcome: result(at + 2) })).filter((o) => o.outcome);
      if (outcomes.length) {
        await h.tx.import_row_outcomes.createMany({ data: outcomes.map(({ row_number, outcome }) => ({ ...own, source_id: id, table_key: 's1', row_number, ...outcome! })) });
      }
      sources.push(id);
    }
    return { run, sources };
  }

  /** The same, with its archive written by the real writer. */
  async function keep(store: HarnessStore, sheets: KeptSheet[], run_values: Record<string, any> = {}) {
    const { run, sources } = await load(store, sheets, { archive_status: 'pending', ...run_values });
    const written = await writer.execute({ id: run.id, store_id: run.store_id });
    if (written !== 'complete') throw new Error(`archive ${written}: ${JSON.stringify(alerts.capture.mock.calls)}`);
    const sets = await h.tx.import_archives.findMany({ where: { run_id: run.id, store_id: run.store_id }, orderBy: { id: 'asc' } });
    return { run, sources, sets: sets.map((s) => s.id) };
  }

  const audits = (action: string) => h.tx.audit_logs.findMany({ where: { action }, orderBy: { id: 'asc' } });
  /** The worker takes the job. */
  const work = async (job: any) => {
    job.state = 'active';
    try {
      const done = await processor.process(job);
      Object.assign(job, { state: 'completed', returnvalue: done, finishedOn: Date.now() });
      return done;
    } catch (error) {
      job.state = 'failed';
      throw error;
    }
  };
  return { app, prisma, s3, bucket, hooks, alerts, writer, query, queue, downloads, processor, originals, lock, people, as, load, keep, audits, work };
}

/** Sales of the previous system: number, document of the customer, date and total. */
export const SALES = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Vendedor'];
export const SALES_TABLE = { unsupported_kind: 'historical_sales', source_system: 'siigo' };

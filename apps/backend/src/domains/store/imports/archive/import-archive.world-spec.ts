/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'crypto';
import type { ConfigService } from '@nestjs/config';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';
import { FakeRedis } from '../apply/import-apply.fakes-spec';
import { ImportCleanupService } from '../cleanup/import-cleanup.service';
import { ImportSourceArchiveReleaseService } from '../cleanup/import-source-archive-release.service';
import { ImportSourceDisposalService } from '../cleanup/import-source-disposal.service';
import { MemoryImportDb } from '../cleanup/testing/import-cleanup-memory.double';
import { importSourceS3Key } from '../contracts/imports-contract';
import { InMemoryS3Double } from '../ingest/testing/in-memory-s3.double';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportSourceArchiveService } from './import-source-archive.service';

/**
 * World of the u6-01 specs, in memory: the real `S3Service` over a versioned
 * bucket and the real confirmation, archive, release and retention services.
 * The `-spec.ts` suffix keeps it out of the production build and out of
 * jest's test match (`.spec.ts`).
 */
export const A = { organization_id: 2, store_id: 4, user_id: 11 };
export const T0 = new Date('2026-12-01T10:00:00.000Z');
export const hours = (n: number) => new Date(T0.getTime() + n * 3_600_000);
export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

let seq = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;

/** The `$transaction` of a service inside the one of the harness: what it sets for itself ends with it. */
export async function ownTransaction<T>(tx: any, fn: (tx: any) => Promise<T>): Promise<T> {
  const done = await fn(tx);
  for (const plan of ['enable_nestloop', 'enable_mergejoin']) await tx.$executeRawUnsafe(`SET LOCAL ${plan} = on`);
  return done;
}

/** The real `S3Service` over a versioned bucket in memory. */
export function versionedS3() {
  const env: Record<string, string> = {
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIATESTKEY',
    AWS_SECRET_ACCESS_KEY: 'test-secret',
    AWS_S3_BUCKET: 'test-bucket',
  };
  const s3 = new S3Service({ get: (k: string) => env[k] } as unknown as ConfigService, new S3PathHelper());
  (s3 as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const bucket = new InMemoryS3Double({ versioned: true });
  bucket.installOn(s3);
  /** Runs before every S3 command: a throw = S3 down; anything else = a race. */
  const hooks: { before?: (name: string, input: any) => void | Promise<void> } = {};
  const send = bucket.send.bind(bucket);
  bucket.send = async (command: unknown) => {
    await hooks.before?.((command as object).constructor.name, (command as any).input);
    return send(command);
  };
  return { s3, bucket, hooks };
}

/** The real «Importar» over a preview that can be confirmed (its rules have their own spec). */
export function confirmService(
  prisma: any,
  archive: ImportSourceArchiveService,
  launcher: { launch: jest.Mock },
  mode: { confirm: string } = { confirm: 'load' },
): ImportRunLifecycleService {
  const view = {
    view: jest.fn(async () => ({ confirm_mode: mode.confirm, tables: [], missing_permissions: [], can_confirm: true })),
    tables: jest.fn(async () => []),
    loadRowLimit: () => null,
    scopedTables: () => [],
    historyToLoad: async () => null,
    hasAiTables: () => false,
  };
  return new ImportRunLifecycleService(
    prisma,
    {} as any,
    new ImportRunAccessService(prisma),
    view as any,
    {} as any,
    {} as any,
    launcher as any,
    archive,
  );
}

export function buildArchiveWorld() {
  const mem = new MemoryImportDb();
  const client = mem.client();
  const prisma = { ...client, withoutScope: () => client } as any;
  const { s3, bucket, hooks } = versionedS3();
  const redis = new FakeRedis();
  const audit = { log: jest.fn(async () => undefined) };
  const alerts = { capture: jest.fn() };
  const quiet = <T>(service: T): T => {
    (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    return service;
  };
  const release = quiet(new ImportSourceArchiveReleaseService(prisma, s3, alerts as any));
  const disposal = quiet(new ImportSourceDisposalService(prisma, s3, undefined, audit as any, alerts as any));
  const cleanup = quiet(new ImportCleanupService(prisma, s3, disposal, release));
  const access = new ImportRunAccessService(prisma);
  const archive = quiet(new ImportSourceArchiveService(prisma, s3, redis as any, release, access, audit as any, alerts as any));
  const launcher = { launch: jest.fn(async () => undefined) };
  const mode = { confirm: 'load' };
  const lifecycle = confirmService(prisma, archive, launcher, mode);

  const run = (extra: Record<string, unknown> = {}) =>
    mem.insert('import_runs', {
      public_id: uuid(),
      number: mem.tables.import_runs.length + 1,
      store_id: A.store_id,
      organization_id: A.organization_id,
      user_id: A.user_id,
      origin: 'importer',
      status: 'ready',
      revision: 3,
      context: {},
      needs_input_reason: null,
      failure_code: null,
      split_group_id: null,
      parent_run_id: null,
      completed_at: null,
      expires_at: null,
      vex_row_reservation: null,
      created_at: new Date(),
      updated_at: new Date(),
      ...extra,
    }) as any;

  /** A source of `r` with `body` in `imports/`, as the upload leaves it. */
  const source = (r: any, body: Buffer, extra: Record<string, unknown> = {}) => {
    const key = importSourceS3Key(r.organization_id, r.store_id, r.public_id, sha(body));
    bucket.seed(key, body, 'text/csv');
    return mem.insert('import_sources', {
      run_id: r.id,
      store_id: r.store_id,
      organization_id: r.organization_id,
      s3_key: key,
      sha256: sha(body),
      size_bytes: BigInt(body.length),
      file_name: 'inventario.csv',
      mime: 'text/csv',
      storage_status: 'stored',
      delete_reason: null,
      delete_attempts: 0,
      deleted_at: null,
      origin_ref: null,
      chat_attachment_kept: null,
      chat_attachment_s3_keys: null,
      archive_key: null,
      archive_version_id: null,
      archived_at: null,
      archive_deleted_at: null,
      archive_deleted_by: null,
      created_at: r.created_at,
      updated_at: r.created_at,
      ...extra,
    }) as any;
  };

  const as = <T>(permissions: string[], fn: () => Promise<T>, who: Record<string, any> = A) =>
    RequestContextService.runIsolated(
      { is_super_admin: false, is_owner: false, roles: [], permissions, request_id: 'u601', ...who } as any,
      fn,
    );
  const confirm = (r: any) => as(['store:imports:use'], () => lifecycle.confirm(r.public_id, { revision: r.revision }));
  const rowOf = (table: string, id: number) => mem.tables[table].find((x) => x.id === id) as any;
  const archiveKeys = () => bucket.liveKeys().filter((k) => k.startsWith('imports-archive/'));
  return {
    mem, prisma, s3, bucket, hooks, redis, audit, alerts, release, disposal, cleanup, access, archive, launcher,
    lifecycle, mode, run, source, as, confirm, rowOf, archiveKeys,
  };
}

export async function refused(promise: Promise<unknown>, status: number, code?: string): Promise<VendixHttpException> {
  const error = await promise.then(
    () => {
      throw new Error(`expected HTTP ${status}`);
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(VendixHttpException);
  expect((error as VendixHttpException).getStatus()).toBe(status);
  if (code) expect((error as any).errorCode).toBe(code);
  return error as VendixHttpException;
}

export const ARCHIVE_FILE = Buffer.from('sku;nombre;cantidad\nA-1;Café;5\nA-2;Té;7\n');

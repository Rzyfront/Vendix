/* eslint-disable @typescript-eslint/no-explicit-any */
import { VexiAttachmentsService } from '../../../vexi/vexi-attachments.service';
import { importRunS3Prefix, importSourceS3Key } from '../../contracts/imports-contract';
import { ImportCleanupService } from '../import-cleanup.service';
import { ImportSourceArchiveReleaseService } from '../import-source-archive-release.service';
import { ImportSourceDisposalService } from '../import-source-disposal.service';
import { MemoryImportDb, MemoryVersionedS3 } from './import-cleanup-memory.double';

/**
 * Two tenants, a versioned bucket and the real services of u2-06 wired on
 * the in-memory doubles: `ImportCleanupService` (hourly sweep),
 * `ImportSourceDisposalService` and `VexiAttachmentsService`.
 */
export const TENANT_A = { organization_id: 2, store_id: 4, user_id: 11 } as const;
export const TENANT_B = { organization_id: 3, store_id: 5, user_id: 12 } as const;
export type Tenant = { organization_id: number; store_id: number; user_id: number };

const SHA = 'a'.repeat(64);
let seq = 0;
const uuid = (): string => {
  seq++;
  return `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
};

export function buildWorld(now: Date) {
  const mem = new MemoryImportDb();
  let clock = now;
  mem.now = () => clock;
  const s3 = new MemoryVersionedS3();
  const audit = { log: jest.fn(async (entry: any) => mem.insert('audit_logs', entry)) };
  const alerts = { capture: jest.fn() };
  const attachments = new VexiAttachmentsService(mem.prisma(), s3 as any);
  (attachments as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const disposal = new ImportSourceDisposalService(
    mem.prisma(),
    s3 as any,
    attachments,
    audit as any,
    alerts as any,
  );
  (disposal as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const archives = new ImportSourceArchiveReleaseService(mem.prisma(), s3 as any, alerts as any);
  (archives as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  // Its SQL has its own spec on Postgres (`import-retention.service.spec.ts`).
  const retention = { sweep: jest.fn(async () => ({ errors: [] })) };
  const cleanup = new ImportCleanupService(mem.prisma(), s3 as any, disposal, archives, retention as any);
  (cleanup as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  function run(tenant: Tenant, status: string, extra: Record<string, unknown> = {}) {
    return mem.insert('import_runs', {
      public_id: uuid(),
      number: mem.tables.import_runs.length + 101,
      store_id: tenant.store_id,
      organization_id: tenant.organization_id,
      user_id: tenant.user_id,
      origin: 'importer',
      status,
      needs_input_reason: null,
      failure_code: null,
      apply_job_id: null,
      split_group_id: null,
      split_part: null,
      completed_at: null,
      expires_at: null,
      vex_row_reservation: null,
      created_at: clock,
      updated_at: clock,
      ...extra,
    });
  }

  /** A stored source with its original (2 versions) and `pages/` in S3. */
  function source(
    r: Record<string, any>,
    extra: Record<string, unknown> = {},
    opts: { keyRun?: Record<string, any>; pages?: number; putObjects?: boolean } = {},
  ) {
    const keyRun = opts.keyRun ?? r;
    const key = importSourceS3Key(keyRun.organization_id, keyRun.store_id, keyRun.public_id, SHA);
    const row = mem.insert('import_sources', {
      run_id: r.id,
      store_id: r.store_id,
      organization_id: r.organization_id,
      s3_key: key,
      s3_version_id: 'v-head',
      sha256: SHA,
      file_name: 'clientes.xlsx',
      size_bytes: BigInt(10),
      storage_status: 'stored',
      delete_reason: null,
      delete_attempts: 0,
      deleted_at: null,
      origin_ref: null,
      chat_attachment_kept: null,
      chat_attachment_s3_keys: null,
      split_group_id: r.split_group_id ?? null,
      created_at: clock,
      updated_at: clock,
      ...extra,
    });
    if (opts.putObjects !== false) {
      s3.put(key, 2);
      const prefix = importRunS3Prefix(keyRun.organization_id, keyRun.store_id, keyRun.public_id);
      for (let n = 1; n <= (opts.pages ?? 2); n++) {
        s3.put(`${prefix}pages/${row.id}-${n}.jpg`);
        s3.put(`${prefix}pages/${row.id}-${n}.txt`);
      }
    }
    return row;
  }

  /** A Vex chat attachment (original + derived text) of a tenant. */
  function attachment(tenant: Tenant, extra: Record<string, unknown> = {}) {
    const id = Number(extra.id ?? 700 + mem.tables.ai_attachments.length);
    const base = `organizations/org-${tenant.organization_id}/stores/tienda-${tenant.store_id}/ai-attachments`;
    const row = mem.insert('ai_attachments', {
      id,
      store_id: tenant.store_id,
      organization_id: tenant.organization_id,
      user_id: tenant.user_id,
      conversation_id: 1,
      s3_key: `${base}/${id}.pdf`,
      derived_text_key: `${base}/derived/${id}.json`,
      mime_type: 'application/pdf',
      size_bytes: 10,
      original_name: 'factura.pdf',
      linked_entity_type: null,
      linked_entity_id: null,
      stored_file_id: null,
      ...extra,
    });
    s3.put(row.s3_key, 2);
    if (row.derived_text_key) s3.put(row.derived_text_key);
    return row;
  }

  const prefixOf = (r: Record<string, any>) =>
    importRunS3Prefix(r.organization_id, r.store_id, r.public_id);
  const sourceRow = (id: number) => mem.tables.import_sources.find((s) => s.id === id) as any;
  const runRow = (id: number) => mem.tables.import_runs.find((s) => s.id === id) as any;
  const attachmentRow = (id: number) => mem.tables.ai_attachments.find((a) => a.id === id) as any;
  const setNow = (d: Date) => {
    clock = d;
  };

  return {
    mem,
    s3,
    audit,
    alerts,
    attachments,
    disposal,
    cleanup,
    run,
    source,
    attachment,
    prefixOf,
    sourceRow,
    runRow,
    attachmentRow,
    setNow,
  };
}

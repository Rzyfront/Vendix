/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomUUID } from 'crypto';
import { VendixHttpException } from '@common/errors';
import { AIToolRegistry, toolPreviewHash, type ToolExecutionOptions } from '../../../../../ai-engine/tools/ai-tool-registry';
import { createImportTools } from '../../../../../ai-engine/tools/domains/import.tools';
import { ImportPlanCapabilitiesService } from '../../ai/import-plan-capabilities.service';
import { IMPORT_TARGET_PERMISSIONS, type FieldSpec } from '../../contracts/imports-contract';
import { ImportIngestService } from '../../ingest/import-ingest.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { ImportStagingWriterService } from '../../staging/import-staging-writer.service';
import { ImportStagingService } from '../../staging/import-staging.service';
import { MemoryDb, MemoryStagingRepository, asUser, fakeHandler, fakeRegistry, memoryPrisma } from '../../staging/testing/staging-memory.double';
import { AgentImportCounterService } from '../agent-import-counter.service';
import { ImportVexEligibility } from '../import-vex-eligibility';
import { MemoryAgentImportRedis } from './agent-import-redis.double';

/**
 * Real services of the importer and the real registry of tools over the
 * in-memory staging (u5-11, u5-12a). `onAnalyze` is the worker of the analysis.
 */

export const LOAD = [
  ...new Set(
    (['customers', 'products', 'suppliers', 'chart_of_accounts', 'inventory_adjustments', 'employees', 'expenses'] as const).flatMap((t) =>
      Object.values(IMPORT_TARGET_PERMISSIONS[t].load).flatMap((list) => [...(list ?? [])]),
    ),
  ),
];
export const USE = 'store:imports:use';
export const STORE_A = { store_id: 1, organization_id: 10 };
export const ANA = { ...STORE_A, user_id: 100, permissions: [USE, ...LOAD] };
export const LUIS = { ...STORE_A, user_id: 200, permissions: [USE, 'store:imports:read', ...LOAD] };
export const STORE_B = { store_id: 2, organization_id: 10, user_id: 100, permissions: [USE, ...LOAD] };
export type Who = typeof ANA;

const field = (key: string, label: string, required = false): FieldSpec => ({ key, label, type: 'string', required, synonyms: [] });
const handlers = () => [
  fakeHandler({
    key: 'customers',
    fields: [field('first_name', 'Nombre', true), field('document_number', 'Número de documento'), field('email', 'Correo')],
    matchKeys: [['document_number']],
  }),
  fakeHandler({
    key: 'products',
    fields: [field('name', 'Nombre', true), field('sku', 'SKU'), field('quantity', 'Cantidad')],
    matchKeys: [['sku']],
    movements: ['create', 'update', 'upsert', 'price_update', 'initial_stock'],
  }),
  fakeHandler({ key: 'employees', fields: [field('first_name', 'Nombre', true), field('document_number', 'Documento'), field('email', 'Correo')], matchKeys: [['document_number']] }),
  fakeHandler({ key: 'serial_numbers', fields: [field('serial_number', 'Serial', true), field('sku', 'SKU', true)], matchKeys: [['serial_number']] }),
  fakeHandler({ key: 'expenses', fields: [field('description', 'Concepto', true), field('amount', 'Valor', true), field('date', 'Fecha')] }),
  fakeHandler({ key: 'chart_of_accounts', fields: [field('code', 'Código', true), field('name', 'Nombre')], movements: ['chart_upsert'] }),
];

export const HEADERS = ['Nombres', 'NIT', 'Correo'];
export const customerRow = (i: number) => [`Persona${i} Apellido${i}`, `9001234${String(i).padStart(3, '0')}`, `persona${i}@correo.co`];
export const CUSTOMER_MAP = ['first_name', 'document_number', 'email'].map((name, column_index) => ({
  column_index, header: HEADERS[column_index], field: name, decided_by: 'rule',
}));

export const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const ESTIMATE = { tokens: 1000, tokens_with_margin: 1200, plan_month_percent: 3, by_source: [] };

export function world(opts: { cap?: number } = {}) {
  const db = new MemoryDb();
  const prisma = {
    ...memoryPrisma(db),
    store_settings: { findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })) },
  };
  const cap = opts.cap ?? 100_000;
  const pool = {
    used: 0,
    available: cap,
    getStatus: jest.fn(async () => ({ windows: [{ key: 'month', tokens_cap: cap, tokens_used: pool.used }] })),
    consume: jest.fn(async (_store: number, tokens: number) => {
      pool.used += tokens;
      pool.available -= tokens;
    }),
  };
  /** The live card of u4-04: a stored estimate next to a balance that moves. */
  const aiConsent = {
    forView: jest.fn(async (run: any) => ({
      ai_consent: run.ai_consent
        ? { ...run.ai_consent, available_state: 'ok', available: pool.available, percent_of_available: Math.round((1200 / pool.available) * 100) }
        : null,
      actions: run.needs_input_reason === 'ai_consent' ? ['read_all', 'skip_ai'] : null,
      balance: null,
    })),
    balance: jest.fn(),
  };
  const repo = new MemoryStagingRepository(db);
  const registry = fakeRegistry(handlers());
  const access = new ImportRunAccessService(prisma as any);
  const decisions = new ImportStagingDecisionsService(prisma as any);
  const validation = new ImportStagingValidationService(prisma as any, repo as any, registry, decisions);
  const plan = new ImportPlanCapabilitiesService(pool as any);
  /** Files already loaded, by source (u5-10). */
  const repeated = new Map<number, any>();
  const duplicates = { duplicatesOf: jest.fn(async () => repeated) };
  const view = new ImportRunViewService(
    prisma as any, repo as any, registry, decisions, access, plan, aiConsent as any, undefined, undefined, duplicates as any,
  );
  const staging = new ImportStagingService(prisma as any, repo as any, registry, access, view, validation, decisions);
  const writer = new ImportStagingWriterService(prisma as any, repo as any, access, validation, decisions);

  const objects = new Map<string, Buffer>();
  const s3 = {
    downloadFile: jest.fn(async (key: string) => objects.get(key)),
    hashObject: jest.fn(async (key: string) => ({
      sha256: createHash('sha256').update(objects.get(key)!).digest('hex'),
      size: objects.get(key)!.length,
    })),
    copyObjectEncrypted: jest.fn(async (from: string, to: string) => {
      objects.set(to, objects.get(from)!);
      return { versionId: 'v1' };
    }),
    putObjectEncrypted: jest.fn(async (key: string, body: Buffer) => {
      objects.set(key, body);
      return { versionId: 'v1' };
    }),
  };
  /** Like `VexiAttachmentsService`: another store's or person's attachment is not found. */
  const files: { id: number; store_id: number; user_id: number; original_name: string; mime_type: string; s3_key: string }[] = [];
  const attachments = {
    findAttachmentForAgent: jest.fn(async (id: number) => {
      const ctx = access.context();
      return (files.find((f) => f.id === id && f.store_id === ctx.store_id && f.user_id === ctx.user_id) ?? null) as any;
    }),
  };
  const attach = (id: number, original_name: string, mime_type = XLSX, owner: Who = ANA) => {
    objects.set(`vex/${id}`, Buffer.from(`file ${id}`));
    files.push({ id, store_id: owner.store_id, user_id: owner.user_id, original_name, mime_type, s3_key: `vex/${id}` });
    return `att_${id}`;
  };

  let worker: (run: any) => Promise<void> = async () => undefined;
  const queued: { name: string; revision: number }[] = [];
  const queue = {
    add: jest.fn(async (name: string, data: any) => {
      queued.push({ name, revision: data.revision });
      await worker(await access.reload({ id: data.run_id }));
    }),
  };
  const launcher = { launch: jest.fn(async () => undefined) };
  const archive = { secure: jest.fn(async () => []), discardIfEnded: jest.fn(async () => undefined) };
  const ingest = new ImportIngestService(s3 as any, attachments as any);
  const redis = new MemoryAgentImportRedis();
  const counter = new AgentImportCounterService(redis as any);
  const lifecycle = new ImportRunLifecycleService(
    prisma as any, queue as any, access, view, decisions, ingest, launcher as any, archive as any, undefined, counter,
  );

  let number = 0;
  const insertRun = (data: Record<string, unknown> = {}) => {
    const now = new Date();
    return db.insert('import_runs', {
      public_id: randomUUID(), ...STORE_A, user_id: ANA.user_id, number: ++number, origin: 'vex', status: 'uploaded', revision: 0,
      created_at: now, expires_at: new Date(now.getTime() + 24 * 3_600_000), confirmed_revision: null, completed_at: null,
      undo_until: null, close_reason: null, failure_code: null, split_group_id: null, split_part: null, stage_progress: [], row_count: null,
      ...data,
    });
  };
  const runs = {
    create: jest.fn(async (input: any) => {
      const { store_id, organization_id, user_id } = access.context();
      return insertRun({ store_id, organization_id, user_id, origin: input.origin, context: input.context ?? null }) as any;
    }),
    cancel: jest.fn(async (publicId: string) => {
      const { import_runs } = prisma;
      await import_runs.updateMany({ where: { public_id: publicId }, data: { status: 'cancelled' } });
      return {} as any;
    }),
  };

  const eligibility = new ImportVexEligibility(access, view, lifecycle, counter);
  const tools = createImportTools({ runs, lifecycle, staging, eligibility, access, plan, attachments, prisma: prisma as any });
  let token = 0;
  const confirmations = { issue: jest.fn(async () => `token-${++token}`), redeem: jest.fn(async () => 'ok') };
  const toolRegistry = new AIToolRegistry(confirmations as any);
  toolRegistry.registerMany(tools);

  /** What the card shows; `null` token = nothing to approve. */
  const propose = (name: string, args: Record<string, unknown>, who: Who = ANA, options: ToolExecutionOptions = {}): Promise<{ preview: any; token: string | null; message: string }> =>
    asUser(who, async () => {
      const error = await toolRegistry.executeTool(name, args, options).then(
        (out) => { throw new Error(`se ejecutó sin aprobar: ${out}`); },
        (e: unknown) => e,
      );
      const body = (error as VendixHttpException).getResponse?.() as any;
      if (body?.error_code !== 'AI_AGENT_005') throw error;
      const details = body.details ?? body;
      return { preview: details.preview, token: details.confirmation_token ?? null, message: String(body.message) };
    });
  /** The person approves the card they saw. */
  const approve = async (name: string, args: Record<string, unknown>, who: Who = ANA, conversationId?: number, options: ToolExecutionOptions = {}): Promise<any> => {
    const card = await propose(name, args, who, { conversationId, ...options });
    if (!card.token) throw new Error(`sin tarjeta: ${card.message}`);
    return asUser(who, async () =>
      JSON.parse(
        await toolRegistry.executeTool(name, args, {
          confirmationToken: card.token!, expectedPreviewHash: toolPreviewHash(card.preview), conversationId, ...options,
        }),
      ),
    );
  };
  const status = (public_id: string, who: Who = ANA, options: ToolExecutionOptions = {}): Promise<any> =>
    asUser(who, async () => JSON.parse(await toolRegistry.executeTool('import_status', { public_id }, options)));

  /** What the worker leaves: one table of `rows` with its map, and the run in review. */
  const stage = async (run: any, rows: string[][], table: Record<string, unknown> = {}) => {
    const source = db.rows('import_sources', { run_id: run.id })[0] ?? db.insert('import_sources', {
      run_id: run.id, store_id: run.store_id, organization_id: run.organization_id, sha256: 'a'.repeat(64), file_name: 'x.xlsx',
      size_bytes: BigInt(10), format_class: 'sheet', mime: XLSX, storage_status: 'stored',
    });
    const key = { source_id: source.id, table_key: (table.table_key as string) ?? 's1' };
    const id = (await writer.ensureTable(run, { ...key, locator: 'Hoja 1', layout: 'grid' }))!;
    Object.assign(db.rows('import_tables', { id })[0], { target_key: 'customers', movement: 'create', column_map: CUSTOMER_MAP, ...table });
    await writer.writeRows(run, { id, ...key }, rows.map((cells, i) => ({ row_number: i + 1, cells })));
    await writer.prepareTable(run, id);
    return id;
  };
  const settle = async (run: any, state: Record<string, unknown> = { status: 'ready' }) => {
    Object.assign(db.rows('import_runs', { id: run.id })[0], state);
    await decisions.settle(await access.reload(run));
  };
  /** A run already analyzed, as `import_status` finds it. */
  const ready = (rows: string[][], table: Record<string, unknown> = {}, state?: Record<string, unknown>) =>
    asUser(ANA, async () => {
      const run = insertRun({ status: 'analyzing' });
      const tableId = await stage(run, rows, table);
      await settle(run, state);
      return { run: db.rows('import_runs', { id: run.id })[0], tableId };
    });
  return {
    db, pool, prisma, redis, counter, eligibility, repeated, staging, view, tools, toolRegistry, confirmations, runs, lifecycle, launcher, queued, queue, objects, attachments, access, decisions,
    attach, propose, approve, status, stage, settle, ready, insertRun, onAnalyze: (fn: typeof worker) => (worker = fn),
  };
}

export const customers = (n: number) => Array.from({ length: n }, (_, i) => customerRow(i + 1));
export const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(VendixHttpException);
  return error as VendixHttpException;
};


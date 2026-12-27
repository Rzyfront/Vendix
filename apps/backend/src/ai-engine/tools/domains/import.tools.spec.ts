/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomUUID } from 'crypto';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { ImportPlanCapabilitiesService } from '../../../domains/store/imports/ai/import-plan-capabilities.service';
import { CustomersImportTargetAdapter } from '../../../domains/store/imports/adapters/party/customers-import-target.adapter';
import { CustomersImportTarget } from '../../../domains/store/imports/adapters/party/party-import-target.handler';
import { ImportCascadeService } from '../../../domains/store/imports/classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../../domains/store/imports/classify/cascade/target-catalog';
import { IMPORT_LIMITS, IMPORT_VEX_START_WAIT_MS } from '../../../domains/store/imports/contracts/import-decisions';
import { IMPORT_TARGET_PERMISSIONS, type FieldSpec } from '../../../domains/store/imports/contracts/imports-contract';
import { useImportScope } from '../../../domains/store/imports/contracts/testing/import-scope.testing';
import { ImportIngestService } from '../../../domains/store/imports/ingest/import-ingest.service';
import { TableNormalizer } from '../../../domains/store/imports/normalize/table-normalizer';
import { ImportTargetRegistry } from '../../../domains/store/imports/registry/import-target-registry';
import { ImportRunAccessService } from '../../../domains/store/imports/staging/import-run-access.service';
import { ImportRunLifecycleService } from '../../../domains/store/imports/staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../../domains/store/imports/staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../../domains/store/imports/staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../../../domains/store/imports/staging/import-staging-validation.service';
import { ImportStagingWriterService } from '../../../domains/store/imports/staging/import-staging-writer.service';
import { ImportStagingService } from '../../../domains/store/imports/staging/import-staging.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeHandler,
  fakeRegistry,
  memoryPrisma,
} from '../../../domains/store/imports/staging/testing/staging-memory.double';
import { AIToolRegistry, toolPreviewHash } from '../ai-tool-registry';
import * as toolFactories from '../index';
import { createImportTools } from './import.tools';

/**
 * u5-11 (odd/tasks/importador-universal.md §10.2).
 *
 * Como dueño o administrador de una tienda en Vex, quiero adjuntar mi Excel en
 * el chat, ver qué se va a cargar y aprobarlo, para pasar mis datos sin salir
 * de la conversación; y cuando hay inventario, contabilidad o lectura con IA,
 * quiero que Vex me lleve al Importador sin gastar mi saldo.
 *
 * Real services of the importer over the in-memory staging; the worker of the
 * analysis is `onAnalyze`.
 */

const LOAD = [
  ...new Set(
    (['customers', 'products', 'suppliers', 'chart_of_accounts', 'inventory_adjustments'] as const).flatMap((t) =>
      Object.values(IMPORT_TARGET_PERMISSIONS[t].load).flatMap((list) => [...(list ?? [])]),
    ),
  ),
];
const USE = 'store:imports:use';
const STORE_A = { store_id: 1, organization_id: 10 };
const ANA = { ...STORE_A, user_id: 100, permissions: [USE, ...LOAD] };
const LUIS = { ...STORE_A, user_id: 200, permissions: [USE, 'store:imports:read', ...LOAD] };
const STORE_B = { store_id: 2, organization_id: 10, user_id: 100, permissions: [USE, ...LOAD] };
type Who = typeof ANA;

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
    movements: ['create', 'update', 'upsert', 'initial_stock'],
  }),
  fakeHandler({ key: 'chart_of_accounts', fields: [field('code', 'Código', true), field('name', 'Nombre')], movements: ['chart_upsert'] }),
];

const HEADERS = ['Nombres', 'NIT', 'Correo'];
const customerRow = (i: number) => [`Persona${i} Apellido${i}`, `9001234${String(i).padStart(3, '0')}`, `persona${i}@correo.co`];
const CUSTOMER_MAP = ['first_name', 'document_number', 'email'].map((name, column_index) => ({
  column_index, header: HEADERS[column_index], field: name, decided_by: 'rule',
}));

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ESTIMATE = { tokens: 1000, tokens_with_margin: 1200, plan_month_percent: 3, by_source: [] };

function world(opts: { cap?: number } = {}) {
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
  const view = new ImportRunViewService(prisma as any, repo as any, registry, decisions, access, plan, aiConsent as any);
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
  const lifecycle = new ImportRunLifecycleService(
    prisma as any, queue as any, access, view, decisions, ingest, launcher as any, archive as any,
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

  const tools = createImportTools({ runs, lifecycle, staging, view, access, plan, attachments, prisma: prisma as any });
  let token = 0;
  const confirmations = { issue: jest.fn(async () => `token-${++token}`), redeem: jest.fn(async () => 'ok') };
  const toolRegistry = new AIToolRegistry(confirmations as any);
  toolRegistry.registerMany(tools);

  /** What the card shows; `null` token = nothing to approve. */
  const propose = (name: string, args: Record<string, unknown>, who: Who = ANA): Promise<{ preview: any; token: string | null; message: string }> =>
    asUser(who, async () => {
      const error = await toolRegistry.executeTool(name, args).then(
        (out) => { throw new Error(`se ejecutó sin aprobar: ${out}`); },
        (e: unknown) => e,
      );
      const body = (error as VendixHttpException).getResponse?.() as any;
      if (body?.error_code !== 'AI_AGENT_005') throw error;
      const details = body.details ?? body;
      return { preview: details.preview, token: details.confirmation_token ?? null, message: String(body.message) };
    });
  /** The person approves the card they saw. */
  const approve = async (name: string, args: Record<string, unknown>, who: Who = ANA, conversationId?: number): Promise<any> => {
    const card = await propose(name, args, who);
    if (!card.token) throw new Error(`sin tarjeta: ${card.message}`);
    return asUser(who, async () =>
      JSON.parse(
        await toolRegistry.executeTool(name, args, {
          confirmationToken: card.token!, expectedPreviewHash: toolPreviewHash(card.preview), conversationId,
        }),
      ),
    );
  };
  const status = (public_id: string, who: Who = ANA): Promise<any> =>
    asUser(who, async () => JSON.parse(await toolRegistry.executeTool('import_status', { public_id })));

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
    db, pool, prisma, tools, toolRegistry, confirmations, runs, lifecycle, launcher, queued, queue, objects, attachments, access, decisions,
    attach, propose, approve, status, stage, settle, ready, insertRun, onAnalyze: (fn: typeof worker) => (worker = fn),
  };
}

const customers = (n: number) => Array.from({ length: n }, (_, i) => customerRow(i + 1));
const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(VendixHttpException);
  return error as VendixHttpException;
};

describe('Herramientas import_* de Vex (u5-11)', () => {
  // Vex opens with O5.
  useImportScope();
  afterEach(() => jest.useRealTimers());

  describe('catálogo y permisos', () => {
    it('son exactamente cuatro: no hay lectura con IA, reanudar, releer ni deshacer', () => {
      const w = world();
      expect(w.tools.map((t) => t.name).sort()).toEqual(['import_confirm', 'import_resolve', 'import_start', 'import_status']);
      expect(w.toolRegistry.get('import_ai_read')).toBeUndefined();
      expect(toolFactories.createImportTools).toBe(createImportTools);
    });

    it('todas piden store:imports:use; solo import_status es lectura y las demás llevan tarjeta', async () => {
      const w = world();
      for (const tool of w.tools) {
        expect(tool.requiredPermissions).toEqual([USE]);
        expect([!!tool.readOnly, !!tool.requiresConfirmation]).toEqual(tool.name === 'import_status' ? [true, false] : [false, true]);
      }
      const { run } = await w.ready(customers(1));
      const outsider = { ...ANA, permissions: LOAD };
      expect((await failure(w.status(run.public_id, outsider))).errorCode).toBe('AI_AGENT_004');
      expect((await failure(w.propose('import_start', { attachment_ids: [w.attach(1, 'a.xlsx')] }, outsider))).errorCode).toBe('AI_AGENT_004');
      expect(w.runs.create).not.toHaveBeenCalled();
    });

    it('una importación de otra tienda no existe; la de un compañero se ve con :read pero no se confirma', async () => {
      const w = world();
      const { run } = await w.ready(customers(2));
      expect((await failure(w.status(run.public_id, STORE_B))).getStatus()).toBe(404);
      expect((await w.status(run.public_id, LUIS)).modules).toHaveLength(1);
      const denied = await failure(w.propose('import_confirm', { public_id: run.public_id, revision: run.revision }, LUIS));
      expect(denied.errorCode).toBe(ErrorCodes.IMPORT_RUN_AUTHOR_ONLY.code);
      expect(w.launcher.launch).not.toHaveBeenCalled();
    });
  });

  describe('import_start', () => {
    it('la tarjeta dice qué se analiza y que no se lee con IA todavía; no crea nada hasta aprobar', async () => {
      const w = world();
      const ids = [w.attach(1, 'clientes.xlsx'), w.attach(2, 'mas.csv', 'text/csv')];
      const { preview, token } = await w.propose('import_start', { attachment_ids: ids });
      expect(token).not.toBeNull();
      expect(preview.message).toBe(
        'Voy a analizar 2 archivos (clientes.xlsx, mas.csv). Reconocer las tablas puede usar una parte pequeña de tu saldo de IA; no se leen PDF escaneados ni fotos con IA todavía. Nada se carga sin que lo confirmes.',
      );
      expect(preview.changes.at(-1)).toMatchObject({ to: 'No se lee con IA todavía' });
      expect(w.runs.create).not.toHaveBeenCalled();
      expect(w.queued).toEqual([]);
    });

    it('un Excel de 120 clientes: resumen, sí, y la carga queda en cola con origen «vex»; 0 tokens con encabezados conocidos', async () => {
      const w = world();
      const classifier = { openBudget: jest.fn(), askPayload: jest.fn() };
      const catalog = new ImportTargetRegistry();
      catalog.register(
        new CustomersImportTarget(
          new CustomersImportTargetAdapter(
            { entity: 'customers', requiredPermission: 'store:customers:create', templateColumns: () => [] } as never,
            {} as never,
          ),
        ),
      );
      const cascade = new ImportCascadeService(
        new RegistryCascadeTargetCatalog(catalog), classifier as never,
        { check: jest.fn(), charge: jest.fn(async () => { await w.pool.consume(1, 320); return { tokens: 320 }; }) } as never,
        undefined, undefined, {},
      );
      w.onAnalyze(async (run) => {
        const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: 'Clientes', rows: [HEADERS, ...customers(120)] });
        const result = await cascade.classify({
          store_id: 1, organization_id: 10, run_id: run.id, run_public_id: run.public_id, user_id: 100, revision: 1, attempt: 1,
          tables: [{ table_id: 't1', source_id: 1, table_key: 's1', locator: 'Clientes', sheet_name: 'Clientes', format: 'sheet', table }],
        } as never);
        expect(result.tables[0].target.key).toBe('customers');
        await w.stage(run, customers(120));
        await w.settle(run);
      });

      const started = await w.approve('import_start', { attachment_ids: [w.attach(1, 'clientes.xlsx')] }, ANA, 77);

      expect(w.runs.create).toHaveBeenCalledWith({ origin: 'vex', context: undefined });
      expect(started).toMatchObject({
        status: 'ready', can_confirm: true, requires_importer: false, handoff: null,
        modules: [{ module: 'Clientes', movement: 'create', create: 120, error: 0, total: 120 }],
        ai: { tokens_used: 0 },
      });
      expect(started.url).toBe(`/admin/settings/imports/${started.public_id}?from=vex&conversation=77`);
      expect(classifier.askPayload).not.toHaveBeenCalled();
      expect(w.pool.used).toBe(0);
      // Only the analysis without AI, once and with the file already stored.
      expect(w.queued).toEqual([{ name: expect.stringMatching(/analy[sz]e/i), revision: 1 }]);
      expect(w.db.rows('import_sources', {})[0].origin_ref).toBe('vex_attachment:1');

      const args = { public_id: started.public_id, revision: started.revision };
      const { preview } = await w.propose('import_confirm', args);
      expect(preview.label).toBe('Cargar 120 registros de la importación #1');
      const done = await w.approve('import_confirm', args);
      expect(done).toMatchObject({ status: 'queued', confirmed_revision: started.revision });
      expect(w.launcher.launch).toHaveBeenCalledTimes(1);
      expect(w.db.rows('import_runs', {})[0]).toMatchObject({ origin: 'vex', status: 'queued', confirmed_by: 100 });
    });

    it('el pool sube solo en los tokens que gastó el clasificador en el análisis', async () => {
      const w = world();
      w.onAnalyze(async (run) => {
        await w.pool.consume(1, 320);
        await w.stage(run, customers(3));
        await w.settle(run, { status: 'ready', counters: { ai_tokens: 320 } });
      });
      const started = await w.approve('import_start', { attachment_ids: [w.attach(1, 'raro.xlsx')] });
      expect(started.ai.tokens_used).toBe(320);
      expect(w.pool.used).toBe(320);
      expect(w.pool.consume).toHaveBeenCalledTimes(1);
      expect(w.queued).toHaveLength(1);
    });

    const scanned = (w: ReturnType<typeof world>, reason: string) =>
      w.onAnalyze(async (run) => {
        Object.assign(w.db.rows('import_sources', { run_id: run.id })[0], { format_class: 'pdf', pages_total: 12, pages_pending: Array.from({ length: 12 }, (_, i) => i + 1) });
        Object.assign(w.db.rows('import_runs', { id: run.id })[0], {
          status: 'needs_input', needs_input_reason: reason, ...(reason === 'ai_consent' ? { ai_consent: { estimate: ESTIMATE, provider_note: null } } : {}),
        });
      });

    it('un PDF escaneado → requires_importer con el estimado guardado y el enlace; ni carril IA ni saldo', async () => {
      const w = world();
      scanned(w, 'ai_consent');
      const started = await w.approve('import_start', { attachment_ids: [w.attach(1, 'factura.pdf', 'application/pdf')] });
      expect(started).toMatchObject({
        status: 'needs_input', requires_importer: true, can_confirm: false,
        handoff: {
          reason: 'ai_consent',
          message: 'Hay 12 páginas por leer con IA: acepta el costo en el Importador',
          url: `/admin/settings/imports/${started.public_id}?from=vex`,
        },
        ai: { estimate: { tokens_with_margin: 1200 }, plan_month_percent: 3, percent_of_available: 1 },
      });
      expect(w.pool.used).toBe(0);
      expect(w.queued).toHaveLength(1);
      expect((await w.propose('import_confirm', { public_id: started.public_id, revision: started.revision })).token).toBeNull();
    });

    it('con tope 0: «Sin IA: clasificarás tú», y el escaneado responde ai_unavailable sin ninguna cifra', async () => {
      const w = world({ cap: 0 });
      scanned(w, 'ai_unavailable');
      const args = { attachment_ids: [w.attach(1, 'factura.pdf', 'application/pdf')] };
      const { preview } = await w.propose('import_start', args);
      expect(preview.message).toContain('Sin IA: clasificarás tú');
      expect(preview.message).not.toContain('saldo');
      const started = await w.approve('import_start', args);
      expect(started.handoff).toMatchObject({ reason: 'ai_unavailable', message: 'Tu plan no incluye saldo de IA: escríbelo a mano en el Importador' });
      expect(started.ai).toEqual({
        plan_enabled: false, tokens_used: 0, estimate: null, plan_month_percent: null, percent_of_available: null, provider_note: null,
      });
    });

    it('un adjunto de otra tienda, de otra persona o que no existe → 404, sin crear la importación', async () => {
      const w = world();
      const mine = w.attach(1, 'mio.xlsx');
      const others = [w.attach(2, 'ajeno.xlsx', XLSX, STORE_B), w.attach(3, 'de-luis.xlsx', XLSX, LUIS), 'att_999', 'x; DROP', '../2'];
      for (const other of others) {
        const error = await failure(w.propose('import_start', { attachment_ids: [mine, other] }));
        expect([error.getStatus(), error.errorCode]).toEqual([404, 'IMPORT_ATTACHMENT_NOT_FOUND']);
      }
      // The chat reports it as a failed tool: here it is the same 404.
      w.attachments.findAttachmentForAgent.mockRejectedValueOnce(new VendixHttpException(ErrorCodes.AI_AGENT_003));
      expect((await failure(w.propose('import_start', { attachment_ids: [mine] }))).getStatus()).toBe(404);
      // Deleted between the card and the approval.
      const start = w.tools.find((t) => t.name === 'import_start')!;
      expect((await failure(asUser(ANA, () => start.handler!({ attachment_ids: ['att_2'] }, {})))).getStatus()).toBe(404);
      expect(w.runs.create).not.toHaveBeenCalled();
    });

    it('text se guarda tal cual como pegado.txt; ni la tarjeta ni la respuesta lo repiten', async () => {
      const w = world();
      w.onAnalyze(async (run) => { await w.stage(run, customers(1)); await w.settle(run); });
      const text = 'Nombres;NIT\nMaría Restrepo;900555111\n';
      const { preview } = await w.propose('import_start', { text });
      const started = await w.approve('import_start', { text });
      expect(JSON.stringify([preview, started])).not.toMatch(/Restrepo|900555111/);
      expect(w.db.rows('import_sources', {})[0]).toMatchObject({ file_name: 'pegado.txt', mime: 'text/plain' });
      expect([...w.objects.values()].map(String)).toEqual([text.trim()]);
    });

    it('text por encima del tope → error de validación, sin tarjeta ni importación', async () => {
      const w = world();
      const args = { text: 'a;b\n'.repeat(IMPORT_LIMITS.freeTextMaxChars / 4 + 1) };
      const refused = await w.propose('import_start', args);
      expect(refused.token).toBeNull();
      expect(refused.message).toBe('El texto pasa de 200.000 caracteres. Súbelo como archivo o divídelo.');
      const start = w.tools.find((t) => t.name === 'import_start')!;
      expect(JSON.parse(await asUser(ANA, () => start.handler!(args, {})))).toMatchObject({ error: refused.message });
      expect(w.runs.create).not.toHaveBeenCalled();
    });

    it('sin nada que importar, con demasiados archivos o con un módulo que no va, lo dice antes de crear', async () => {
      const w = world();
      const refused = async (args: Record<string, unknown>) => (await w.propose('import_start', args)).message;
      expect(await refused({})).toContain('Adjunta al menos un archivo');
      expect(await refused({ text: 'a;b\n1;2', movement: 'create' })).toContain('a qué módulo');
      expect(await refused({ text: 'a;b\n1;2', context: 'customers', movement: 'initial_stock' })).toContain('no admite');
      const many = Array.from({ length: IMPORT_LIMITS.maxFilesPerRun + 1 }, (_, i) => w.attach(i + 1, `${i}.xlsx`));
      expect(await refused({ attachment_ids: many })).toContain('hasta 10 archivos');
      expect(await refused({ text: 'a;b\n1;2', context: 'product_images_zip' })).toContain('/admin/settings/imports/new?context=product_images_zip&from=vex');
      expect(w.runs.create).not.toHaveBeenCalled();
    });

    it('si un archivo falla al copiarse, descarta la importación a medias y no la analiza', async () => {
      const w = world();
      const args = { attachment_ids: [w.attach(1, 'a.xlsx')] };
      w.objects.delete('vex/1');
      const out = await w.approve('import_start', args);
      expect(out.error).toBe('No pudimos empezar la importación. Intenta de nuevo.');
      expect(out.applied).not.toBe(true);
      expect(w.db.rows('import_runs', {})[0].status).toBe('cancelled');
      expect(w.queued).toEqual([]);
    });

    it('un análisis de 60 s responde analyzing a los 45 s, con el enlace', async () => {
      const w = world();
      const args = { attachment_ids: [w.attach(1, 'grande.xlsx')] };
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
      w.onAnalyze(async (run) => {
        setTimeout(() => Object.assign(w.db.rows('import_runs', { id: run.id })[0], { status: 'ready' }), 60_000);
      });
      const began = Date.now();
      let answer: any = null;
      let at = 0;
      const running = w.approve('import_start', args).then((out) => { answer = out; at = Date.now() - began; });
      await jest.advanceTimersByTimeAsync(IMPORT_VEX_START_WAIT_MS - 1_000);
      expect(answer).toBeNull();
      await jest.advanceTimersByTimeAsync(1_000);
      await running;
      expect(at).toBe(45_000);
      expect(answer).toMatchObject({ status: 'analyzing', url: expect.stringContaining(answer.public_id) });
      expect(answer.next_step).toContain('import_status');
    });

    it('dos tarjetas con el saldo cambiando entre ambas tienen el mismo hash', async () => {
      const w = world();
      const args = { attachment_ids: [w.attach(1, 'clientes.xlsx')], context: 'customers' };
      const first = (await w.propose('import_start', args)).preview;
      await w.pool.consume(1, 40_000);
      expect(toolPreviewHash((await w.propose('import_start', args)).preview)).toBe(toolPreviewHash(first));
    });
  });

  describe('import_status', () => {
    it('no trae ningún valor de celda, muestra, encabezado de documento ni dato repetido', async () => {
      const w = world();
      const rows = [['Distribuidora Andina SAS', '900123456', 'ventas@andina.co'], ['Lácteos del Sur SAS', '901234567', 'x@sur.co'], ['Andina Repetida', '900123456', 'y@andina.co']];
      const { run, tableId } = await w.ready(rows, {
        document_header: [{ key: 'supplier_tax_id', label: 'NIT 800777666', value: '800777666' }], locator: 'Clientes de Andina',
      });
      await asUser(ANA, () =>
        w.decisions.ensure(run as any, {
          kind: 'location', table_id: tableId, impact: 'high', options: [{ value: '5', label: 'Bodega de Andina' }], details: { sample: '900123456' },
        } as any),
      );
      const seen = JSON.stringify(await w.status(run.public_id));
      for (const secret of ['Andina', 'Lácteos', '900123456', '901234567', '800777666', '@', 'Nombres']) expect(seen).not.toContain(secret);
      const view = JSON.parse(seen);
      expect(view.modules).toEqual([expect.objectContaining({ module: 'Clientes', total: 3 })]);
      expect(view.decisions.map((d: any) => [d.kind, d.in_chat, d.options])).toEqual(
        expect.arrayContaining([['location', false, undefined]]),
      );
    });

    it('un run fallido se cuenta como tal, no como un fallo de la herramienta', async () => {
      const w = world();
      const run = w.insertRun({ status: 'failed', failure_code: 'file_unreadable' });
      const view = await w.status(run.public_id);
      expect(view).toMatchObject({ status: 'import_failed', failure_code: 'file_unreadable', requires_importer: false });
      expect(view.error).toBeUndefined();
    });

    it('el porcentaje sobre el saldo vivo sí sale aquí', async () => {
      const w = world();
      const { run } = await w.ready(customers(1), {}, { status: 'needs_input', needs_input_reason: 'ai_consent', ai_consent: { estimate: ESTIMATE, provider_note: null } });
      expect((await w.status(run.public_id)).ai.percent_of_available).toBe(1);
      w.pool.available = 2_400;
      expect((await w.status(run.public_id)).ai).toMatchObject({ percent_of_available: 50, plan_month_percent: 3 });
    });
  });

  describe('alto impacto → requires_importer', () => {
    it.each([
      ['stock en una columna', 'stock', { target_key: 'products', movement: 'create', column_map: [
        { column_index: 0, header: 'Nombre', field: 'name', decided_by: 'rule' },
        { column_index: 1, header: 'SKU', field: 'sku', decided_by: 'rule' },
        { column_index: 2, header: 'Cantidad', field: 'quantity', decided_by: 'user', movement: 'initial_stock' },
      ] }],
      ['contabilidad', 'accounting', { target_key: 'chart_of_accounts', movement: 'chart_upsert', column_map: [
        { column_index: 0, header: 'Código', field: 'code', decided_by: 'rule' },
      ] }],
      ['una tabla leída con IA', 'ai_review', { table_key: 'ai-1' }],
    ])('%s: ni tarjeta ni carga', async (_name, reason, table) => {
      const w = world();
      const { run } = await w.ready([['Camisa', 'A1', '5']], table as any);
      expect(await w.status(run.public_id)).toMatchObject({ requires_importer: true, can_confirm: false, handoff: { reason } });
      const args = { public_id: run.public_id, revision: run.revision };
      const refused = await w.propose('import_confirm', args);
      expect(refused.token).toBeNull();
      expect(refused.preview.errorCode).toBe('requires_importer');
      expect(refused.message).toContain(`/admin/settings/imports/${run.public_id}?from=vex`);
      // Even past the card (a batch, a stale approval).
      const confirm = w.tools.find((t) => t.name === 'import_confirm')!;
      expect(JSON.parse(await asUser(ANA, () => confirm.handler!(args, {})))).toMatchObject({ requires_importer: true, error: expect.any(String), handoff: { reason } });
      expect(w.launcher.launch).not.toHaveBeenCalled();
    });
  });

  describe('import_resolve', () => {
    const TARGETS = [{ value: 'customers', label: 'Clientes' }, { value: 'products', label: 'Productos' }, { value: 'chart_of_accounts', label: 'Plan de cuentas' }];
    const withCard = async (w: ReturnType<typeof world>, draft: Record<string, unknown> = {}) => {
      const { run, tableId } = await w.ready(customers(3));
      const card = await asUser(ANA, () =>
        w.decisions.ensure(run as any, { kind: 'target', table_id: tableId, impact: 'low', options: TARGETS, suggested: 'customers', ...draft } as any),
      );
      return { run, id: card.id.toString() };
    };

    it('responde una de bajo impacto con las opciones de import_status', async () => {
      const w = world();
      const { run, id } = await withCard(w);
      const [pending] = (await w.status(run.public_id)).decisions;
      expect(pending).toMatchObject({ id, label: 'A qué módulo va la tabla', table: 1, rows: 3, in_chat: true, suggested: 'customers' });
      expect(pending.options.map((o: any) => o.value)).toEqual(['customers', 'products']);
      const args = { public_id: run.public_id, decisions: [{ decision_id: id, value: 'customers' }] };
      expect((await w.propose('import_resolve', args)).preview.changes).toEqual([
        { field: `decision_${id}`, label: 'A qué módulo va la tabla (tabla 1)', from: null, to: 'Clientes' },
      ]);
      const out = await w.approve('import_resolve', args);
      expect(out).toMatchObject({ resolved: 1, pending_answers: 0, decisions: [], can_confirm: true, revision: run.revision });
      expect(out.revision).toBeGreaterThan(0);
    });

    it('la de stock o contabilidad, o elegir un módulo contable, lleva al Importador y no cambia nada', async () => {
      const w = world();
      const stock = await withCard(w, { kind: 'column_movement', impact: 'high', options: [{ value: 'initial_stock', label: 'Stock inicial' }], suggested: null });
      const target = await withCard(w);
      const before = w.db.rows('import_runs', {}).map((r) => r.revision);
      for (const [card, value, reason] of [[stock, 'initial_stock', 'inventario'], [target, 'chart_of_accounts', 'contabilidad']] as const) {
        const refused = await w.propose('import_resolve', { public_id: card.run.public_id, decisions: [{ decision_id: card.id, value }] });
        expect([refused.token, refused.preview.errorCode]).toEqual([null, 'requires_importer']);
        expect(refused.message).toContain(reason);
      }
      expect(w.db.rows('import_runs', {}).map((r) => r.revision)).toEqual(before);
    });

    it.each([
      ['puc_leaf_mapped', 'accounting', 'Decisión contable'],
      ['puc_nature_conflict', 'accounting', 'Decisión contable'],
      ['format', 'importer_action', 'Cómo leer la columna'],
      // A card another delivery adds: never announced as accounting.
      ['segment', 'importer_action', 'Decisión por responder'],
    ])('la tarjeta «%s» se responde en el Importador con el motivo %s', async (kind, reason, label) => {
      const w = world();
      const { run } = await withCard(w, { kind, impact: 'high' });
      const view = await w.status(run.public_id);
      expect(view).toMatchObject({ requires_importer: true, can_confirm: false, handoff: { reason } });
      expect(view.decisions[0]).toMatchObject({ kind, label, in_chat: false });
    });

    it('una opción inventada o una decisión de otra importación se rechazan', async () => {
      const w = world();
      const a = await withCard(w);
      const b = await withCard(w);
      const ask = (decision_id: string, value: string) => w.propose('import_resolve', { public_id: a.run.public_id, decisions: [{ decision_id, value }] });
      expect((await ask(a.id, 'nada')).message).toContain('Esa opción no está');
      expect((await ask(b.id, 'customers')).message).toContain('ya no está pendiente');
    });
  });

  describe('import_confirm', () => {
    it('el resumen lo arma el servidor: conteos, IA gastada y el día para deshacer en la hora de la tienda', async () => {
      const w = world();
      // 03:00 UTC: still the 24th in Bogotá.
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date('2026-12-25T03:00:00Z') });
      const { run } = await w.ready([...customers(2), ['', '900999888', 'z@z.co']], {}, { status: 'ready', counters: { ai_tokens: 320 } });
      const { preview } = await w.propose('import_confirm', { public_id: run.public_id, revision: run.revision });
      expect(preview.changes.map((c: any) => [c.label, c.to])).toEqual([
        ['Clientes (crear)', '2 nuevos · 1 con error'],
        ['IA usada', '320 tokens'],
        ['Puedes deshacer hasta el', '31/12/2026'],
      ]);
      expect(preview.message).toBe('Puedes deshacer durante 7 días, salvo lo que ya tenga movimientos posteriores.');
    });

    it('dos tarjetas con el saldo y la hora cambiando entre ambas tienen el mismo hash', async () => {
      const w = world();
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'], now: new Date('2026-12-25T15:00:00Z') });
      const { run } = await w.ready(customers(2), {}, { status: 'ready', ai_consent: { estimate: ESTIMATE, provider_note: null } });
      const args = { public_id: run.public_id, revision: run.revision };
      const first = (await w.propose('import_confirm', args)).preview;
      expect(first.changes).toContainEqual({ field: 'ai_estimate', label: 'IA estimada', from: null, to: '1.200 tokens (3 % de tu mes)' });
      await w.pool.consume(1, 90_000);
      jest.setSystemTime(new Date('2026-12-25T18:30:00Z'));
      expect(toolPreviewHash((await w.propose('import_confirm', args)).preview)).toBe(toolPreviewHash(first));
    });

    it('nunca envía ai_review_ack, ni aunque el modelo lo pida', async () => {
      const w = world();
      const confirm = jest.spyOn(w.lifecycle, 'confirm');
      const { run } = await w.ready(customers(2));
      const tool = w.tools.find((t) => t.name === 'import_confirm')!;
      expect(Object.keys(tool.parameters.properties)).toEqual(['public_id', 'revision']);
      await asUser(ANA, () => tool.handler!({ public_id: run.public_id, revision: run.revision, ai_review_ack: true }, {}));
      expect(confirm.mock.calls).toEqual([[run.public_id, { revision: run.revision }]]);
    });

    it('si la importación cambió → 409 IMPORT_RUN_REVISION_CONFLICT, también entre la tarjeta y el sí', async () => {
      const w = world();
      const { run } = await w.ready(customers(2));
      const args = { public_id: run.public_id, revision: run.revision };
      const card = await w.propose('import_confirm', args);
      run.revision += 1;
      expect((await failure(w.propose('import_confirm', args))).errorCode).toBe('IMPORT_RUN_REVISION_CONFLICT');
      const late = await failure(
        asUser(ANA, () => w.toolRegistry.executeTool('import_confirm', args, { confirmationToken: card.token!, expectedPreviewHash: toolPreviewHash(card.preview) })),
      );
      expect([late.getStatus(), late.errorCode]).toEqual([409, 'IMPORT_RUN_REVISION_CONFLICT']);
      expect(w.confirmations.redeem).not.toHaveBeenCalled();
      expect(w.launcher.launch).not.toHaveBeenCalled();
    });

    it('sin permiso para cargar el módulo lo dice y no da tarjeta', async () => {
      const w = world();
      const { run } = await w.ready(customers(2));
      const who = { ...ANA, permissions: [USE] };
      expect((await w.status(run.public_id, who)).blocked_by_permission).toEqual(['Clientes']);
      const refused = await w.propose('import_confirm', { public_id: run.public_id, revision: run.revision }, who);
      expect([refused.token, refused.message]).toEqual([null, 'No tienes permiso para cargar Clientes.']);
    });
  });
});

describe('Hasta O5 (§16.1, §18.4: Vex no entra en B1)', () => {
  it('las herramientas existen, pero no se ofrecen ni se ejecutan aunque el rol tenga el permiso', async () => {
    const w = world();
    expect(w.toolRegistry.getAll().map((t) => t.name)).toContain('import_start');
    const run = w.insertRun({ status: 'ready' });
    expect((await failure(w.status(run.public_id))).errorCode).toBe('AI_AGENT_004');
    // Not a limit of the role: Vex must not answer «tu rol no permite».
    expect(w.toolRegistry.getDeniedPermissions(ANA.permissions)).toEqual([]);
  });

  it('un módulo que aún no se importa lo dice solo mientras siga aplazado', async () => {
    const w = world();
    const start = w.tools.find((t) => t.name === 'import_start')!;
    const preview = await asUser(ANA, () => start.preview!({ text: 'a;b\n1;2', context: 'product_images_zip' }, {}));
    expect(preview).toMatchObject({ status: 'error', message: 'Imágenes de productos: aún no se importa aquí.' });
  });
});

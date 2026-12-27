/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import * as XLSX from 'xlsx';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { sha256Hex } from '../../bulk-uploads/bulk-file-fingerprint.util';
import { BulkUploadLogsService } from '../../bulk-uploads/bulk-upload-logs.service';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { ImportHistoryService } from '../history/import-history.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { MemoryDb, MemoryStagingRepository, asUser, fakeRegistry, memoryPrisma } from '../staging/testing/staging-memory.double';
import { ImportDuplicateFileCheck } from './duplicate-file.check';
import { ImportIngestService } from './import-ingest.service';
import { InMemoryS3Double } from './testing/in-memory-s3.double';

/**
 * u5-10 · aviso de archivo repetido entre vías (ODD §2.2 C4, §11.6; D4).
 *
 * Como dueño que ya cargó un Excel por «Carga con plantilla», quiero que el
 * importador me lo diga al subirlo otra vez, para no cargarlo dos veces.
 *
 * Pasos en pantalla: Ajustes → Importar → soltar el mismo Excel. Se ve «Este
 * archivo ya se cargó el <fecha> por Carga con plantilla», con «Analizar igual»
 * y «Quitar». Si el archivo está en otra importación abierta, no se sube.
 *
 * The real upload, view, history, legacy log and fingerprint services; only
 * Prisma and S3 are in memory. The last block repeats the reads on Postgres:
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/ingest/duplicate-file.check.spec.ts
 */

type Row = Record<string, any>;

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ANA = { store_id: 1, organization_id: 10, user_id: 7 };
const LUIS = { ...ANA, user_id: 8 };
const LUIS_READS = { ...LUIS, permissions: ['store:imports:use', 'store:imports:read'] };
const OTHER_STORE = { store_id: 2, organization_id: 10, user_id: 7 };
const at = (day: number) => new Date(Date.UTC(2026, 11, day, 15));

/** `title` changes the bytes of the file, never its cells («guardado otra vez»). */
function excel(rows: unknown[][], title = 'v1'): Buffer {
  const book = XLSX.utils.book_new();
  book.Props = { Title: title };
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), 'Productos');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const PRODUCTS = [
  ['Nombre', 'SKU', 'Precio'],
  ['Café', 'CAF-1', 12000],
  ['Pan', 'PAN-1', 3000],
];
const FILE = excel(PRODUCTS);
const SAVED_AGAIN = excel(PRODUCTS, 'v2');
const OTHER_FILE = excel([...PRODUCTS, ['Té', 'TE-1', 5000]]);

const LOADED = { status: 'completed', completed_at: at(4), confirmed_at: at(4), counters: { created: 2 } };

/** Prisma `where` with relations, for the reads of this unit. */
function match(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return (cond as Row[]).some((c) => match(row, c));
    const value = row[key] ?? null;
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return value === cond;
    return Object.entries(cond as Row).every(([op, x]) => {
      if (op === 'is') return match(value, x);
      if (op === 'in') return x.includes(value);
      if (op === 'not') return x === null ? value !== null : value !== null && value !== x;
      if (op === 'lt') return value !== null && value < x;
      if (op === 'gt') return value !== null && value > x;
      throw new Error(`operator ${op}`);
    });
  });
}

function world() {
  const db = new MemoryDb();
  const logs: Row[] = [];
  const prisma = memoryPrisma(db);
  /** Like `StorePrismaService`: the store of the context is part of every read. */
  const mine = (row: Row) => row.store_id === RequestContextService.getContext()?.store_id;
  const plain = prisma.import_sources.findMany;
  prisma.import_sources.findMany = jest.fn(async (args: Row) => {
    if (!args.where?.run) return plain(args);
    return db.tables.import_sources
      .map((s) => ({
        ...s,
        run: db.tables.import_runs.find((r) => r.id === s.run_id),
        tables: db.tables.import_tables.filter((t) => t.source_id === s.id),
      }))
      .filter((s) => mine(s) && match(s, args.where));
  });
  prisma.bulk_upload_logs = {
    findMany: jest.fn(async (args: Row) => {
      const seen = new Set<string>();
      return logs
        .filter((l) => mine(l) && match(l, args.where))
        .sort((x, y) => y.created_at - x.created_at)
        .filter((l) => !seen.has(l.file_hash) && seen.add(l.file_hash));
    }),
    findFirst: async (args: Row) => logs.filter(mine).find((l) => match(l, args.where)) ?? null,
    create: async ({ data }: Row) => {
      const row = { id: logs.length + 1, store_id: RequestContextService.getContext()?.store_id, session_id: null, created_at: at(4), ...data };
      logs.push(row);
      return row;
    },
  };

  const env: Row = { AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'AKIATESTKEY', AWS_SECRET_ACCESS_KEY: 'secret', AWS_S3_BUCKET: 'test-bucket' };
  const s3 = new S3Service({ get: (k: string) => env[k] } as unknown as ConfigService, new S3PathHelper());
  const bucket = new InMemoryS3Double({ versioned: true });
  bucket.installOn(s3);

  const access = new ImportRunAccessService(prisma);
  const pool = { getStatus: async () => ({ windows: [{ key: 'month', tokens_cap: 1000 }] }) } as any;
  const check = new ImportDuplicateFileCheck(prisma, new ImportHistoryService(prisma, access, pool), access, s3);
  (check as any).logger = { warn: jest.fn() };
  const attachments = { findAttachmentForAgent: jest.fn() };
  const ingest = new ImportIngestService(s3, attachments as any);
  const decisions = new ImportStagingDecisionsService(prisma);
  const view = new ImportRunViewService(
    prisma, new MemoryStagingRepository(db) as any, fakeRegistry([]), decisions, access,
    new ImportPlanCapabilitiesService(pool), undefined, undefined, undefined, check,
  );
  const lifecycle = new ImportRunLifecycleService(
    prisma, { add: jest.fn() } as any, access, view, decisions, ingest, {} as any, {} as any, check,
  );
  const legacy = new BulkUploadLogsService(prisma);

  let number = 0;
  const run = (data: Row = {}) =>
    db.insert('import_runs', {
      public_id: randomUUID(), ...ANA, number: ++number, origin: 'importer', status: 'uploaded', stage_progress: [],
      expires_at: at(30), completed_at: null, confirmed_at: null, confirmed_revision: null, undo_until: null,
      split_group_id: null, split_part: null, parent_run_id: null, ...data,
    });
  /** An import with this file already in it. */
  const runWith = (body: Buffer, data: Row = {}, source: Row = {}, table: Row = {}) => {
    const r = run(data);
    const s = db.insert('import_sources', {
      run_id: r.id, store_id: r.store_id, organization_id: r.organization_id, sha256: sha256Hex(body),
      content_fingerprint: null, s3_key: 'k', file_name: 'productos.xlsx', size_bytes: 1n, storage_status: 'stored', ...source,
    });
    db.insert('import_tables', { run_id: r.id, store_id: r.store_id, source_id: s.id, table_key: 's1', target_key: 'products', status: 'applied', ...table });
    return r;
  };
  const upload = (r: Row, body: Buffer, who: Parameters<typeof asUser>[0] = ANA, name = 'productos.xlsx') =>
    asUser(who, () => lifecycle.uploadSmall(r.public_id, { buffer: body, mimetype: XLSX_MIME, originalname: name }, {}));
  /** `GET store/imports/:public_id` → `sources[].duplicate_of`. */
  const noticesOf = (r: Row, who: Parameters<typeof asUser>[0] = ANA) =>
    asUser(who, async () => (await view.view(await access.visible(r.public_id))).sources.map((s) => s.duplicate_of));
  /** A whole «Carga con plantilla»: the legacy analyze and its log. */
  const templateLoad = (body: Buffer, result: Row = { total: 2, successful: 2, failed: 0 }, who = ANA) =>
    asUser(who, async () => {
      const file = await legacy.describeFile('products', body, 'productos.xlsx');
      await legacy.trackUpload('products', file, result as any);
    });
  return { db, prisma, logs, s3, bucket, check, attachments, lifecycle, run, runWith, upload, noticesOf, templateLoad };
}

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e) => e);
  expect(error).toBeInstanceOf(VendixHttpException);
  expect(error.errorCode).toBe(ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code);
  return { message: error.message as string, details: error.getResponse().details };
};

describe('u5-10 · archivo repetido entre vías', () => {
  describe('«Analizar» en otra pestaña mientras se calcula la huella (u3-22)', () => {
    /** Runs `work` once, when the fingerprint of the next file has been worked out. */
    const meanwhile = (w: ReturnType<typeof world>, method: 'received' | 'stored', work: () => void) => {
      const real = (w.check as any)[method].bind(w.check);
      jest.spyOn(w.check as any, method).mockImplementationOnce(async (...args: unknown[]) => {
        const out = await real(...args);
        work();
        return out;
      });
    };
    const current = (w: ReturnType<typeof world>, r: Row) => w.db.tables.import_runs.find((x) => x.id === r.id) as Row;

    it('la importación pasó a «analizando»: el archivo se rechaza, no queda olvidado', async () => {
      const w = world();
      const run = w.run();
      meanwhile(w, 'received', () => Object.assign(current(w, run), { status: 'analyzing', revision: (current(w, run).revision ?? 0) + 1 }));
      await refusal(w.upload(run, FILE));
      expect(w.db.tables.import_sources).toEqual([]);
    });

    it('lo mismo con un adjunto de Vex', async () => {
      const w = world();
      const run = w.run();
      (w.lifecycle as any).ingest.copyVexAttachment = async () => ({
        s3_key: 'k', s3_version_id: null, sha256: sha256Hex(FILE), size_bytes: FILE.length, mime: XLSX_MIME, file_name: 'productos.xlsx', origin_ref: 'vex:1',
      });
      jest.spyOn(w.check, 'stored').mockImplementationOnce(async () => {
        Object.assign(current(w, run), { status: 'analyzing', revision: (current(w, run).revision ?? 0) + 1 });
        return {} as never;
      });
      await refusal(asUser(ANA, () => w.lifecycle.attachVex(run.public_id, { attachment_id: 1 } as never)));
      expect(w.db.tables.import_sources).toEqual([]);
    });

    it('el análisis ya terminó cuando llega: el archivo entra y espera a «Analizar»', async () => {
      const w = world();
      const run = w.run({ revision: 1 });
      meanwhile(w, 'received', () => Object.assign(current(w, run), { status: 'ready', revision: 3, expires_at: at(30) }));
      const { source_id } = await w.upload(run, FILE);
      expect(current(w, run)).toMatchObject({ revision: 4, context: { pending_analysis_sources: [source_id] } });
    });
  });

  describe('contra «Carga con plantilla» y Vex', () => {
    it('el mismo Excel ya cargado por plantilla avisa al subirlo, antes de analizar', async () => {
      const w = world();
      await w.templateLoad(FILE);
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([{ via: 'template', loaded_at: at(4).toISOString() }]);
    });

    it('el mismo contenido guardado otra vez (otros bytes) también avisa', async () => {
      const w = world();
      expect(sha256Hex(SAVED_AGAIN)).not.toBe(sha256Hex(FILE));
      await w.templateLoad(FILE);
      const run = w.run();
      await w.upload(run, SAVED_AGAIN);
      expect(await w.noticesOf(run)).toEqual([{ via: 'template', loaded_at: at(4).toISOString() }]);
    });

    it('huella distinta → sin aviso', async () => {
      const w = world();
      await w.templateLoad(FILE);
      const run = w.run();
      await w.upload(run, OTHER_FILE);
      expect(await w.noticesOf(run)).toEqual([undefined]);
    });

    it('una carga hecha por Vex se nombra «vex», y gana la más reciente', async () => {
      const w = world();
      await w.templateLoad(FILE);
      w.logs.push({ ...w.logs[0], id: 2, session_id: 'bi_abc', created_at: at(6) });
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([{ via: 'vex', loaded_at: at(6).toISOString() }]);
    });

    it('una carga que no escribió ninguna fila no cuenta como cargada', async () => {
      const w = world();
      await w.templateLoad(FILE, { total: 2, successful: 0, failed: 2 });
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([undefined]);
    });

    it('la carga de otra tienda no se ve', async () => {
      const w = world();
      await w.templateLoad(FILE, undefined, OTHER_STORE);
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([undefined]);
    });

    it('un adjunto del chat también avisa', async () => {
      const w = world();
      await w.templateLoad(FILE);
      w.bucket.seed('chat/1', FILE, XLSX_MIME);
      w.attachments.findAttachmentForAgent.mockResolvedValue({ id: 1, s3_key: 'chat/1', original_name: 'productos.xlsx', mime_type: XLSX_MIME });
      const run = w.run();
      await asUser(ANA, () => w.lifecycle.attachVex(run.public_id, { attachment_id: 'att_1' }));
      expect(await w.noticesOf(run)).toEqual([{ via: 'template', loaded_at: at(4).toISOString() }]);
    });
  });

  describe('contra importaciones anteriores', () => {
    it('avisa con la vía, la fecha y el enlace', async () => {
      const w = world();
      const before = w.runWith(FILE, LOADED);
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([
        { via: 'importer', loaded_at: at(4).toISOString(), run_public_id: before.public_id },
      ]);
    });

    it('sin enlace para quien no puede abrir la importación de otra persona', async () => {
      const w = world();
      const before = w.runWith(FILE, { ...LOADED, origin: 'vex' });
      const run = w.run(LUIS);
      await w.upload(run, FILE, LUIS);
      expect(await w.noticesOf(run, LUIS)).toEqual([{ via: 'vex', loaded_at: at(4).toISOString() }]);
      expect((await w.noticesOf(run, LUIS_READS))[0]?.run_public_id).toBe(before.public_id);
    });

    it.each([
      ['deshecha', { status: 'reverted' }, {}],
      ['que solo guardó el archivo', { counters: {} }, {}],
      ['donde este archivo quedó por fuera', {}, { status: 'skipped' }],
      ['descartada', { status: 'cancelled', completed_at: null }, {}],
    ])('no cuenta una importación %s', async (_label, data, table) => {
      const w = world();
      w.runWith(FILE, { ...LOADED, ...data }, {}, table);
      const run = w.run();
      await w.upload(run, FILE);
      expect(await w.noticesOf(run)).toEqual([undefined]);
    });

    it('la primera carga no se marca repetida por la que vino después', async () => {
      const w = world();
      const first = w.runWith(FILE, LOADED);
      w.runWith(FILE, { ...LOADED, confirmed_at: at(6), completed_at: at(6) });
      expect(await w.noticesOf(first)).toEqual([undefined]);
    });

    it('«Reintentar filas con error» no avisa del archivo que hereda', async () => {
      const w = world();
      const parent = w.runWith(FILE, LOADED);
      const child = w.runWith(FILE, { status: 'ready', parent_run_id: parent.id }, { s3_key: null, storage_status: 'deleted' });
      expect(await w.noticesOf(child)).toEqual([undefined]);
    });
  });

  describe('mismo archivo en otra importación abierta', () => {
    it('se rechaza con el enlace, sin guardar nada', async () => {
      const w = world();
      const open = w.runWith(FILE, { status: 'ready' });
      const run = w.run();
      const { message, details } = await refusal(w.upload(run, FILE));
      expect(message).toContain(`#${open.number}`);
      expect(details).toEqual({ reason: 'duplicate_active', run_public_id: open.public_id, run_number: open.number });
      expect(w.bucket.writtenKeys).toEqual([]);
      expect(w.db.rows('import_sources', { run_id: run.id })).toEqual([]);
    });

    it('también el archivo grande, antes de firmar la subida, y el adjunto del chat, antes de copiarlo', async () => {
      const w = world();
      w.runWith(FILE, { status: 'applying' });
      const run = w.run();
      await refusal(
        asUser(ANA, () =>
          w.lifecycle.uploadUrl(run.public_id, { file_name: 'p.xlsx', mime: XLSX_MIME, size_bytes: 6_000_000, sha256: sha256Hex(FILE) }),
        ),
      );
      w.bucket.seed('chat/1', FILE, XLSX_MIME);
      const written = [...w.bucket.writtenKeys];
      w.attachments.findAttachmentForAgent.mockResolvedValue({ id: 1, s3_key: 'chat/1', original_name: 'p.xlsx', mime_type: XLSX_MIME });
      await refusal(asUser(ANA, () => w.lifecycle.attachVex(run.public_id, { attachment_id: 'att_1' })));
      expect(w.bucket.writtenKeys).toEqual(written);
      expect(w.db.rows('import_sources', { run_id: run.id })).toEqual([]);
    });

    it('a quien no puede abrirla no le dice cuál es', async () => {
      const w = world();
      w.runWith(FILE, { status: 'ready' });
      const { message, details } = await refusal(w.upload(w.run(LUIS), FILE, LUIS));
      expect(details).toEqual({ reason: 'duplicate_active' });
      expect(message).not.toContain('#');
    });

    it.each([
      ['ya cargada', LOADED],
      ['descartada', { status: 'cancelled' }],
      ['de otra tienda', { ...OTHER_STORE, status: 'ready' }],
    ])('una importación %s no lo impide', async (_label, data) => {
      const w = world();
      w.runWith(FILE, data);
      await expect(w.upload(w.run(), FILE)).resolves.toEqual({ source_id: expect.any(Number) });
    });

    it('otro archivo, o el mismo dentro de la misma importación, se sube', async () => {
      const w = world();
      w.runWith(OTHER_FILE, { status: 'ready' });
      const run = w.run();
      await w.upload(run, FILE);
      await expect(w.upload(run, FILE)).resolves.toBeDefined();
    });
  });

  describe('las dos partes de «Dividir»', () => {
    const group = randomUUID();

    it('no se avisan ni se rechazan entre sí', async () => {
      const w = world();
      w.runWith(FILE, { ...LOADED, split_group_id: group, split_part: 1 });
      const second = w.runWith(FILE, { status: 'ready', split_group_id: group, split_part: 2 });
      expect(await w.noticesOf(second)).toEqual([undefined]);
      const open = w.run({ split_group_id: group, split_part: 1 });
      await expect(w.upload(open, FILE)).resolves.toBeDefined();
    });

    it('frente a otra importación sí cuentan', async () => {
      const w = world();
      w.runWith(FILE, { ...LOADED });
      const part = w.runWith(FILE, { status: 'ready', split_group_id: group, split_part: 1 });
      expect((await w.noticesOf(part))[0]).toMatchObject({ via: 'importer' });
      await refusal(w.upload(w.run({ split_group_id: randomUUID(), split_part: 1 }), FILE));
    });
  });

  describe('sin poder comprobarlo', () => {
    it('una lectura que falla deja la importación sin aviso, no sin pantalla', async () => {
      const w = world();
      const run = w.run();
      await w.upload(run, FILE);
      w.prisma.bulk_upload_logs.findMany.mockRejectedValue(new Error('db'));
      expect(await w.noticesOf(run)).toEqual([undefined]);
    });

    it('un Excel que no se deja leer se sube igual, sin huella', async () => {
      const w = world();
      const run = w.run();
      // The signature of an .xls and nothing else.
      const broken = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(2000)]);
      await w.upload(run, broken, ANA, 'productos.xls');
      expect(w.db.rows('import_sources', { run_id: run.id })).toEqual([expect.objectContaining({ content_fingerprint: null })]);
    });
  });
});

/** Off the module: the providers `ImportsModule` declares, so the notice is never silently missing. */
describe('u5-10 · ImportsModule', () => {
  it('declara la comprobación y la vista y las subidas la reciben', () => {
    const injected = (service: object) => Reflect.getMetadata('design:paramtypes', service) as unknown[];
    expect(injected(ImportRunViewService)).toContain(ImportDuplicateFileCheck);
    expect(injected(ImportRunLifecycleService)).toContain(ImportDuplicateFileCheck);
    expect(injected(ImportDuplicateFileCheck)).toEqual([StorePrismaService, ImportHistoryService, ImportRunAccessService, S3Service]);
  });
});

describeDestructiveE2E('u5-10 · las mismas lecturas en Postgres', () => {
  jest.setTimeout(60_000);
  let prisma: StorePrismaService;
  let check: ImportDuplicateFileCheck;
  const db = () => prisma.withoutScope() as any;
  const hash = (n: string) => sha256Hex(`${n}-${tag}`);
  const tag = randomUUID().slice(0, 8);
  let a: typeof ANA;
  let b: typeof ANA;
  let number = 0;

  async function store(label: string): Promise<typeof ANA> {
    const slug = `u510-${label}-${tag}`;
    const org = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const row = await db().stores.create({ data: { organization_id: org.id, name: slug, slug } });
    const user = await db().users.create({
      data: { organization_id: org.id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Ana', last_name: label, password: 'x' },
    });
    return { organization_id: org.id, store_id: row.id, user_id: user.id };
  }
  async function runWith(who: typeof ANA, sha256: string, data: Row = {}, fingerprint: string | null = null) {
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: who.user_id, number: ++number, status: 'uploaded', ...data } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, sha256, content_fingerprint: fingerprint, file_name: 'p.xlsx', size_bytes: 1, storage_status: 'stored', s3_key: 'k' },
    });
    await db().import_tables.create({ data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', target_key: 'products', status: 'applied' } });
    return { run, source };
  }
  const log = (who: typeof ANA, file_hash: string, data: Row = {}) =>
    db().bulk_upload_logs.create({
      data: { store_id: who.store_id, user_id: who.user_id, upload_type: 'products', file_name: 'p.xlsx', file_hash, successful_rows: 2, total_rows: 2, status: 'completed', created_at: at(4), ...data },
    });
  const notice = ({ run, source }: { run: Row; source: Row }, who: typeof ANA) =>
    asUser(who, async () => (await check.duplicatesOf(run as any, [source as any])).get(source.id));

  beforeAll(async () => {
    assertDisposableDatabase();
    prisma = new StorePrismaService();
    const access = new ImportRunAccessService(prisma);
    check = new ImportDuplicateFileCheck(prisma, new ImportHistoryService(prisma, access, {} as any), access, {} as any);
    (check as any).logger = { warn: (m: string) => { throw new Error(m); } };
    [a, b] = [await store('a'), await store('b')];
  });
  afterAll(async () => {
    await prisma?.$disconnect?.();
  });

  it('la vía vieja: la última carga de la misma tienda que escribió filas', async () => {
    const f = hash('f1');
    await log(a, f);
    await log(a, f, { created_at: at(6), session_id: 'bi_1' });
    await log(a, f, { created_at: at(8), successful_rows: 0, status: 'failed' });
    const mine = await runWith(a, hash('s1'), {}, f);
    expect(await notice(mine, a)).toEqual({ via: 'vex', loaded_at: at(6).toISOString() });
    expect(await notice(await runWith(b, hash('s1'), {}, f), b)).toBeUndefined();
  });

  it('las importaciones anteriores, por bytes o por huella; ni deshechas ni de su propio grupo', async () => {
    const group = randomUUID();
    const done = { status: 'completed', completed_at: at(4), confirmed_at: at(4), counters: { created: 2 } };
    const before = await runWith(a, hash('s2'), done, hash('f2'));
    const expected = { via: 'importer', loaded_at: at(4).toISOString(), run_public_id: before.run.public_id };
    expect(await notice(await runWith(a, hash('s2')), a)).toEqual(expected);
    expect(await notice(await runWith(a, hash('s2-bis'), {}, hash('f2')), a)).toEqual(expected);
    expect(await notice(before, a)).toBeUndefined();
    await runWith(a, hash('s3'), { ...done, status: 'reverted' });
    expect(await notice(await runWith(a, hash('s3')), a)).toBeUndefined();
    await runWith(a, hash('s4'), { ...done, split_group_id: group, split_part: 1 });
    expect(await notice(await runWith(a, hash('s4'), { split_group_id: group, split_part: 2 }), a)).toBeUndefined();
    expect(await notice(await runWith(a, hash('s4'), { split_group_id: randomUUID() }), a)).toMatchObject({ via: 'importer' });
  });

  it('el rechazo: otra importación abierta de la misma tienda, salvo su hermana', async () => {
    const group = randomUUID();
    const open = await runWith(a, hash('s5'), { status: 'ready', split_group_id: group, split_part: 1 });
    const other = { id: 0, split_group_id: null } as any;
    const { details } = await refusal(asUser(a, () => check.assertNotOpenElsewhere(other, hash('s5'))));
    expect(details).toMatchObject({ run_public_id: open.run.public_id });
    await asUser(a, () => check.assertNotOpenElsewhere({ ...other, split_group_id: group }, hash('s5')));
    await asUser(a, () => check.assertNotOpenElsewhere(open.run, hash('s5')));
    await asUser(b, () => check.assertNotOpenElsewhere(other, hash('s5')));
  });
});

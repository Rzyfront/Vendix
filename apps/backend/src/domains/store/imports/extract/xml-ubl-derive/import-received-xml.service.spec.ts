/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes } from '@common/errors';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { LOAD_END_TX } from '../../apply/import-apply.repository';
import { buildArchiveWorld, sha, uuid, versionedS3 } from '../../archive/import-archive.world-spec';
import { ImportSourceDisposalService } from '../../cleanup/import-source-disposal.service';
import { IMPORT_PERMISSIONS, importSourceS3Key } from '../../contracts/imports-contract';
import { IMPORT_RUN_FINISHED_EVENT } from '../../runs/import-run-events';
import { ImportRunOutcomesService } from '../../runs/import-run-outcomes.service';
import { ImportRowOutcomesService } from '../../outcomes/import-row-outcomes.service';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportReceivedXmlController } from './import-received-xml.controller';
import { ImportReceivedXmlService, RECEIVED_XML_AUDIT_ACTION } from './import-received-xml.service';
import { onlyReceivedXmlLeft } from './received-xml-close';
import { RECEIVED_XML_CLAIM_MS, receivedXmlDeliveryOf, receivedXmlView } from './received-xml-delivery';

/**
 * u3-18 · «Registrar en Documentos recibidos» (S7, S12, S19 · R7, D11, D21).
 * Doubles: the real archive, disposal and S3 service over a bucket in memory,
 * so «el original no se borra hasta la respuesta» is checked on the bytes.
 */
const USE = IMPORT_PERMISSIONS.use;
const RECEIVE = 'invoicing:received:import';
const FIXTURES = join(__dirname, '../../../../received-documents/__fixtures__/email');
const XML = readFileSync(join(FIXTURES, 'invoice.xml'));
const ZIP = readFileSync(join(FIXTURES, 'invoice.zip'));
const CTX = { organization_id: 2, store_id: 4, accounting_entity_id: 9 };

const failure = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: { errorCode?: string; getStatus?: () => number }) => ({ code: e.errorCode, status: e.getStatus?.() }),
  );
const conflict = { code: ErrorCodes.IMPORT_RUN_STATE_CONFLICT.code, status: 409 };
const notFound = { code: ErrorCodes.IMPORT_RUN_NOT_FOUND.code, status: 404 };

describe('ImportReceivedXmlController · ruta', () => {
  it('POST …/tables/:table_id/received-document pide store:imports:use (lo demás es del servicio)', () => {
    const handler = ImportReceivedXmlController.prototype.register;
    expect(Reflect.getMetadata('path', ImportReceivedXmlController)).toBe('store/imports');
    expect(Reflect.getMetadata('path', handler)).toBe(':public_id/tables/:table_id/received-document');
    expect(Reflect.getMetadata('method', handler)).toBe(1); // RequestMethod.POST
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([USE]);
  });

  it('responde la vista del run, que ya trae el documento', async () => {
    const receivedXml = { register: jest.fn(async () => ({ run: { id: 7 }, document_id: 90 })) };
    const views = { view: jest.fn(async () => ({ public_id: 'r' })) };
    const responses = { success: jest.fn((data: unknown, message: string) => ({ data, message })) };
    const out = await new ImportReceivedXmlController(receivedXml as never, views as never, responses as never).register('r', '3');
    expect(receivedXml.register).toHaveBeenCalledWith('r', '3');
    expect(views.view).toHaveBeenCalledWith({ id: 7 });
    expect(out).toMatchObject({ data: { public_id: 'r' } });
  });
});

// ─── In memory ───────────────────────────────────────────────────────────────

function build(opts: { body?: Buffer; file_name?: string; table_key?: string; run?: Record<string, unknown> } = {}) {
  const w = buildArchiveWorld();
  const body = opts.body ?? XML;
  const run = w.run(opts.run);
  const source = w.source(run, body, { file_name: opts.file_name ?? 'factura.xml' });
  const table = (extra: Record<string, unknown> = {}) =>
    w.mem.insert('import_tables', {
      run_id: run.id,
      store_id: run.store_id,
      source_id: source.id,
      table_key: opts.table_key ?? 'ubl1',
      status: 'ready',
      target_key: 'received_documents_xml',
      decided_by: null,
      ...extra,
      id: BigInt((extra.id as number) ?? 3),
    }) as any;
  const xmlTable = table();

  // The state statement, on the rows in memory (its SQL has the Postgres block below).
  const client = w.prisma.withoutScope();
  client.$executeRaw = jest.fn(async (sql: Prisma.Sql) => {
    // A setting of the transaction, written as a template: it touches no row.
    if (!Array.isArray(sql.values)) return 0;
    const texts = sql.values.filter((v): v is string => typeof v === 'string');
    const state = texts.find((v) => v.startsWith('{"status"'));
    // The results of the rows have their Postgres block below.
    if (!state) return 0;
    const next = JSON.parse(state);
    const id = sql.values.find((v) => typeof v === 'bigint');
    const row = w.mem.tables.import_tables.find((t) => t.id === id && t.store_id === run.store_id)!;
    const now = receivedXmlDeliveryOf(row as never);
    if (now?.status === 'registered') return 0;
    if (next.status === 'registering' && now?.status === 'registering' && Date.parse(now.at) > Date.now() - RECEIVED_XML_CLAIM_MS) return 0;
    row.decided_by = { ...(row.decided_by ?? {}), received_document: next };
    return 1;
  });

  const workingCopy = () => w.bucket.liveKeys().includes(source.s3_key_at_upload);
  source.s3_key_at_upload = source.s3_key;
  /** Whether the bytes were there each time `importXml` ran. */
  const seen: boolean[] = [];
  const documents = {
    importXml: jest.fn(async (_ctx: unknown, _file: Express.Multer.File): Promise<any> => {
      seen.push(workingCopy());
      return { id: 90 };
    }),
  };
  const contexts = { resolveStore: jest.fn(async () => CTX) };
  const hooks = { afterMove: jest.fn(async (move: any) => void (await w.disposal.disposeRun(move.run_id, move.store_id))) };
  const service = new ImportReceivedXmlService(w.prisma, w.access, w.s3, w.archive, documents as never, contexts as never, hooks as never, w.audit as never);
  (service as any).logger = { warn: jest.fn(), error: jest.fn() };
  const register = (permissions = [USE, RECEIVE], id = '3', who?: Record<string, unknown>) =>
    w.as(permissions, () => service.register(run.public_id, id), who);
  const state = () => receivedXmlDeliveryOf(w.rowOf('import_tables', xmlTable.id));
  const stored = () => w.rowOf('import_runs', run.id);
  return { ...w, run, source, table, xmlTable, documents, contexts, hooks, register, state, stored, workingCopy, seen };
}

describe('ImportReceivedXmlService · registrar', () => {
  it('llama a importXml UNA vez con los bytes del archivo; el original se borra solo tras su respuesta y el run queda con 0 ítems', async () => {
    const w = build();
    const out = await w.register();
    expect(out).toMatchObject({ document_id: 90, run: { status: 'completed', close_reason: 'handed_off' } });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
    const [ctx, file] = w.documents.importXml.mock.calls[0];
    expect(ctx).toBe(CTX);
    expect(file).toMatchObject({ originalname: 'factura.xml', mimetype: 'application/xml', size: XML.length });
    expect(file.buffer.equals(XML)).toBe(true);
    // Still there while importXml ran; gone after. The kept original stays (D21).
    expect(w.seen).toEqual([true]);
    expect(w.workingCopy()).toBe(false);
    expect(w.archiveKeys()).toHaveLength(1);
    expect(w.state()).toMatchObject({ status: 'registered', document_id: 90 });
    expect(w.mem.tables.import_run_items).toEqual([]);
    expect(w.stored().undo_until ?? null).toBeNull();
    // Its original was kept: its historical archive is due (u6-02).
    expect(w.stored().archive_status).toBe('pending');
    expect(w.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: RECEIVED_XML_AUDIT_ACTION, resourceId: w.run.id, metadata: expect.objectContaining({ received_document_id: 90 }) }),
    );
  });

  it('pedirlo otra vez responde el mismo documento sin volver a llamar', async () => {
    const w = build();
    await w.register();
    await expect(w.register()).resolves.toMatchObject({ document_id: 90 });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
    expect(w.hooks.afterMove).toHaveBeenCalledTimes(1);
  });

  it('rechazo de E12: la tabla dice por qué, el run sigue en revisión con su original, y «Reintentar» lo registra', async () => {
    const w = build();
    w.documents.importXml.mockRejectedValueOnce(new BadRequestException('El receptor no corresponde a tu empresa'));
    expect(await failure(w.register())).toMatchObject({ status: 400 });
    expect(w.state()).toMatchObject({ status: 'failed', message: 'El receptor no corresponde a tu empresa' });
    expect(w.stored()).toMatchObject({ status: 'ready' });
    expect(w.workingCopy()).toBe(true);
    // Not even the sweep takes it while the draft lives.
    await w.disposal.disposeRun(w.run.id, w.run.store_id);
    expect(w.workingCopy()).toBe(true);
    await expect(w.register()).resolves.toMatchObject({ document_id: 90 });
    expect(w.documents.importXml).toHaveBeenCalledTimes(2);
    expect(w.workingCopy()).toBe(false);
  });

  it('una caída nuestra (E12 o S3) no muestra el detalle interno y deja todo listo para reintentar', async () => {
    const down = build();
    down.documents.importXml.mockRejectedValueOnce(new Error('connection refused 10.0.0.4'));
    expect(await failure(down.register())).toEqual({ code: ErrorCodes.IMPORT_INFRA_UNAVAILABLE.code, status: 503 });
    expect(down.state()).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(down.state())).not.toContain('10.0.0.4');
    expect(down.workingCopy()).toBe(true);

    const s3 = build();
    jest.spyOn(s3.s3, 'downloadFile').mockRejectedValueOnce(new Error('S3 down'));
    expect(await failure(s3.register())).toMatchObject({ status: 503 });
    expect(s3.documents.importXml).not.toHaveBeenCalled();
    expect(s3.stored().status).toBe('ready');
  });

  it('el documento ya está en otra tienda de la organización: no se creó aquí, así que no cierra ni borra', async () => {
    const w = build();
    w.documents.importXml.mockResolvedValueOnce({ outcome: 'duplicate_other_store', message: 'Ya está en otra tienda' });
    expect(await failure(w.register())).toEqual(conflict);
    expect(w.state()).toMatchObject({ status: 'failed', message: 'Ya está en otra tienda' });
    expect(w.stored().status).toBe('ready');
    expect(w.workingCopy()).toBe(true);
  });

  it('dos clics a la vez: uno registra y el otro recibe 409; un intento caído se puede retomar', async () => {
    const w = build();
    const out = await Promise.all([failure(w.register()), failure(w.register())]);
    expect(out.filter((o) => o === null)).toHaveLength(1);
    expect(out.filter(Boolean)).toEqual([conflict]);
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);

    const crashed = build();
    crashed.xmlTable.decided_by = { received_document: { status: 'registering', at: new Date(Date.now() - RECEIVED_XML_CLAIM_MS - 1).toISOString() } };
    await expect(crashed.register()).resolves.toMatchObject({ document_id: 90 });
  });

  it('sin `invoicing:received:import` → 403; otra persona → 403; otra tienda → 404. Nada se lee ni se registra', async () => {
    const w = build();
    expect(await failure(w.register([USE]))).toEqual({ code: ErrorCodes.AUTH_PERM_001.code, status: 403 });
    expect(await failure(w.register([USE, RECEIVE, IMPORT_PERMISSIONS.read], '3', { organization_id: 2, store_id: 4, user_id: 12 }))).toEqual({
      code: ErrorCodes.IMPORT_RUN_AUTHOR_ONLY.code,
      status: 403,
    });
    expect(await failure(w.register([USE, RECEIVE], '3', { organization_id: 2, store_id: 5, user_id: 11 }))).toEqual(notFound);
    expect(w.documents.importXml).not.toHaveBeenCalled();
    expect(w.state()).toBeNull();
  });

  it('una tabla de otro módulo, omitida o que no existe → 404; un run sin terminar de analizar o descartado → 409', async () => {
    const w = build();
    w.table({ id: 4, target_key: 'products' });
    w.table({ id: 5, status: 'skipped' });
    for (const id of ['4', '5', '6', 'abc', '1'.repeat(19)]) expect(await failure(w.register(undefined, id))).toEqual(notFound);
    for (const status of ['analyzing', 'applying', 'cancelled', 'expired']) {
      const other = build({ run: { status } });
      expect(await failure(other.register())).toEqual(conflict);
      expect(other.documents.importXml).not.toHaveBeenCalled();
    }
  });

  it('un XML dentro de un ZIP: entrega solo ese XML, no el ZIP', async () => {
    const w = build({ body: ZIP, file_name: 'factura.zip', table_key: 'z1-ubl1' });
    await w.register();
    const file = w.documents.importXml.mock.calls[0][1];
    expect(file.originalname).toMatch(/\.xml$/);
    expect(file.buffer.toString('utf8')).toContain('urn:oasis:names:specification:ubl');
  });

  it('un archivo que no es UBL (una tabla movida a mano) no llega a E12', async () => {
    const w = build({ body: Buffer.from('sku;nombre\nA;B\n'), file_name: 'lista.csv', table_key: 's1' });
    expect(await failure(w.register())).toEqual({ code: ErrorCodes.IMPORT_ROW_INVALID.code, status: ErrorCodes.IMPORT_ROW_INVALID.httpStatus });
    expect(w.documents.importXml).not.toHaveBeenCalled();
    expect(w.state()).toMatchObject({ status: 'failed' });
  });

  it('carga mixta en revisión: registrar no cierra el run ni borra lo que falta por cargar', async () => {
    const w = build();
    w.table({ id: 4, target_key: 'products' });
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'ready' } });
    expect(w.workingCopy()).toBe(true);
    expect(w.hooks.afterMove).not.toHaveBeenCalled();
  });

  it('dos XML: el run cierra solo cuando los dos quedaron registrados', async () => {
    const w = build();
    w.table({ id: 4 });
    await expect(w.register()).resolves.toMatchObject({ run: { status: 'ready' } });
    expect(w.workingCopy()).toBe(true);
    await expect(w.register(undefined, '4')).resolves.toMatchObject({ run: { status: 'completed' } });
    expect(w.workingCopy()).toBe(false);
  });

  it('carga mixta ya cargada: la copia de trabajo ya no está y lo toma del original guardado (D21)', async () => {
    const w = build();
    await w.as([USE], () => w.archive.secure(w.run));
    Object.assign(w.stored(), { status: 'completed', completed_at: new Date() });
    await w.disposal.disposeRun(w.run.id, w.run.store_id);
    expect(w.workingCopy()).toBe(false);
    await expect(w.register()).resolves.toMatchObject({ document_id: 90 });
    expect(w.documents.importXml.mock.calls[0][1].buffer.equals(XML)).toBe(true);
    expect(w.archiveKeys()).toHaveLength(1);
  });

  it('registrarlo después de cargar no es una descarga: no se audita ni pide nómina por otra hoja del mismo ZIP (u6-23)', async () => {
    const w = build();
    w.table({ id: 4, target_key: 'employees', table_key: 'z1-s1' });
    await w.as([USE], () => w.archive.secure(w.run));
    Object.assign(w.stored(), { status: 'completed', completed_at: new Date() });
    await w.disposal.disposeRun(w.run.id, w.run.store_id);
    w.audit.log.mockClear();
    await expect(w.register()).resolves.toMatchObject({ document_id: 90 });
    const actions = (w.audit.log.mock.calls as any[]).map(([entry]) => entry.action);
    expect(actions).toEqual([RECEIVED_XML_AUDIT_ACTION]);
    // The person still needs it to take the file.
    expect(await failure(w.as([USE, IMPORT_PERMISSIONS.read], () => w.archive.download(w.run.public_id, String(w.source.id))))).toMatchObject({ status: 403 });
  });

  it.each([
    ['una página que la IA no pudo leer', { pages_failed_ai: [{ page: 2, code: 'provider_error' }] }, null],
    ['una página sin leer', { pages_pending: [3] }, null],
    ['una tarjeta abierta', {}, { kind: 'target', status: 'open', table_id: BigInt(3) }],
  ])('XML y foto con %s: registrar no cierra la importación (u6-23)', async (_what, pages, card) => {
    const w = build();
    w.mem.insert('import_sources', { run_id: w.run.id, store_id: w.run.store_id, storage_status: 'stored', format_class: 'image', ...pages });
    if (card) w.mem.insert('import_decisions', { run_id: w.run.id, store_id: w.run.store_id, ...card });
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'ready' } });
    expect(w.state()).toMatchObject({ status: 'registered' });
    expect(w.workingCopy()).toBe(true);
    expect(w.hooks.afterMove).not.toHaveBeenCalled();
  });

  it('la vista ofrece terminar la importación mientras el documento está registrado y ella sigue abierta (u6-23)', async () => {
    const w = build();
    jest.spyOn(w.archive, 'secure').mockRejectedValueOnce(new Error('S3 down'));
    await w.register();
    const action = () => {
      const run = w.stored();
      const table = w.rowOf('import_tables', w.xmlTable.id);
      const unclosed = onlyReceivedXmlLeft([table], [{ id: w.source.id, pages_failed_ai: null, pages_pending: [] }], []);
      return receivedXmlView(table, run, { is_author: true, permissions: [RECEIVE] }, undefined, unclosed).received_document;
    };
    expect(action()).toMatchObject({ status: 'registered', action: 'retry' });
    await w.register();
    expect(action()).toMatchObject({ status: 'registered', action: null });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
  });

  it.each(['$queryRaw', '$transaction'])('si la base falla al escribir el resultado (%s), responde el documento registrado y la acción lo termina (u6-23)', async (statement) => {
    const w = build();
    const client = w.prisma.withoutScope();
    const real = client[statement];
    let registered = false;
    client[statement] = jest.fn(async (...args: unknown[]) => {
      if (!registered && w.state()?.status === 'registered') {
        registered = true;
        throw new Error('connection terminated');
      }
      return real.apply(client, args);
    });
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'ready' } });
    expect(registered).toBe(true);
    expect(w.workingCopy()).toBe(true);
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'completed' } });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
  });

  it('el cierre tiene el mismo tiempo que el de una carga: una hoja grande por fuera no lo corta (u5-34)', async () => {
    const w = build();
    const client = w.prisma.withoutScope();
    const start = client.$transaction;
    const given: unknown[] = [];
    client.$transaction = (fn: unknown, options?: unknown) => {
      given.push(options);
      return start(fn);
    };
    await w.register();
    expect(given).toContainEqual(LOAD_END_TX);
  });

  it('si algo falla al cerrar, responde bien, el documento queda registrado una vez y la acción lo termina (u5-34)', async () => {
    const w = build();
    const client = w.prisma.withoutScope();
    const read = client.import_decisions.findMany;
    client.import_decisions.findMany = jest.fn(async () => {
      throw new Error('statement timeout');
    });
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'ready' } });
    expect(w.state()).toMatchObject({ status: 'registered', document_id: 90 });
    client.import_decisions.findMany = read;
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'completed' } });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
  });

  it('si no se pudo guardar el original, el documento queda registrado y el run sigue abierto con su archivo', async () => {
    const w = build();
    jest.spyOn(w.archive, 'secure').mockRejectedValueOnce(new Error('S3 down'));
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'ready' } });
    expect(w.workingCopy()).toBe(true);
    await expect(w.register()).resolves.toMatchObject({ document_id: 90, run: { status: 'completed' } });
    expect(w.documents.importXml).toHaveBeenCalledTimes(1);
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

describeTwoStores('ImportReceivedXmlService · Postgres (dos tiendas)', () => {
  afterAll(() => closeTwoStoreHarness());

  const scoped = (h: TwoStoreHarness) => {
    const proxy: any = new Proxy(h.tx as object, {
      get: (target, prop) => {
        if (prop === 'withoutScope') return () => proxy;
        // Prisma does not commit one that took longer than its `timeout` (5 s if it says none).
        if (prop === '$transaction')
          return async (arg: any, options?: { timeout?: number }) => {
            const start = Date.now();
            const result = await (typeof arg === 'function' ? arg(proxy) : Promise.all(arg));
            if (Date.now() - start > (options?.timeout ?? 5_000)) throw new Error('Transaction already closed');
            return result;
          };
        return Reflect.get(target, prop);
      },
    });
    return proxy;
  };

  const world = async (h: TwoStoreHarness) => {
    const prisma = scoped(h);
    const { s3, bucket } = versionedS3();
    const audit = { log: jest.fn(async () => undefined) } as never;
    const disposal = new ImportSourceDisposalService(prisma, s3, undefined, audit);
    const access = new ImportRunAccessService(prisma);
    // The copy that is kept (D21) runs for real in the in-memory block above; here, the state SQL and the deletion.
    const archive = { secure: jest.fn(async () => []), discardIfEnded: jest.fn(async () => undefined) };
    const events: string[] = [];
    const emit = jest.fn();
    const outcomes = new ImportRunOutcomesService(prisma, { notify: jest.fn(async () => undefined) } as never, { emit } as never, {
      del: jest.fn(async () => 0),
      set: jest.fn(async () => 'OK'),
    } as never);
    const key = importSourceS3Key(h.a.organization_id, h.a.store_id, uuid(), sha(XML));
    const run = await h.createRun(h.a, { status: 'ready', completed_at: null, applied_at: null, undo_until: null, expires_at: new Date(Date.now() + 3600_000) });
    const realKey = key.replace(/[0-9a-f-]{36}/, run.public_id);
    bucket.seed(realKey, XML, 'application/xml');
    await h.tx.import_sources.updateMany({
      where: { run_id: run.id, store_id: h.a.store_id },
      data: { s3_key: realKey, sha256: sha(XML), size_bytes: BigInt(XML.length), file_name: 'factura.xml', storage_status: 'stored' },
    });
    await h.tx.import_tables.updateMany({
      where: { id: BigInt(run.table_id), store_id: h.a.store_id },
      data: { target_key: 'received_documents_xml', table_key: 'ubl1', status: 'ready', decided_by: { target: 'rule' } },
    });
    const documents = {
      importXml: jest.fn(async (): Promise<any> => {
        events.push(`import:${bucket.liveKeys().includes(realKey)}`);
        return { id: 90 };
      }),
    };
    const service = new ImportReceivedXmlService(prisma, access, s3, archive as never, documents as never, { resolveStore: async () => CTX } as never, outcomes);
    // A run that does not close says why in the assertion on `events`.
    (service as any).logger = { warn: (message: string) => events.push(message), error: jest.fn() };
    const as = <T>(fn: () => Promise<T>, store: HarnessStore = h.a) =>
      RequestContextService.runIsolated(
        { store_id: store.store_id, organization_id: store.organization_id, user_id: store.user_id, permissions: [USE, RECEIVE] } as never,
        fn,
      );
    const count = async (table: string) =>
      Number((await h.tx.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM ${Prisma.raw(`"${table}"`)} WHERE run_id = ${run.id}`))[0].n);
    const decided = async () =>
      (await h.tx.import_tables.findFirst({ where: { id: BigInt(run.table_id), store_id: h.a.store_id }, select: { decided_by: true } }))!.decided_by as Record<string, any>;
    return { run, service, disposal, documents, emit, events, as, count, decided, original: () => bucket.liveKeys().includes(realKey) };
  };

  it('aceptación: error → reintento sin borrar; al registrar, handed_off con 0 ítems y 0 efectos, y el original se borra recién con el fin del run', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const register = () => w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)));
      w.documents.importXml.mockRejectedValueOnce(new BadRequestException('XML inválido'));
      expect(await failure(register())).toMatchObject({ status: 400 });
      expect(await w.decided()).toMatchObject({ target: 'rule', received_document: { status: 'failed', message: 'XML inválido' } });
      await w.disposal.disposeRun(w.run.id, h.a.store_id);
      expect(w.original()).toBe(true);
      expect(w.emit).not.toHaveBeenCalled();

      const out = await register();
      expect(w.events).toEqual(['import:true']);
      expect(out.run).toMatchObject({ status: 'completed', close_reason: 'handed_off', undo_until: null });
      expect((await h.tx.import_runs.findFirstOrThrow({ where: { id: w.run.id, store_id: h.a.store_id } })).archive_status).toBe('pending');
      expect(await w.decided()).toMatchObject({ target: 'rule', received_document: { status: 'registered', document_id: 90 } });
      expect([await w.count('import_run_items'), await w.count('import_run_effects')]).toEqual([0, 0]);
      expect(w.emit).toHaveBeenCalledTimes(1);
      const [name, event] = w.emit.mock.calls[0];
      expect(name).toBe(IMPORT_RUN_FINISHED_EVENT);
      expect(w.original()).toBe(true);
      await w.disposal.onRunFinished(event);
      expect(w.original()).toBe(false);

      await expect(register()).resolves.toMatchObject({ document_id: 90 });
      expect(w.documents.importXml).toHaveBeenCalledTimes(2);
    }));

  it('el recuento dice que la fila del XML quedó registrada en Documentos recibidos, no solo por fuera (u6-23)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const mine = { run_id: w.run.id, store_id: h.a.store_id };
      await h.tx.import_tables.updateMany({
        where: { id: BigInt(w.run.table_id), store_id: h.a.store_id },
        data: { row_ledger: { received: 1, first_row: 1, last_row: 1, discarded: [] } },
      });
      // As its target leaves it (`ReceivedDocumentsXmlImportTarget.validateRows`).
      await h.tx.import_staging_rows.create({
        data: { ...mine, organization_id: h.a.organization_id, table_id: BigInt(w.run.table_id), row_ref: 'x:ubl1:1', row_number: 1, raw: { cells: ['FV-1'] }, action: 'skip', status: 'valid' },
      });
      await w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)));
      const rows = await h.tx.import_row_outcomes.findMany({ where: mine });
      expect(rows.map((r) => [r.outcome, r.failure_code])).toEqual([['excluded', 'received_document_registered']]);
      const run = await h.tx.import_runs.findFirstOrThrow({ where: { id: w.run.id, store_id: h.a.store_id } });
      const count = await w.as(() => new ImportRowOutcomesService(h.tx as any).count(run as any));
      expect(count.tally!.tables[0]).toMatchObject({ received: 1, notice: 'Quedó registrado en Documentos recibidos.' });
    }));

  it('registrado después de cargar: su archivo histórico vuelve a leer los resultados, sin mover el reloj de la importación (u6-02)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const where = { id: w.run.id, store_id: h.a.store_id };
      const { source_id } = await h.tx.import_tables.findFirstOrThrow({ where: { id: BigInt(w.run.table_id), store_id: h.a.store_id } });
      await h.tx.import_row_outcomes.create({
        data: { run_id: w.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id, source_id, table_key: 'ubl1', row_number: 1, outcome: 'excluded' },
      });
      const updated_at = new Date('2026-12-01T10:00:00.000Z');
      await h.tx.import_runs.updateMany({ where, data: { status: 'completed', completed_at: updated_at, archive_status: 'complete', updated_at } });
      await w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)));
      const run = await h.tx.import_runs.findFirstOrThrow({ where });
      expect([run.archive_status, run.updated_at]).toEqual(['pending', updated_at]);
    }));

  it('con una hoja de 50.000 filas por fuera y la base lenta, responde bien, cierra y cuenta todas (u5-34)', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const mine = { run_id: w.run.id, store_id: h.a.store_id, organization_id: h.a.organization_id };
      const source_id = (await h.insert('import_sources', { ...mine, file_name: 'lista.xlsx', sha256: 'b'.repeat(64), size_bytes: 1 })) as number;
      const sheet = (await h.insert('import_tables', { ...mine, source_id, table_key: 's1', status: 'skipped', row_count: 50_000 })) as number;
      await h.tx.import_tables.updateMany({
        where: { id: BigInt(sheet), store_id: h.a.store_id },
        data: { row_ledger: { received: 50_000, first_row: 1, last_row: 50_000, discarded: [] } },
      });
      await h.tx.$executeRawUnsafe(
        `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, data, action, status, created_at, updated_at)
         SELECT $1, $2, $3, $4, 'x:s1:' || n, n, '{}'::jsonb, 'create', 'valid', now(), now() FROM generate_series(1, 50000) AS n`,
        w.run.id, h.a.store_id, h.a.organization_id, sheet,
      );
      // Over the 5 s a transaction has when it asks for none. It goes with the rollback of the harness.
      await h.tx.$executeRawUnsafe(`CREATE FUNCTION u534_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5.2); RETURN NULL; END $$`);
      await h.tx.$executeRawUnsafe(`CREATE TRIGGER u534_slow BEFORE UPDATE OF tally ON import_runs FOR EACH STATEMENT EXECUTE FUNCTION u534_slow()`);

      const out = await w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)));
      expect(out).toMatchObject({ document_id: 90, run: { status: 'completed', close_reason: 'handed_off' } });
      expect(w.documents.importXml).toHaveBeenCalledTimes(1);
      const counted = await h.tx.import_row_outcomes.groupBy({ by: ['outcome'], where: { run_id: w.run.id, store_id: h.a.store_id, table_key: 's1' }, _count: { _all: true } });
      expect(counted.map((c) => [c.outcome, c._count._all])).toEqual([['excluded', 50_000]]);
    }), 90_000);

  it('dos tiendas: B y C (misma organización) no ven el run de A, y no tocan su estado', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      for (const store of [h.b, h.c]) {
        expect(await failure(w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)), store))).toEqual(notFound);
      }
      expect(w.documents.importXml).not.toHaveBeenCalled();
      expect((await w.decided()).received_document).toBeUndefined();
    }));

  it('el turno se toma en la base: con uno vivo → 409; uno viejo se retoma', () =>
    withTwoStores(async (h) => {
      const w = await world(h);
      const register = () => w.as(() => w.service.register(w.run.public_id, String(w.run.table_id)));
      const claim = (ago: number) =>
        h.tx.import_tables.updateMany({
          where: { id: BigInt(w.run.table_id), store_id: h.a.store_id },
          data: { decided_by: { received_document: { status: 'registering', at: new Date(Date.now() - ago).toISOString() } } },
        });
      await claim(1000);
      expect(await failure(register())).toEqual(conflict);
      expect(w.documents.importXml).not.toHaveBeenCalled();
      await claim(RECEIVED_XML_CLAIM_MS + 1000);
      await expect(register()).resolves.toMatchObject({ document_id: 90 });
    }));
});

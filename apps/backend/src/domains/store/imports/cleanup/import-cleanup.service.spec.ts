import { Prisma } from '@prisma/client';

import { ImportCleanupService } from './import-cleanup.service';
import {
  IMPORT_CLEANUP_ITEM_MAX_CHUNKS,
  IMPORT_CLEANUP_STAGING_CHUNK,
  IMPORT_CLEANUP_STAGING_MAX_CHUNKS,
  LEGACY_TEMP_PREFIXES,
  importChatAttachmentKeptText,
} from './import-cleanup.constants';
import { undoWindowCutoff } from '../contracts/import-decisions';
import { RequestContextService } from '@common/context/request-context.service';
import { buildWorld, TENANT_A, TENANT_B } from './testing/import-cleanup-world';
import { EVENT_LISTENER_METADATA } from '@nestjs/event-emitter/dist/constants';
import { ImportSourceDisposalService } from './import-source-disposal.service';
import { IMPORT_RUN_FINISHED_EVENT } from '../runs/import-run-events';
import { purgeS3Versions } from './import-s3-purge';

/**
 * Retención del importador universal (ODD importador-universal T0.6, S12).
 * Fechas fijas: «ahora» es 2026-12-07 12:00 UTC.
 */
const NOW = new Date('2026-12-07T12:00:00.000Z');
const H24_AGO = new Date('2026-12-06T12:00:00.000Z');
const D7_AGO = new Date('2026-11-30T12:00:00.000Z');

function build() {
  const db = {
    import_runs: { updateMany: jest.fn(), findMany: jest.fn() },
    import_staging_rows: { findMany: jest.fn(), deleteMany: jest.fn() },
    import_run_items: { findMany: jest.fn(), updateMany: jest.fn() },
  };
  const prisma = { withoutScope: () => db };
  const s3 = { deleteObjects: jest.fn(), listObjectsPage: jest.fn() };
  const service = new ImportCleanupService(prisma as any, s3 as any);
  (service as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { db, s3, service, logger: (service as any).logger };
}

describe('ImportCleanupService', () => {
  describe('runs sin confirmar (24 h)', () => {
    it('pasa a expired los runs que esperan al usuario desde hace 24 h o con expires_at vencido', async () => {
      const { db, service } = build();
      db.import_runs.updateMany.mockResolvedValue({ count: 3 });

      await expect(service.expireUnconfirmedRuns(NOW)).resolves.toBe(3);

      expect(db.import_runs.updateMany).toHaveBeenCalledWith({
        where: {
          completed_at: null,
          vex_row_reservation: { equals: Prisma.AnyNull },
          AND: [
            {
              OR: [
                { status: { in: ['uploaded', 'analyzing', 'ready'] } },
                {
                  status: 'needs_input',
                  OR: [{ needs_input_reason: null }, { needs_input_reason: { notIn: ['approval'] } }],
                },
              ],
            },
            {
              OR: [
                { expires_at: { lte: NOW } },
                { expires_at: null, created_at: { lte: H24_AGO } },
              ],
            },
          ],
        },
        data: { status: 'expired' },
      });
    });

    it('nunca vence una continuación ni un needs_input(approval): son del reconciliador de la carga (u2-07)', async () => {
      const { db, service } = build();
      db.import_runs.updateMany.mockResolvedValue({ count: 0 });

      await service.expireUnconfirmedRuns(NOW);

      const where = db.import_runs.updateMany.mock.calls[0][0].where;
      // A run that already wrote data keeps its «Deshacer» (§13.2).
      expect(where.completed_at).toBeNull();
      const needsInput = where.AND[0].OR.find((c: { status?: unknown }) => c.status === 'needs_input');
      expect(needsInput.OR).toContainEqual({ needs_input_reason: { notIn: ['approval'] } });
      expect(JSON.stringify(where.AND[0].OR[0])).not.toContain('needs_input');
    });
  });

  describe('staging', () => {
    it('elige expirados, cancelados de más de 24 h y terminados de más de 7 días; nunca applying ni reverting', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([]);

      await service.purgeStaging(NOW);

      const where = db.import_runs.findMany.mock.calls[0][0].where;
      expect(where.staging_rows).toEqual({ some: {} });
      expect(where.OR).toEqual([
        { status: 'expired' },
        { status: { in: ['cancelled'] }, created_at: { lte: H24_AGO } },
        {
          status: { in: ['completed', 'partial', 'failed', 'reverted'] },
          updated_at: { lte: D7_AGO },
        },
      ]);
      const statuses = JSON.stringify(where);
      expect(statuses).not.toContain('applying');
      expect(statuses).not.toContain('reverting');
    });

    it('borra las filas por lotes y siempre con el store_id del run', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([{ id: 10, store_id: 4 }]);
      const full = Array.from({ length: IMPORT_CLEANUP_STAGING_CHUNK }, (_, i) => ({
        id: BigInt(i + 1),
      }));
      db.import_staging_rows.findMany
        .mockResolvedValueOnce(full)
        .mockResolvedValueOnce([{ id: BigInt(9_999_999) }]);
      db.import_staging_rows.deleteMany
        .mockResolvedValueOnce({ count: IMPORT_CLEANUP_STAGING_CHUNK })
        .mockResolvedValueOnce({ count: 1 });

      await expect(service.purgeStaging(NOW)).resolves.toEqual({
        runs: 1,
        rows: IMPORT_CLEANUP_STAGING_CHUNK + 1,
      });

      expect(db.import_staging_rows.findMany).toHaveBeenCalledTimes(2);
      for (const [args] of db.import_staging_rows.deleteMany.mock.calls) {
        expect(args.where).toMatchObject({ run_id: 10, store_id: 4 });
      }
      expect(db.import_staging_rows.deleteMany.mock.calls[1][0].where.id).toEqual({
        in: [BigInt(9_999_999)],
      });
    });

    it('acota los lotes por pasada; la siguiente pasada continúa', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([{ id: 10, store_id: 4 }]);
      const full = Array.from({ length: IMPORT_CLEANUP_STAGING_CHUNK }, (_, i) => ({
        id: BigInt(i + 1),
      }));
      db.import_staging_rows.findMany.mockResolvedValue(full);
      db.import_staging_rows.deleteMany.mockResolvedValue({
        count: IMPORT_CLEANUP_STAGING_CHUNK,
      });

      const res = await service.purgeStaging(NOW);

      expect(db.import_staging_rows.deleteMany).toHaveBeenCalledTimes(
        IMPORT_CLEANUP_STAGING_MAX_CHUNKS,
      );
      expect(res.rows).toBe(IMPORT_CLEANUP_STAGING_MAX_CHUNKS * IMPORT_CLEANUP_STAGING_CHUNK);
    });
  });

  describe('retención de before y receipt (ventana de deshacer, 7 días)', () => {
    const HAS_UNDO = {
      OR: [
        { before: { not: Prisma.AnyNull } },
        { receipt: { not: Prisma.AnyNull } },
      ],
    };

    it('el corte de la ventana es el del contrato compartido', () => {
      expect(undoWindowCutoff(NOW)).toEqual(D7_AGO);
    });

    it('elige primero los runs vencidos y limpia sus ítems por run_id y store_id, sin borrar la fila', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([{ id: 10, store_id: 4 }]);
      db.import_run_items.findMany.mockResolvedValueOnce([{ id: 1n }, { id: 2n }]);
      db.import_run_items.updateMany.mockResolvedValue({ count: 2 });

      await expect(service.clearExpiredUndoData(NOW)).resolves.toBe(2);

      expect(db.import_runs.findMany.mock.calls[0][0].where).toEqual({
        status: { notIn: ['applying', 'reverting'] },
        updated_at: { lte: D7_AGO },
        items: { some: HAS_UNDO },
      });
      expect(db.import_run_items.findMany.mock.calls[0][0].where).toEqual({
        run_id: 10,
        store_id: 4,
        created_at: { lte: D7_AGO },
        ...HAS_UNDO,
      });
      expect(db.import_run_items.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1n, 2n] }, run_id: 10, store_id: 4 },
        data: { before: Prisma.DbNull, receipt: Prisma.DbNull },
      });
      expect((db.import_run_items as any).deleteMany).toBeUndefined();
    });

    it('acota los lotes de ítems por pasada entre todos los runs', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([
        { id: 10, store_id: 4 },
        { id: 11, store_id: 4 },
      ]);
      const full = Array.from({ length: 5_000 }, (_, i) => ({ id: BigInt(i + 1) }));
      db.import_run_items.findMany.mockResolvedValue(full);
      db.import_run_items.updateMany.mockResolvedValue({ count: 5_000 });

      await service.clearExpiredUndoData(NOW);

      expect(db.import_run_items.updateMany).toHaveBeenCalledTimes(
        IMPORT_CLEANUP_ITEM_MAX_CHUNKS,
      );
    });

    it('no escribe nada si no hay runs con datos de deshacer vencidos', async () => {
      const { db, service } = build();
      db.import_runs.findMany.mockResolvedValue([]);
      await expect(service.clearExpiredUndoData(NOW)).resolves.toBe(0);
      expect(db.import_run_items.findMany).not.toHaveBeenCalled();
      expect(db.import_run_items.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('sweep', () => {
    it('un paso que falla no detiene los demás y queda en el resumen', async () => {
      const { db, service, logger } = build();
      const disposal = {
        sweep: jest.fn().mockResolvedValue({
          runs: 1,
          sources_deleted: 1,
          sources_failed: 0,
          chat_attachments: 0,
          archives_released: 0,
          archives_failed: 0,
          chat_keys_purged: 0,
        }),
      };
      (service as any).disposal = disposal;
      db.import_runs.updateMany.mockRejectedValue(new Error('db down'));
      db.import_runs.findMany.mockResolvedValue([]);

      const summary = await service.sweep(NOW);

      expect(summary.errors).toEqual(['expire: db down']);
      expect(disposal.sweep).toHaveBeenCalledWith(NOW);
      expect(summary.sources_deleted).toBe(1);
      expect(logger.error).toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('files_deleted=1'));
    });
  });

  describe('prefijos heredados', () => {
    const OLD = new Date('2026-11-29T00:00:00.000Z'); // 8 días
    const YOUNG = new Date('2026-12-06T00:00:00.000Z'); // 1 día

    it('recorre los 6 prefijos y borra solo lo de más de 7 días, con log por prefijo', async () => {
      const { s3, service, logger } = build();
      s3.listObjectsPage.mockImplementation(async (prefix: string) => ({
        objects: [
          { key: `${prefix}1/old`, last_modified: OLD },
          { key: `${prefix}1/young`, last_modified: YOUNG },
          { key: `${prefix}1/unknown`, last_modified: null },
        ],
        next_token: null,
      }));
      s3.deleteObjects.mockImplementation(async (keys: string[]) => ({
        deleted: keys,
        failed: [],
      }));

      const results = await service.sweepLegacyTemp(NOW);

      expect(LEGACY_TEMP_PREFIXES).toEqual([
        'ai-scans/',
        'tmp/bulk-employees/',
        'tmp/bulk-products/',
        'tmp/bulk-adjustments/',
        'tmp/bulk-images/',
        'tmp/bulk-customers/',
      ]);
      expect(results.map((r) => r.prefix)).toEqual(LEGACY_TEMP_PREFIXES);
      for (const prefix of LEGACY_TEMP_PREFIXES) {
        expect(s3.deleteObjects).toHaveBeenCalledWith([`${prefix}1/old`]);
      }
      expect(results.every((r) => r.deleted === 1 && r.scanned === 3 && r.completed)).toBe(true);
      expect(logger.log).toHaveBeenCalledWith(
        'Legacy temp ai-scans/: scanned=3 deleted=1 failed=0',
      );
    });

    it('un prefijo largo sigue desde la última key en la siguiente pasada', async () => {
      const { s3, service } = build();
      let page = 0;
      s3.listObjectsPage.mockImplementation(async (prefix: string) => {
        if (prefix !== 'ai-scans/') return { objects: [], next_token: null };
        page++;
        return {
          objects: [{ key: `ai-scans/k${page}`, last_modified: YOUNG }],
          next_token: `tok${page}`,
        };
      });

      const first = await service.sweepLegacyTemp(NOW);
      expect(first[0]).toMatchObject({ prefix: 'ai-scans/', completed: false, scanned: 20 });

      s3.listObjectsPage.mockClear();
      await service.sweepLegacyTemp(NOW);
      expect(s3.listObjectsPage).toHaveBeenCalledWith('ai-scans/', {
        continuationToken: undefined,
        startAfter: 'ai-scans/k20',
      });
    });

    it('un error de S3 en un prefijo no detiene los demás', async () => {
      const { s3, service, logger } = build();
      s3.listObjectsPage.mockImplementation(async (prefix: string) => {
        if (prefix === 'ai-scans/') throw new Error('throttled');
        return { objects: [{ key: `${prefix}x`, last_modified: OLD }], next_token: null };
      });
      s3.deleteObjects.mockImplementation(async (keys: string[]) => ({ deleted: keys, failed: [] }));

      const results = await service.sweepLegacyTemp(NOW);

      expect(results[0]).toMatchObject({ prefix: 'ai-scans/', deleted: 0, completed: false });
      expect(results.slice(1).every((r) => r.deleted === 1)).toBe(true);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ai-scans/'));
    });
  });
});

/**
 * u2-06 (D5, §11.3, §4.5, SP22): borrado del original y de todo el prefijo
 * del run (original y `pages/`), con versiones, sobre el doble en memoria de
 * la base y de un bucket con versionado. Dos tiendas en todos los casos.
 * Fechas fijas: «ahora» es 2026-12-07 12:00 UTC.
 */
describe('Borrado del original (D5, u2-06)', () => {
  afterEach(() => {
    // `RequestContextService.run` deja un contexto estático: no lo hereda otro caso.
    (RequestContextService as unknown as { currentContext?: unknown }).currentContext = undefined;
  });

  const at = (iso: string) => new Date(iso);
  const finished = (r: { id: number; store_id: number }, status: string) => ({
    run_id: r.id,
    store_id: r.store_id,
    status: status as never,
    applied_rows: 1,
    vex_row_reservation: null,
  });

  it.each([
    ['completed', {}],
    ['partial', {}],
    ['failed', { failure_code: 'apply_nothing_applied' }],
  ])(
    'al salir de applying a %s se borra el prefijo del run (original y pages/, todas las versiones) y la fuente queda deleted',
    async (status, extra) => {
      const w = buildWorld(NOW);
      const a = w.run(TENANT_A, status, extra);
      const sa = w.source(a);
      const b = w.run(TENANT_B, status, extra);
      const sb = w.source(b);
      expect(w.s3.keys(w.prefixOf(a)).filter((k) => k.includes('/pages/'))).toHaveLength(4);

      await w.disposal.onRunFinished(finished(a, status));

      // Nada del run queda en el bucket: ni versiones ni marcadores.
      expect(w.s3.versions.filter((v) => v.key.startsWith(w.prefixOf(a)))).toEqual([]);
      expect(w.sourceRow(sa.id)).toMatchObject({
        storage_status: 'deleted',
        delete_reason: 'load_finished',
        s3_key: null,
        // El post-proceso del evento corre con la hora real.
        deleted_at: expect.any(Date),
        sha256: 'a'.repeat(64),
        file_name: 'clientes.xlsx',
      });
      expect(w.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'import.source_deleted',
          resource: 'import_run',
          resourceId: a.id,
          storeId: TENANT_A.store_id,
          organizationId: TENANT_A.organization_id,
          metadata: expect.objectContaining({
            public_id: a.public_id,
            reason: 'load_finished',
            sources: 1,
            // §9.3: origen y archivos (nombre enmascarado tal como se guardó, y sha256).
            origin: 'importer',
            files: [{ file_name: 'clientes.xlsx', sha256: 'a'.repeat(64) }],
          }),
        }),
      );
      // La otra tienda, con un run igual, no se toca hasta su propio evento.
      expect(w.s3.keys(w.prefixOf(b))).toHaveLength(5);
      expect(w.sourceRow(sb.id).storage_status).toBe('stored');
    },
  );

  it('applying → ready no dispara: el run vuelve a revisión y conserva el original', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'ready');
    const sa = w.source(a);

    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('not_due');

    expect(w.s3.keys(w.prefixOf(a))).toHaveLength(5);
    expect(w.sourceRow(sa.id).storage_status).toBe('stored');
  });

  it('un run en applying a las 72 h pierde el original (max_age); el de 71 h y la otra tienda no', async () => {
    const w = buildWorld(NOW);
    w.setNow(at('2026-12-04T12:00:00.000Z')); // 72 h antes
    const old = w.run(TENANT_A, 'applying');
    const sOld = w.source(old);
    const oldB = w.run(TENANT_B, 'queued');
    w.setNow(at('2026-12-04T13:00:00.000Z')); // 71 h antes
    const young = w.run(TENANT_A, 'applying');
    const sYoung = w.source(young);
    const sOldB = w.source(oldB, { created_at: at('2026-12-04T13:00:00.000Z') });
    w.setNow(NOW);

    const summary = await w.cleanup.sweep(NOW);

    expect(summary.sources_deleted).toBe(1);
    expect(w.s3.keys(w.prefixOf(old))).toEqual([]);
    expect(w.sourceRow(sOld.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'max_age' });
    // La carga sigue: el run no cambia de estado (usa el staging, no el archivo).
    expect(w.runRow(old.id).status).toBe('applying');
    expect(w.sourceRow(sYoung.id).storage_status).toBe('stored');
    expect(w.s3.keys(w.prefixOf(young))).toHaveLength(5);
    expect(w.sourceRow(sOldB.id).storage_status).toBe('stored');
    expect(w.s3.keys(w.prefixOf(oldB))).toHaveLength(5);
  });

  it('cancelado → solo la copia de imports/: el adjunto del chat sigue intacto', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'cancelled');
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });

    await w.disposal.onRunFinished(finished(a, 'cancelled'));

    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'deleted',
      delete_reason: 'cancelled',
      chat_attachment_kept: null,
    });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
    expect(w.s3.keys(att.derived_text_key)).toEqual([att.derived_text_key]);
  });

  it('un run de la tienda A vence después de un ai-scan de la tienda B: la copia de A se borra y nada de B cambia', async () => {
    const w = buildWorld(NOW);
    const attA = w.attachment(TENANT_A);
    const attB = w.attachment(TENANT_B);
    w.setNow(at('2026-12-06T10:00:00.000Z'));
    const a = w.run(TENANT_A, 'ready', { expires_at: at('2026-12-07T11:00:00.000Z') });
    const sa = w.source(a, { origin_ref: `vex_attachment:${attA.id}` });
    const b = w.run(TENANT_B, 'ready', { expires_at: at('2026-12-08T11:00:00.000Z') });
    const sb = w.source(b, { origin_ref: `vex_attachment:${attB.id}` });
    w.setNow(NOW);
    // `ai-scan` usa `run`, que deja el contexto estático de B en el worker.
    RequestContextService.run(
      { store_id: TENANT_B.store_id, organization_id: TENANT_B.organization_id, user_id: TENANT_B.user_id, is_super_admin: false, is_owner: false },
      () => undefined,
    );
    expect(RequestContextService.getContext()?.store_id).toBe(TENANT_B.store_id);

    const summary = await w.cleanup.sweep(NOW);

    expect(summary.runs_expired).toBe(1);
    expect(w.runRow(a.id).status).toBe('expired');
    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'expired' });
    // Vencer no toca el adjunto del chat (SP22).
    expect(w.attachmentRow(attA.id)).toBeDefined();
    // Nada de B cambió.
    expect(w.runRow(b.id).status).toBe('ready');
    expect(w.sourceRow(sb.id).storage_status).toBe('stored');
    expect(w.s3.keys(w.prefixOf(b))).toHaveLength(5);
    expect(w.attachmentRow(attB.id)).toBeDefined();
    expect(w.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
  });

  it('con el contexto de B colgado, la carga terminada de A borra el adjunto de A y deja intacto el de B', async () => {
    const w = buildWorld(NOW);
    const attA = w.attachment(TENANT_A, { id: 801 });
    const attB = w.attachment(TENANT_B, { id: 802 });
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a, { origin_ref: `vex_attachment:${attA.id}` });
    // Un ref de A que apunta al id de B: los predicados explícitos lo protegen.
    const sForeign = w.source(a, { origin_ref: `vex_attachment:${attB.id}` }, { putObjects: false });
    RequestContextService.run(
      { store_id: TENANT_B.store_id, organization_id: TENANT_B.organization_id, user_id: TENANT_B.user_id, is_super_admin: false, is_owner: false },
      () => undefined,
    );

    await w.disposal.onRunFinished(finished(a, 'completed'));

    expect(w.attachmentRow(attA.id)).toBeUndefined();
    expect(w.s3.keys(attA.s3_key)).toEqual([]);
    expect(w.sourceRow(sa.id)).toMatchObject({ chat_attachment_kept: 'deleted', chat_attachment_s3_keys: null });
    expect(w.attachmentRow(attB.id)).toBeDefined();
    expect(w.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
    expect(w.sourceRow(sForeign.id).chat_attachment_kept).toBe('missing');
  });

  it('dos hermanos de «Dividir»: cargar la parte 1 deja el objeto; cancelar la parte 2 lo borra y ambas fuentes quedan deleted', async () => {
    const w = buildWorld(NOW);
    const group = '11111111-1111-4111-8111-111111111111';
    const p1 = w.run(TENANT_A, 'completed', { split_group_id: group, split_part: 1 });
    const p2 = w.run(TENANT_A, 'ready', { split_group_id: group, split_part: 2 });
    const s1 = w.source(p1);
    const s2 = w.source(p2, {}, { keyRun: p1, putObjects: false });
    expect(w.sourceRow(s2.id).s3_key).toBe(w.sourceRow(s1.id).s3_key);

    await expect(w.disposal.disposeRun(p1.id, p1.store_id, NOW)).resolves.toBe('waiting');
    expect(w.s3.keys(w.prefixOf(p1))).toHaveLength(5);
    expect([w.sourceRow(s1.id).storage_status, w.sourceRow(s2.id).storage_status]).toEqual(['stored', 'stored']);
    // El grupo se bloquea en orden de id con el tenant explícito.
    const lock = w.mem.rawQueries[0];
    expect(lock.sql).toContain('FOR UPDATE');
    expect(lock.sql).toContain('"store_id" =');
    expect(lock.values).toEqual([group, TENANT_A.store_id]);

    w.runRow(p2.id).status = 'cancelled';
    await w.disposal.onRunFinished(finished(p2, 'cancelled'));

    expect(w.s3.keys(w.prefixOf(p1))).toEqual([]);
    expect(w.sourceRow(s1.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'load_finished' });
    expect(w.sourceRow(s2.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'cancelled' });
  });

  it('adjunto ligado de un grupo que espera: no se audita «copia borrada» hasta que la copia de imports/ se borra de verdad', async () => {
    const w = buildWorld(NOW);
    const group = '33333333-3333-4333-8333-333333333333';
    const att = w.attachment(TENANT_A, { linked_entity_type: 'expense', linked_entity_id: 77 });
    const p1 = w.run(TENANT_A, 'completed', { split_group_id: group, split_part: 1 });
    const p2 = w.run(TENANT_A, 'ready', { split_group_id: group, split_part: 2 });
    const s1 = w.source(p1, { origin_ref: `vex_attachment:${att.id}` });
    w.source(p2, {}, { keyRun: p1, putObjects: false });
    const copyAudits = () =>
      w.audit.log.mock.calls.filter(
        ([entry]: [{ metadata?: { scope?: string } }]) => entry.metadata?.scope === 'imports_copy',
      );

    await expect(w.disposal.disposeRun(p1.id, p1.store_id, NOW)).resolves.toBe('waiting');
    // The copy still exists: nothing is decided nor audited, the attachment stays.
    expect(w.s3.keys(w.prefixOf(p1))).toHaveLength(5);
    expect(w.sourceRow(s1.id).chat_attachment_kept).toBeNull();
    expect(copyAudits()).toEqual([]);
    expect(w.attachmentRow(att.id)).toBeDefined();
    // The hourly sweep does not decide it either while the group waits.
    await w.cleanup.sweep(at('2026-12-07T13:00:00.000Z'));
    expect(w.sourceRow(s1.id).chat_attachment_kept).toBeNull();
    expect(copyAudits()).toEqual([]);

    w.runRow(p2.id).status = 'cancelled';
    await w.disposal.onRunFinished(finished(p2, 'cancelled'));

    expect(w.s3.keys(w.prefixOf(p1))).toEqual([]);
    expect(w.sourceRow(s1.id)).toMatchObject({ storage_status: 'deleted', chat_attachment_kept: 'linked' });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(copyAudits()).toEqual([
      [
        expect.objectContaining({
          resourceId: p1.id,
          metadata: expect.objectContaining({
            chat_attachment_kept: 'linked',
            linked_entity_type: 'expense',
            chat_notice: 'El archivo se conserva porque está guardado en un gasto',
          }),
        }),
      ],
    ]);
  });

  it('grupo de 2 por el barrido: sale la parte 1 → el objeto sigue; sale la parte 2 → se borra y las dos filas quedan deleted', async () => {
    const w = buildWorld(NOW);
    const group = '22222222-2222-4222-8222-222222222222';
    const p1 = w.run(TENANT_A, 'completed', { split_group_id: group, split_part: 1 });
    const p2 = w.run(TENANT_A, 'applying', { split_group_id: group, split_part: 2 });
    const s1 = w.source(p1);
    const s2 = w.source(p2, {}, { keyRun: p1, putObjects: false });
    // Otra tienda con un grupo del mismo id no se mezcla.
    const other = w.run(TENANT_B, 'completed', { split_group_id: group, split_part: 1 });
    const sOther = w.source(other);

    await w.cleanup.sweep(NOW);
    expect(w.s3.keys(w.prefixOf(p1))).toHaveLength(5);
    expect(w.sourceRow(s1.id).storage_status).toBe('stored');
    // B no tiene hermanos vivos: su objeto se va solo.
    expect(w.sourceRow(sOther.id).storage_status).toBe('deleted');

    w.runRow(p2.id).status = 'completed';
    await w.cleanup.sweep(at('2026-12-07T13:00:00.000Z'));

    expect(w.s3.keys(w.prefixOf(p1))).toEqual([]);
    expect(w.sourceRow(s1.id).storage_status).toBe('deleted');
    expect(w.sourceRow(s2.id).storage_status).toBe('deleted');
  });

  it('S3 caído: delete_failed con reintento por backoff; al 5.º fallo una sola alerta; al volver S3 se borra', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a);
    w.s3.down = true;

    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('failed');
    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'delete_failed', delete_attempts: 1 });

    // Dentro del backoff (1 h tras el 1.er fallo) el barrido no lo toma.
    w.s3.calls.length = 0;
    await w.cleanup.sweep(at('2026-12-07T12:30:00.000Z'));
    expect(w.s3.calls.filter((c) => c.startsWith('list:imports/'))).toEqual([]);

    // Fallos 2..5, cada uno pasado su backoff.
    let clock = NOW.getTime();
    for (const hours of [1, 2, 4, 8]) {
      clock += hours * 60 * 60 * 1000 + 1;
      w.setNow(new Date(clock));
      await w.cleanup.sweep(new Date(clock));
    }
    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'delete_failed', delete_attempts: 5 });
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: 'IMPORT_SOURCE_DELETE_FAILED',
        severity: 'critical',
        storeId: TENANT_A.store_id,
        groupKey: 'import-source-delete-failed',
      }),
    );

    w.s3.down = false;
    clock += 12 * 60 * 60 * 1000 + 1;
    w.setNow(new Date(clock));
    const summary = await w.cleanup.sweep(new Date(clock));
    expect(summary.sources_deleted).toBe(1);
    expect(w.sourceRow(sa.id).storage_status).toBe('deleted');
    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
  });

  it('S3 caído al borrar el adjunto: la fila ya no existe, las claves quedan guardadas y el barrido las borra después', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });
    w.s3.down = true;

    await w.disposal.disposeRun(a.id, a.store_id, NOW);

    expect(w.attachmentRow(att.id)).toBeUndefined();
    expect(w.sourceRow(sa.id)).toMatchObject({
      chat_attachment_kept: 'deleted',
      chat_attachment_s3_keys: {
        keys: [att.s3_key, att.derived_text_key],
        attempts: 1,
        failed_at: NOW.toISOString(),
      },
    });
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);

    w.s3.down = false;
    const later = at('2026-12-07T14:00:00.000Z');
    w.setNow(later);
    await w.cleanup.sweep(later);

    expect(w.s3.keys(att.s3_key)).toEqual([]);
    expect(w.s3.keys(att.derived_text_key)).toEqual([]);
    expect(w.sourceRow(sa.id).chat_attachment_s3_keys).toBeNull();
    expect(w.sourceRow(sa.id).storage_status).toBe('deleted');
    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
  });

  it('el barrido recupera un evento perdido: carga terminada sin post-proceso → original y adjunto sin vínculo borrados', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'partial');
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });

    await w.cleanup.sweep(NOW);

    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'deleted', chat_attachment_kept: 'deleted' });
    expect(w.attachmentRow(att.id)).toBeUndefined();
    expect(w.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          scope: 'chat_attachment',
          chat_attachment_kept: 'deleted',
          chat_notice: `Archivo eliminado tras importar (#${a.number})`,
        }),
      }),
    );
  });

  it('un análisis fallido tras applying → ready (con apply_job_id puesto) no borra el adjunto del chat', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    // Se confirmó (apply_job_id), volvió a ready, se reanalizó y falló.
    const a = w.run(TENANT_A, 'failed', { failure_code: 'analysis_infra', apply_job_id: 'import-apply:x:confirm' });
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });

    await w.disposal.onRunFinished(finished(a, 'failed'));
    await w.cleanup.sweep(NOW);

    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'deleted',
      delete_reason: 'analysis_failed',
      chat_attachment_kept: null,
    });
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
  });

  it('una fuente que la F0 ya borró (deleted_at puesto) no se vuelve a tomar ni a auditar', async () => {
    const w = buildWorld(NOW);
    const f0DeletedAt = at('2026-12-01T00:00:00.000Z');
    const a = w.run(TENANT_A, 'completed', { created_at: at('2026-11-20T00:00:00.000Z') });
    const sa = w.source(
      a,
      { storage_status: 'pending_upload', deleted_at: f0DeletedAt, created_at: at('2026-11-20T00:00:00.000Z') },
      { putObjects: false },
    );

    await w.cleanup.sweep(NOW);
    await w.disposal.onRunFinished(finished(a, 'completed'));

    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'pending_upload', deleted_at: f0DeletedAt });
    expect(w.audit.log).not.toHaveBeenCalled();
  });

  it('un delete_pending de un job vivo se respeta 10 min; pasado ese margen el barrido lo retoma', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a, { storage_status: 'delete_pending', updated_at: at('2026-12-07T11:55:00.000Z') });

    await w.cleanup.sweep(NOW);
    expect(w.sourceRow(sa.id).storage_status).toBe('delete_pending');
    expect(w.s3.keys(w.prefixOf(a))).toHaveLength(5);

    const later = at('2026-12-07T12:06:00.000Z');
    await w.cleanup.sweep(later);
    expect(w.sourceRow(sa.id).storage_status).toBe('deleted');
    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
  });

  it('el post-proceso escucha import.run.finished', () => {
    const listeners = Reflect.getMetadata(
      EVENT_LISTENER_METADATA,
      ImportSourceDisposalService.prototype.onRunFinished,
    ) as { event: string }[];
    expect(listeners.map((l) => l.event)).toEqual([IMPORT_RUN_FINISHED_EVENT]);
  });

  it('el análisis fallido borra la copia y no toca el adjunto del chat', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'failed', { failure_code: 'file_unreadable' });
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });

    await w.disposal.onRunFinished(finished(a, 'failed'));

    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'analysis_failed' });
    expect(w.attachmentRow(att.id)).toBeDefined();
  });

  it('grupo «Dividir» con la parte 2 aún en applying a las 72 h: el tope no espera a nadie y las dos fuentes quedan deleted', async () => {
    const w = buildWorld(NOW);
    const group = '33333333-3333-4333-8333-333333333333';
    w.setNow(at('2026-12-04T12:00:00.000Z')); // 72 h antes
    const p1 = w.run(TENANT_A, 'completed', { split_group_id: group, split_part: 1 });
    const p2 = w.run(TENANT_A, 'applying', { split_group_id: group, split_part: 2 });
    const s1 = w.source(p1);
    const s2 = w.source(p2, {}, { keyRun: p1, putObjects: false });
    w.setNow(NOW);

    await w.cleanup.sweep(NOW);

    expect(w.s3.keys(w.prefixOf(p1))).toEqual([]);
    expect(w.sourceRow(s1.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'load_finished' });
    expect(w.sourceRow(s2.id)).toMatchObject({ storage_status: 'deleted', delete_reason: 'max_age' });
    expect(w.runRow(p2.id).status).toBe('applying');
  });

  it('una clave fuera del prefijo de los runs del borrado (otro run vivo) no se borra: el borrado nunca se abre', async () => {
    const w = buildWorld(NOW);
    const alive = w.run(TENANT_A, 'applying');
    w.source(alive);
    const a = w.run(TENANT_A, 'completed');
    // Anomalía: la fuente de `a` apunta al prefijo de `alive` (p. ej. una parte 2 sin split_group_id).
    const sa = w.source(a, {}, { keyRun: alive, putObjects: false });

    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('deleted');

    expect(w.s3.keys(w.prefixOf(alive))).toHaveLength(5);
    expect(w.s3.calls.filter((c) => c.startsWith(`list:${w.prefixOf(alive)}`))).toEqual([]);
    // El registro no afirma un borrado que no ocurrió: conserva la clave y dice por qué.
    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'deleted',
      delete_reason: 'lifecycle_rule',
      s3_key: expect.stringContaining(w.prefixOf(alive)),
    });
    expect(w.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: a.id,
        metadata: expect.objectContaining({ scope: 'original', left_to_lifecycle: true }),
      }),
    );
    // Nunca se vuelve a tomar.
    w.audit.log.mockClear();
    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('not_due');
    await w.cleanup.sweep(at('2026-12-07T13:00:00.000Z'));
    expect(w.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ resourceId: a.id }));
    expect(w.s3.keys(w.prefixOf(alive))).toHaveLength(5);
  });

  it('un prefijo enorme no cabe en una pasada: waiting sin fallo y el barrido lo termina pasado el margen', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a);
    w.s3.put(`${w.prefixOf(a)}pages/extra.jpg`, 45);

    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('waiting');
    expect(w.sourceRow(sa.id)).toMatchObject({ storage_status: 'delete_pending', delete_attempts: 0 });

    const later = at('2026-12-07T12:11:00.000Z');
    w.setNow(later);
    await w.cleanup.sweep(later);

    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    expect(w.sourceRow(sa.id).storage_status).toBe('deleted');
  });

  it('las claves del adjunto se reintentan con su propio contador (backoff del original) y al 5.º fallo una alerta del adjunto', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(
      a,
      {
        storage_status: 'deleted',
        deleted_at: NOW,
        s3_key: null,
        origin_ref: `vex_attachment:${att.id}`,
        chat_attachment_kept: 'deleted',
        chat_attachment_s3_keys: [att.s3_key, att.derived_text_key],
      },
      { putObjects: false },
    );
    w.mem.tables.ai_attachments.length = 0;
    w.s3.down = true;
    const keyCalls = () => w.s3.calls.filter((c) => c.includes('/ai-attachments/'));

    // Dentro de la primera hora no se toca.
    await w.cleanup.sweep(at('2026-12-07T12:30:00.000Z'));
    expect(keyCalls()).toEqual([]);

    let clock = NOW.getTime();
    for (const hours of [1, 1, 2, 4, 8]) {
      clock += hours * 60 * 60 * 1000 + 1;
      w.setNow(new Date(clock));
      await w.cleanup.sweep(new Date(clock));
    }
    expect(w.sourceRow(sa.id).chat_attachment_s3_keys).toMatchObject({ attempts: 5 });
    expect(w.sourceRow(sa.id).delete_attempts).toBe(0);
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        errorType: 'IMPORT_SOURCE_DELETE_FAILED',
        storeId: TENANT_A.store_id,
        details: expect.objectContaining({ what: 'chat_attachment', attempts: 5 }),
      }),
    );

    // Dentro del backoff de 12 h no se reintenta; pasado, S3 vuelve y se borran.
    w.s3.calls.length = 0;
    await w.cleanup.sweep(new Date(clock + 60 * 60 * 1000));
    expect(keyCalls()).toEqual([]);
    w.s3.down = false;
    clock += 12 * 60 * 60 * 1000 + 1;
    w.setNow(new Date(clock));
    await w.cleanup.sweep(new Date(clock));
    expect(w.s3.keys(att.s3_key)).toEqual([]);
    expect(w.sourceRow(sa.id).chat_attachment_s3_keys).toBeNull();
  });

  it('adjuntos cuya decisión falla siempre no bloquean a los siguientes: el barrido sigue con un cursor', async () => {
    const w = buildWorld(NOW);
    const sources: { id: number }[] = [];
    for (let i = 0; i < 51; i++) {
      const att = w.attachment(TENANT_A, { id: 900 + i });
      const r = w.run(TENANT_A, 'completed');
      sources.push(
        w.source(
          r,
          { storage_status: 'deleted', deleted_at: NOW, s3_key: null, origin_ref: `vex_attachment:${att.id}` },
          { putObjects: false },
        ),
      );
    }
    const real = w.attachments.deleteImportedAttachment.bind(w.attachments);
    jest
      .spyOn(w.attachments, 'deleteImportedAttachment')
      .mockImplementation(async (input) =>
        input.attachmentId < 950 ? Promise.reject(new Error('fallo persistente')) : real(input),
      );

    await w.cleanup.sweep(NOW);
    expect(w.sourceRow(sources[50].id).chat_attachment_kept).toBeNull();
    await w.cleanup.sweep(at('2026-12-07T13:00:00.000Z'));

    expect(w.sourceRow(sources[50].id).chat_attachment_kept).toBe('deleted');
    expect(w.attachmentRow(950)).toBeUndefined();
    expect(w.sourceRow(sources[0].id).chat_attachment_kept).toBeNull();
  });
  it('carrera partial → queued: el adjunto no queda «missing»; se decide cuando el run vuelve a salir de applying', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'partial');
    const sa = w.source(a, { origin_ref: `vex_attachment:${att.id}` });
    const real = w.attachments.deleteImportedAttachment.bind(w.attachments);
    const spy = jest
      .spyOn(w.attachments, 'deleteImportedAttachment')
      .mockImplementationOnce(async (input) => {
        // Una continuación reanuda el run entre la lectura y la decisión.
        w.runRow(a.id).status = 'queued';
        return real(input);
      });

    await w.disposal.onRunFinished(finished(a, 'partial'));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(w.sourceRow(sa.id).chat_attachment_kept).toBeNull();
    expect(w.attachmentRow(att.id)).toBeDefined();

    // Termina la continuación: el barrido decide y borra el adjunto sin vínculo.
    w.runRow(a.id).status = 'completed';
    await w.cleanup.sweep(at('2026-12-07T13:00:00.000Z'));
    expect(w.sourceRow(sa.id).chat_attachment_kept).toBe('deleted');
    expect(w.attachmentRow(att.id)).toBeUndefined();
  });

  it('los fallos del original no adelantan la alerta del adjunto: cada borrado cuenta solo los suyos', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    const sa = w.source(a, {
      origin_ref: `vex_attachment:${att.id}`,
      storage_status: 'delete_failed',
      delete_attempts: 4,
      updated_at: at('2026-12-06T12:00:00.000Z'),
    });
    jest
      .spyOn(w.attachments, 'purgeImportedAttachmentObjects')
      .mockRejectedValue(new Error('S3 caído para los adjuntos'));

    await w.cleanup.sweep(NOW);
    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'deleted',
      // The original keeps the count of its own failures.
      delete_attempts: 4,
      chat_attachment_kept: 'deleted',
      chat_attachment_s3_keys: expect.objectContaining({ attempts: 1 }),
    });

    const later = at('2026-12-07T13:00:01.000Z');
    w.setNow(later);
    await w.cleanup.sweep(later);
    expect(w.sourceRow(sa.id).chat_attachment_s3_keys).toMatchObject({ attempts: 2 });
    expect(w.sourceRow(sa.id).delete_attempts).toBe(4);
    expect(w.alerts.capture).not.toHaveBeenCalled();
  });

  it('un reintento de las claves del adjunto no corre el backoff ni el contador del original en delete_failed', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    // Original failed 50 min ago (attempt 1 → retried 1 h after); the keys
    // of the already deleted attachment failed 2 h ago (due now).
    const failedAt = at('2026-12-07T11:10:00.000Z');
    const sa = w.source(a, {
      origin_ref: `vex_attachment:${att.id}`,
      storage_status: 'delete_failed',
      delete_attempts: 1,
      chat_attachment_kept: 'deleted',
      chat_attachment_s3_keys: {
        keys: [att.s3_key],
        attempts: 1,
        failed_at: '2026-12-07T10:00:00.000Z',
      },
      updated_at: failedAt,
    });
    w.mem.tables.ai_attachments.length = 0;
    const purge = jest
      .spyOn(w.attachments, 'purgeImportedAttachmentObjects')
      .mockRejectedValue(new Error('S3 caído para los adjuntos'));

    await w.cleanup.sweep(NOW);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'delete_failed',
      delete_attempts: 1,
      chat_attachment_s3_keys: { keys: [att.s3_key], attempts: 2, failed_at: NOW.toISOString() },
    });
    expect(w.sourceRow(sa.id).updated_at).toEqual(failedAt);

    // 1 h after the original's failure it is retried (and deleted), on time.
    const due = at('2026-12-07T12:10:01.000Z');
    w.setNow(due);
    await w.cleanup.sweep(due);
    expect(w.sourceRow(sa.id).storage_status).toBe('deleted');
    expect(w.s3.keys(w.prefixOf(a))).toEqual([]);
    // The keys wait for their own backoff (2 h after their 2nd failure).
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('un listado incompleto de las claves del adjunto cuenta como intento: backoff y, al 5.º, alerta', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const att = w.attachment(TENANT_A);
    const sa = w.source(
      a,
      {
        storage_status: 'deleted',
        deleted_at: NOW,
        s3_key: null,
        origin_ref: `vex_attachment:${att.id}`,
        chat_attachment_kept: 'deleted',
        chat_attachment_s3_keys: [att.s3_key],
      },
      { putObjects: false },
    );
    const spy = jest
      .spyOn(w.attachments, 'purgeImportedAttachmentObjects')
      .mockResolvedValue({ complete: false, skipped: [] });

    let clock = NOW.getTime();
    for (const hours of [1, 1, 2, 4, 8]) {
      clock += hours * 60 * 60 * 1000 + 1;
      w.setNow(new Date(clock));
      await w.cleanup.sweep(new Date(clock));
    }
    // Dentro del backoff no se reintenta.
    await w.cleanup.sweep(new Date(clock + 60 * 60 * 1000));

    expect(spy).toHaveBeenCalledTimes(5);
    expect(w.sourceRow(sa.id)).toMatchObject({
      delete_attempts: 0,
      chat_attachment_s3_keys: { keys: [att.s3_key], attempts: 5 },
    });
    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ what: 'chat_attachment', attempts: 5 }) }),
    );
  });

  it('una decisión del adjunto que falla siempre alerta al 5.º intento (una vez) y no queda en silencio', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    w.source(
      a,
      { storage_status: 'deleted', deleted_at: NOW, s3_key: null, origin_ref: `vex_attachment:${att.id}` },
      { putObjects: false },
    );
    jest.spyOn(w.attachments, 'deleteImportedAttachment').mockRejectedValue(new Error('fallo persistente'));

    for (let i = 0; i < 6; i++) await w.cleanup.sweep(new Date(NOW.getTime() + i * 60 * 60 * 1000));

    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: TENANT_A.store_id,
        details: expect.objectContaining({ what: 'chat_decision', attempts: 5, run_id: a.id }),
      }),
    );
    expect(w.attachmentRow(att.id)).toBeDefined();
  });

  it('el texto del adjunto ligado nombra el registro también con el dominio que escribe el puente de API', () => {
    expect(importChatAttachmentKeptText('expenses')).toBe('El archivo se conserva porque está guardado en un gasto');
    expect(importChatAttachmentKeptText('purchase_orders')).toBe(
      'El archivo se conserva porque está guardado en una orden de compra',
    );
    expect(importChatAttachmentKeptText('expense')).toBe('El archivo se conserva porque está guardado en un gasto');
    expect(importChatAttachmentKeptText('desconocido')).toBe(
      'El archivo se conserva porque está guardado en un registro',
    );
  });
  // ─── Lista cerrada, ronda 1 (revisiones 4a/4b/4c) ──────────────────────────

  it('«Dividir» con un adjunto del chat sin vínculo: sale la parte 1 → el adjunto sigue; sale la parte 2 → se borra y las dos fuentes quedan deleted', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const group = '22222222-2222-4222-8222-222222222222';
    const p1 = w.run(TENANT_A, 'completed', { split_group_id: group, split_part: 1, origin: 'vex' });
    const p2 = w.run(TENANT_A, 'applying', { split_group_id: group, split_part: 2, origin: 'vex' });
    const ref = { origin_ref: `vex_attachment:${att.id}` };
    const s1 = w.source(p1, ref);
    const s2 = w.source(p2, ref, { keyRun: p1, putObjects: false });

    await expect(w.disposal.disposeRun(p1.id, p1.store_id, NOW)).resolves.toBe('waiting');
    await w.cleanup.sweep(NOW);
    // La parte 2 sigue cargando: ni el post-proceso ni el barrido tocan el adjunto.
    expect(w.attachmentRow(att.id)).toBeDefined();
    expect(w.s3.keys(att.s3_key)).toEqual([att.s3_key]);
    expect(w.sourceRow(s1.id).chat_attachment_kept).toBeNull();

    w.runRow(p2.id).status = 'completed';
    await expect(w.disposal.disposeRun(p2.id, p2.store_id, NOW)).resolves.toBe('deleted');

    expect(w.attachmentRow(att.id)).toBeUndefined();
    expect(w.s3.keys(att.s3_key)).toEqual([]);
    expect(w.s3.keys(att.derived_text_key)).toEqual([]);
    expect(w.s3.keys(w.prefixOf(p1))).toEqual([]);
    // La parte 2 comparte el adjunto: su fuente dice «borrado», no «missing».
    expect(w.sourceRow(s1.id)).toMatchObject({ storage_status: 'deleted', chat_attachment_kept: 'deleted' });
    expect(w.sourceRow(s2.id)).toMatchObject({ storage_status: 'deleted', chat_attachment_kept: 'deleted' });
  });

  it('una fuente cuya clave no está bajo imports/ no se da por borrada: delete_failed con su clave y alerta al 5.º intento', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const foreignKey = 'organizations/org-2/stores/tienda-4/otros/clientes.xlsx';
    w.s3.put(foreignKey);
    const sa = w.source(a, { s3_key: foreignKey, delete_attempts: 4 }, { putObjects: false });

    await expect(w.disposal.disposeRun(a.id, a.store_id, NOW)).resolves.toBe('failed');

    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'delete_failed',
      delete_attempts: 5,
      s3_key: foreignKey,
      deleted_at: null,
    });
    expect(w.s3.keys(foreignKey)).toEqual([foreignKey]);
    expect(w.audit.log).not.toHaveBeenCalled();
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ what: 'original', attempts: 5, source_id: sa.id }) }),
    );
  });

  it('el original que falla en la misma pasada que el reintento de las claves del adjunto conserva su reloj nuevo', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed');
    // Original failed 1 h ago (attempt 1, due now); the keys too (due now).
    const sa = w.source(a, {
      origin_ref: `vex_attachment:${att.id}`,
      storage_status: 'delete_failed',
      delete_attempts: 1,
      chat_attachment_kept: 'deleted',
      chat_attachment_s3_keys: { keys: [att.s3_key], attempts: 1, failed_at: '2026-12-07T10:00:00.000Z' },
      updated_at: at('2026-12-07T10:59:00.000Z'),
    });
    w.mem.tables.ai_attachments.length = 0;
    w.s3.down = true;
    jest
      .spyOn(w.attachments, 'purgeImportedAttachmentObjects')
      .mockRejectedValue(new Error('S3 caído para los adjuntos'));

    await w.cleanup.sweep(NOW);

    // The original's new failure (attempt 2) keeps its clock: NOW, never set back.
    expect(w.sourceRow(sa.id)).toMatchObject({
      storage_status: 'delete_failed',
      delete_attempts: 2,
      chat_attachment_s3_keys: { keys: [att.s3_key], attempts: 2, failed_at: NOW.toISOString() },
    });
    expect(w.sourceRow(sa.id).updated_at).toEqual(NOW);
  });

  it('decidir el adjunto del chat no mueve el reloj (backoff) de un original en delete_failed', async () => {
    const w = buildWorld(NOW);
    const a = w.run(TENANT_A, 'completed');
    const failedAt = at('2026-12-07T11:10:00.000Z');
    const sa = w.source(a, {
      origin_ref: 'vex_attachment:999',
      storage_status: 'delete_failed',
      delete_attempts: 1,
      updated_at: failedAt,
    });

    await w.cleanup.sweep(NOW);

    expect(w.sourceRow(sa.id)).toMatchObject({
      chat_attachment_kept: 'missing',
      storage_status: 'delete_failed',
      delete_attempts: 1,
    });
    expect(w.sourceRow(sa.id).updated_at).toEqual(failedAt);
  });

  it('una decisión del adjunto que sigue fallando 24 h después del fin de la carga alerta ya (sobrevive a un reinicio)', async () => {
    const w = buildWorld(NOW);
    const att = w.attachment(TENANT_A);
    const a = w.run(TENANT_A, 'completed', { completed_at: at('2026-12-06T11:00:00.000Z') });
    w.source(
      a,
      { storage_status: 'deleted', deleted_at: NOW, s3_key: null, origin_ref: `vex_attachment:${att.id}` },
      { putObjects: false },
    );
    jest.spyOn(w.attachments, 'deleteImportedAttachment').mockRejectedValue(new Error('fallo persistente'));

    // A fresh process: the in-memory counter starts at 0.
    await w.cleanup.sweep(NOW);

    expect(w.alerts.capture).toHaveBeenCalledTimes(1);
    expect(w.alerts.capture).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ what: 'chat_decision', attempts: 1, run_id: a.id }) }),
    );
  });

  it('sin sus colaboradores opcionales el borrado lo avisa una vez al arrancar; con todos, nada', () => {
    const w = buildWorld(NOW);
    const bare = new ImportSourceDisposalService(w.mem.prisma(), w.s3 as any);
    const bareLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    (bare as any).logger = bareLogger;
    bare.onModuleInit();
    expect(bareLogger.warn).toHaveBeenCalledTimes(3);
    expect(bareLogger.warn).toHaveBeenCalledWith(expect.stringContaining('VexiAttachmentsService'));

    const cleanup = new ImportCleanupService(w.mem.prisma(), w.s3 as any);
    const cleanupLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    (cleanup as any).logger = cleanupLogger;
    cleanup.onModuleInit();
    expect(cleanupLogger.warn).toHaveBeenCalledWith(expect.stringContaining('NOT deleted (D5)'));

    w.disposal.onModuleInit();
    w.cleanup.onModuleInit();
    expect((w.disposal as any).logger.warn).not.toHaveBeenCalled();
    expect((w.cleanup as any).logger.warn).not.toHaveBeenCalled();
  });

  it('purgeS3Versions borra las versiones de una página en paralelo acotado, todas por VersionId', async () => {
    const versions = Array.from({ length: 25 }, (_, i) => ({
      key: `imports/2/4/x/pages/${i}.jpg`,
      version_id: `v${i}`,
      is_latest: true,
      is_delete_marker: false,
      last_modified: null,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const deleted: string[] = [];
    const s3 = {
      listObjectVersions: jest.fn(async () => ({ versions, next_key_marker: null, next_version_id_marker: null })),
      deleteFile: jest.fn(async (key: string, versionId?: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        deleted.push(`${key}@${versionId}`);
        inFlight--;
      }),
    };

    await expect(purgeS3Versions(s3 as any, 'imports/2/4/x/', { concurrency: 10 })).resolves.toEqual({
      deleted: 25,
      complete: true,
    });
    expect(deleted.sort()).toEqual(versions.map((v) => `${v.key}@${v.version_id}`).sort());
    expect(maxInFlight).toBe(10);
  });
});

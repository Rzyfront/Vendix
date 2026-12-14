import { Prisma } from '@prisma/client';

import { ImportCleanupService } from './import-cleanup.service';
import {
  IMPORT_CLEANUP_ITEM_MAX_CHUNKS,
  IMPORT_CLEANUP_SOURCE_BATCH,
  IMPORT_CLEANUP_STAGING_CHUNK,
  IMPORT_CLEANUP_STAGING_MAX_CHUNKS,
  LEGACY_TEMP_PREFIXES,
} from './import-cleanup.constants';
import { undoWindowCutoff } from '../contracts/import-decisions';

/**
 * Retención del importador universal (ODD importador-universal T0.6, S12).
 * Fechas fijas: «ahora» es 2026-12-07 12:00 UTC.
 */
const NOW = new Date('2026-12-07T12:00:00.000Z');
const H24_AGO = new Date('2026-12-06T12:00:00.000Z');
const D7_AGO = new Date('2026-11-30T12:00:00.000Z');
const H72_AGO = new Date('2026-12-04T12:00:00.000Z');

function build() {
  const db = {
    import_runs: { updateMany: jest.fn(), findMany: jest.fn() },
    import_staging_rows: { findMany: jest.fn(), deleteMany: jest.fn() },
    import_run_items: { findMany: jest.fn(), updateMany: jest.fn() },
    import_sources: { findMany: jest.fn(), updateMany: jest.fn() },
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

  describe('archivo original (D5, 72 h como máximo)', () => {
    it('borra de S3 solo bajo imports/ y marca deleted_at únicamente lo borrado', async () => {
      const { db, s3, service } = build();
      db.import_sources.findMany.mockResolvedValue([
        { id: 1, store_id: 4, s3_key: 'imports/2/4/run-a/aaa' },
        { id: 2, store_id: 4, s3_key: 'imports/2/4/run-a/aaa' },
        { id: 3, store_id: 5, s3_key: 'imports/2/5/run-b/bbb' },
      ]);
      s3.deleteObjects.mockResolvedValue({
        deleted: ['imports/2/4/run-a/aaa'],
        failed: [{ key: 'imports/2/5/run-b/bbb', message: 'AccessDenied: no' }],
      });
      db.import_sources.updateMany.mockResolvedValue({ count: 2 });

      await expect(service.purgeOriginalFiles(NOW)).resolves.toEqual({
        deleted: 2,
        failed: 1,
      });

      expect(db.import_sources.findMany.mock.calls[0][0].where).toEqual({
        id: { gt: 0 },
        deleted_at: null,
        created_at: { lte: H72_AGO },
        s3_key: { startsWith: 'imports/' },
        run: { status: { notIn: ['applying', 'reverting'] } },
      });
      // La misma key se borra una vez.
      expect(s3.deleteObjects).toHaveBeenCalledWith([
        'imports/2/4/run-a/aaa',
        'imports/2/5/run-b/bbb',
      ]);
      // Solo cambia deleted_at: sha256, nombre, tamaño y tipo se conservan.
      expect(db.import_sources.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [1, 2] }, deleted_at: null },
        data: { deleted_at: NOW },
      });
    });

    it('fallos permanentes no bloquean: la siguiente pasada sigue después del último id y luego vuelve al inicio', async () => {
      const { db, s3, service } = build();
      const batch = Array.from({ length: IMPORT_CLEANUP_SOURCE_BATCH }, (_, i) => ({
        id: i + 1,
        store_id: 4,
        s3_key: `imports/2/4/r/${i + 1}`,
      }));
      db.import_sources.findMany
        .mockResolvedValueOnce(batch)
        .mockResolvedValueOnce([{ id: 900, store_id: 4, s3_key: 'imports/2/4/r/900' }])
        .mockResolvedValueOnce([]);
      s3.deleteObjects.mockImplementation(async (keys: string[]) => ({
        deleted: [],
        failed: keys.map((key) => ({ key, message: 'AccessDenied: no' })),
      }));

      await service.purgeOriginalFiles(NOW);
      await service.purgeOriginalFiles(NOW);
      await service.purgeOriginalFiles(NOW);

      const ids = db.import_sources.findMany.mock.calls.map(([a]: any[]) => a.where.id);
      expect(ids).toEqual([
        { gt: 0 },
        { gt: IMPORT_CLEANUP_SOURCE_BATCH },
        { gt: 0 },
      ]);
      expect(db.import_sources.updateMany).not.toHaveBeenCalled();
    });

    it('una key insegura se omite y no impide borrar las demás', async () => {
      const { db, s3, service, logger } = build();
      db.import_sources.findMany.mockResolvedValue([
        { id: 1, store_id: 4, s3_key: 'imports/../secret' },
        { id: 2, store_id: 4, s3_key: 'imports/2/4/r/ok' },
      ]);
      s3.deleteObjects.mockResolvedValue({ deleted: ['imports/2/4/r/ok'], failed: [] });
      db.import_sources.updateMany.mockResolvedValue({ count: 1 });

      await expect(service.purgeOriginalFiles(NOW)).resolves.toEqual({
        deleted: 1,
        failed: 1,
      });
      expect(s3.deleteObjects).toHaveBeenCalledWith(['imports/2/4/r/ok']);
      expect(db.import_sources.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [2] }, deleted_at: null },
        data: { deleted_at: NOW },
      });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('source 1'));
    });

    it('no llama a S3 si no hay archivos vencidos', async () => {
      const { db, s3, service } = build();
      db.import_sources.findMany.mockResolvedValue([]);
      await expect(service.purgeOriginalFiles(NOW)).resolves.toEqual({
        deleted: 0,
        failed: 0,
      });
      expect(s3.deleteObjects).not.toHaveBeenCalled();
    });
  });

  describe('sweep', () => {
    it('un paso que falla no detiene los demás y queda en el resumen', async () => {
      const { db, s3, service, logger } = build();
      db.import_runs.updateMany.mockRejectedValue(new Error('db down'));
      db.import_runs.findMany.mockResolvedValue([]);
      db.import_sources.findMany.mockResolvedValue([
        { id: 7, store_id: 1, s3_key: 'imports/1/1/r/x' },
      ]);
      s3.deleteObjects.mockResolvedValue({ deleted: ['imports/1/1/r/x'], failed: [] });
      db.import_sources.updateMany.mockResolvedValue({ count: 1 });

      const summary = await service.sweep(NOW);

      expect(summary.errors).toEqual(['expire: db down']);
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

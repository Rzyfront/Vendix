/* eslint-disable @typescript-eslint/no-explicit-any */
// The real module pulls the email stack; the reader only needs `capture`.
jest.mock('../../../../common/platform-alerts/platform-alert.service', () => ({
  PlatformAlertService: class PlatformAlertService {},
}));

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, the CJS runtime exports the function
import { closeTwoStoreHarness, describeTwoStores, withTwoStores, type HarnessStore } from '../../../../../test/imports/two-store.harness';
import { ImportAnalysisRunWriter } from '../analysis/import-analysis-run.writer';
import { ImportRetentionService } from '../cleanup/import-retention.service';
import { ImportSourceArchiveReleaseService } from '../cleanup/import-source-archive-release.service';
import { ImportSourceDisposalService } from '../cleanup/import-source-disposal.service';
import { GenericDocumentExtractor, StateImportAiReadPause } from '../extract/document/generic-document.extractor';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { JOB, RequestContextService, makeEnv, widgetHandler } from '../runs/import-run.pg-fixtures-spec';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingRepository } from '../staging/import-staging.repository';
import { ImportStagingWriterService } from '../staging/import-staging-writer.service';
import { confirmService, sha, versionedS3 } from './import-archive.world-spec';
import { ImportSourceArchiveService } from './import-source-archive.service';

/**
 * u6-23 · aceptación, de la foto a los 8 días (D21, D10; §18.1, §18.2; S14,
 * S19, S25).
 *
 * Como dueño de una tienda que cargó la foto de una factura de 40 líneas,
 * quiero que 8 días después sus 40 filas sigan guardadas como se leyeron, con
 * el mismo número de fila que su resultado, para revisar qué decía la factura
 * sin pagar otra lectura.
 *
 * Pasos en pantalla: subir la foto → «Leer con IA» → corregir la fila 7 en
 * Revisar → «Importar» → 8 días después, Importaciones → #N.
 *
 * Real: the reader, its staging, «Importar», the runner, the results, the
 * deletion of the working copy and the purge. Doubles: the bucket, the AI and
 * the validation of the values (the SKU of each row is the one it was read with).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const DAY = 24 * 3_600_000;
const LINES = 40;

describeTwoStores('Filas leídas de una foto · Postgres (u6-23)', () => {
  jest.setTimeout(120_000);
  afterAll(() => closeTwoStoreHarness());

  it('una factura en foto de 40 líneas: 8 días después, sin staging, sus 40 filas siguen como se leyeron y consultarlas no gasta IA', async () => {
    await withTwoStores(async (h) => {
      const env = await makeEnv(h, [widgetHandler('products')]);
      const client: any = new Proxy(h.tx as any, {
        get: (target, prop) => (prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop]),
      });
      const prisma: any = new Proxy(client, { get: (target, prop) => (prop === 'withoutScope' ? () => client : target[prop]) });
      const { s3, bucket } = versionedS3();
      const quiet = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const access = new ImportRunAccessService(prisma);
      const release = new ImportSourceArchiveReleaseService(prisma, s3, undefined);
      const archive = new ImportSourceArchiveService(prisma, s3, env.redis as any, release, access, env.audit as any);
      (archive as any).logger = quiet;
      const as = <T>(store: HarnessStore, fn: () => Promise<T>) =>
        RequestContextService.runIsolated(
          {
            is_super_admin: false,
            is_owner: false,
            roles: [],
            store_id: store.store_id,
            organization_id: store.organization_id,
            user_id: store.user_id,
            permissions: ['store:imports:use', 'store:imports:read'],
            request_id: 'req-u623',
          },
          fn,
        );

      // The photo, uploaded and accepted for the AI.
      const photo: Buffer = await sharp({ create: { width: 300, height: 400, channels: 3, background: '#fff' } }).jpeg().toBuffer();
      const run = await h.createRun(h.a, { status: 'analyzing', revision: 0, completed_at: null, applied_at: null, undo_until: null });
      const mine = { run_id: run.id, store_id: h.a.store_id };
      await h.tx.import_tables.deleteMany({ where: mine });
      const key = `imports/${run.organization_id}/${run.store_id}/${run.public_id}/${sha(photo)}`;
      bucket.seed(key, photo, 'image/jpeg');
      await h.tx.import_sources.updateMany({
        where: mine,
        data: {
          s3_key: key, sha256: sha(photo), size_bytes: BigInt(photo.length), mime: 'image/jpeg', file_name: 'factura.jpg',
          format_class: 'image', storage_status: 'stored', pages_total: 1, pages_pending: [1], ai_batches: [],
        },
      });
      const source = await h.tx.import_sources.findFirstOrThrow({ where: mine });

      const lines = Array.from({ length: LINES }, (_, i) => [`FAC-${i + 1}`, String(1000 + i)]);
      const extract = jest.fn(async () => ({
        data: { document_kind: 'list', document_header: [], tables: [{ page: 1, headers: ['Código', 'Precio'], rows: lines }], warnings: [] },
        usage: { promptTokens: 90, completionTokens: 60, totalTokens: 150, calls: 1 },
      }));
      const staging = new ImportStagingWriterService(
        prisma,
        new ImportStagingRepository(prisma),
        access,
        { revalidateTable: async () => undefined, documentTables: async () => [], validateDocuments: async () => undefined } as never,
        new ImportStagingDecisionsService(prisma),
      );
      const reader = new GenericDocumentExtractor(
        prisma,
        s3,
        {} as never,
        { extractWithUsage: extract } as never,
        { assertVisionModelLinked: async () => undefined } as never,
        { check: async () => ({ allowed: true }) } as never,
        staging,
        new ImportAnalysisRunWriter(prisma),
        new StateImportAiReadPause(prisma),
        { capture: jest.fn() } as never,
        undefined,
        { sleep: async () => undefined } as never,
      );
      const analyzing = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      const read = await as(h.a, () =>
        reader.read({
          run: analyzing as never,
          consent: {
            mode: 'all', accepted_by: h.a.user_id, accepted_at: new Date().toISOString(), provider_note: null,
            estimate: { tokens: 4500, tokens_with_margin: 5400, plan_month_percent: 1, by_source: [{ source_id: source.id, pages: [{ n: 1, mode: 'image', tokens: 4500 }] }] },
            accepted_estimate: { tokens_with_margin: 500_000 },
          } as never,
          signal: new AbortController().signal,
          isCancelled: async () => false,
          report: async () => true,
        }),
      );
      expect(read).toEqual({ outcome: 'read' });
      const table = await h.tx.import_tables.findFirstOrThrow({ where: mine });
      expect(table.row_ledger).toEqual({ received: LINES, first_row: 1, last_row: LINES, discarded: [] });

      // Revisar: products, and the person corrects row 7 and leaves row 9 out.
      await h.tx.import_tables.updateMany({ where: mine, data: { target_key: 'products', movement: 'create', status: 'ready' } });
      await h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET action = 'create', status = 'valid', data = jsonb_build_object('sku', raw -> 'cells' ->> 0, 'price', raw -> 'cells' ->> 1) WHERE run_id = $1`,
        run.id,
      );
      await h.tx.$executeRawUnsafe(
        `UPDATE import_staging_rows SET edited = true, raw = raw || '{"edits":{"0":"CORREGIDO"}}'::jsonb, data = data || '{"sku":"CORREGIDO"}'::jsonb WHERE run_id = $1 AND row_number = 7`,
        run.id,
      );
      await h.tx.$executeRawUnsafe(`UPDATE import_staging_rows SET excluded = true, status = 'excluded' WHERE run_id = $1 AND row_number = 9`, run.id);
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: h.a.store_id }, data: { status: 'ready' } });

      const lifecycle = confirmService(prisma, archive, { launch: jest.fn(async () => undefined) });
      const { revision } = await h.tx.import_runs.findFirstOrThrow({ where: { id: run.id, store_id: h.a.store_id } });
      await as(h.a, () => lifecycle.confirm(run.public_id, { revision }));
      await h.tx.import_runs.updateMany({ where: { id: run.id, store_id: h.a.store_id }, data: { apply_job_id: JOB } });
      const job = {
        run_id: run.id, public_id: run.public_id, store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id,
        roles: [], permissions: [], request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
      };
      expect(await env.runner.execute(job as never, JOB)).toBe('completed');

      // 8 days later: neither the working copy nor the preview are left.
      const now = new Date();
      await h.tx.import_runs.updateMany({
        where: { id: run.id, store_id: h.a.store_id },
        data: {
          created_at: new Date(now.getTime() - 8 * DAY), confirmed_at: new Date(now.getTime() - 8 * DAY),
          completed_at: new Date(now.getTime() - 8 * DAY), undo_until: new Date(now.getTime() - DAY),
        },
      });
      const disposal = new ImportSourceDisposalService(prisma, s3, undefined, env.audit as never);
      (disposal as any).logger = quiet;
      await disposal.disposeRun(run.id, h.a.store_id);
      const retention = new ImportRetentionService(prisma, { get: (token: unknown) => (token === ImportRunControlService ? env.control : { purgeUnused: async () => 0 }) } as never);
      (retention as any).logger = quiet;
      await retention.sweep(now);
      expect(await h.tx.import_staging_rows.count({ where: mine })).toBe(0);
      expect(bucket.liveKeys().filter((k) => k.startsWith('imports/'))).toEqual([]);
      expect(JSON.stringify(await h.tx.import_tables.findFirstOrThrow({ where: mine }), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).not.toContain('Código');

      const calls = extract.mock.calls.length;
      const rows = await as(h.a, () => archive.rows(run.public_id, String(source.id)));
      expect(rows.map((r) => r.cells)).toEqual(lines);
      expect(rows.every((r) => r.page === 1 && r.headers.join() === 'Código,Precio')).toBe(true);
      const outcomes = await h.tx.import_row_outcomes.findMany({ where: mine, orderBy: { row_number: 'asc' } });
      expect(outcomes).toHaveLength(LINES);
      expect(rows.map((r) => [r.table_key, r.row_number])).toEqual(outcomes.map((o) => [o.table_key, o.row_number]));
      expect(outcomes.filter((o) => o.outcome !== 'created').map((o) => [o.row_number, o.outcome])).toEqual([[9, 'excluded']]);
      expect(calls).toBe(1);
      expect(extract).toHaveBeenCalledTimes(calls);

      await expect(as(h.b, () => archive.rows(run.public_id, String(source.id)))).rejects.toMatchObject({ errorCode: 'IMPORT_RUN_NOT_FOUND' });
    });
  });
});

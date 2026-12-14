/* eslint-disable @typescript-eslint/no-explicit-any */
import { Prisma } from '@prisma/client';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessRun,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../test/imports/two-store.harness';
import { RequestContextService } from '@common/context/request-context.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { importRunS3Prefix, importSourceS3Key } from '../contracts/imports-contract';
import { ImportSourceDisposalService } from './import-source-disposal.service';
import { MemoryVersionedS3 } from './testing/import-cleanup-memory.double';

/**
 * u2-06 · borrado del original (D5) and the Vex chat attachment, against
 * real Postgres (odd/tasks/importador-universal.md §11.3, §10.2; S14, S20).
 * The in-memory spec (`import-cleanup.service.spec.ts`) covers the logic;
 * this one proves what only the database can: the relation filters on the
 * composite FK `run`, the JSON filter of `chat_attachment_s3_keys`, the
 * `FOR UPDATE … ::uuid` lock of a «Dividir» group with its tenant predicate,
 * the conditional `deleteMany` of `ai_attachments` and `updated_at` kept on a
 * retry of the keys.
 *
 * Como dueño de una tienda que importó un archivo desde el chat de Vex,
 * quiero que al terminar la carga se borren la copia y el adjunto sin
 * vínculo, y nada de otra tienda, para no dejar datos personales guardados.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

const SHA = 'b'.repeat(64);
const HOUR = 60 * 60 * 1000;

interface Env {
  s3: MemoryVersionedS3;
  disposal: ImportSourceDisposalService;
  audit: { log: jest.Mock };
}

/** The services on the harness transaction (unscoped, like `withoutScope()`). */
function makeEnv(h: TwoStoreHarness): Env {
  const client = new Proxy(h.tx as any, {
    get: (target, prop) =>
      prop === '$transaction' ? (fn: (tx: any) => unknown) => fn(h.tx) : target[prop],
  });
  const prisma = { withoutScope: () => client } as any;
  const s3 = new MemoryVersionedS3();
  const attachments = new VexiAttachmentsService(prisma, s3 as any);
  (attachments as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const audit = { log: jest.fn(async () => undefined) };
  const disposal = new ImportSourceDisposalService(
    prisma,
    s3 as any,
    attachments,
    audit as any,
    { capture: jest.fn() } as any,
  );
  (disposal as any).logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return { s3, disposal, audit };
}

/** A run of `store` whose source holds its original (and `pages/`) in S3. */
async function storedRun(
  h: TwoStoreHarness,
  env: Env,
  store: HarnessStore,
  values: Record<string, any> = {},
  source: Record<string, any> = {},
  keyRun?: HarnessRun,
): Promise<{ run: HarnessRun; sourceId: number; key: string }> {
  const run = await h.createRun(store, values);
  const owner = keyRun ?? run;
  const key = importSourceS3Key(owner.organization_id, owner.store_id, owner.public_id, SHA);
  const [{ id }] = await h.tx.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT id FROM import_sources WHERE run_id = ${run.id} AND store_id = ${run.store_id}`,
  );
  await h.tx.import_sources.updateMany({
    where: { id, store_id: run.store_id },
    data: { s3_key: key, sha256: SHA, storage_status: 'stored', ...source },
  });
  if (!keyRun) {
    env.s3.put(key, 2);
    env.s3.put(`${importRunS3Prefix(run.organization_id, run.store_id, run.public_id)}pages/${id}-1.jpg`);
  }
  return { run, sourceId: id, key };
}

async function attachment(
  h: TwoStoreHarness,
  env: Env,
  store: HarnessStore,
  values: Record<string, any> = {},
): Promise<{ id: number; s3_key: string; derived_text_key: string }> {
  const base = `organizations/org-${store.organization_id}/stores/tienda-${store.store_id}/ai-attachments`;
  const id = (await h.insert('ai_attachments', {
    store_id: store.store_id,
    organization_id: store.organization_id,
    user_id: store.user_id,
    s3_key: `${base}/pending.pdf`,
    mime_type: 'application/pdf',
    size_bytes: 10,
    original_name: 'factura.pdf',
    ...values,
  })) as number;
  const s3_key = `${base}/${id}.pdf`;
  const derived_text_key = `${base}/derived/${id}.json`;
  await h.tx.ai_attachments.updateMany({
    where: { id, store_id: store.store_id },
    data: { s3_key, derived_text_key },
  });
  env.s3.put(s3_key, 2);
  env.s3.put(derived_text_key);
  return { id, s3_key, derived_text_key };
}

const sourceRow = (h: TwoStoreHarness, id: number, storeId: number) =>
  h.tx.import_sources.findFirst({ where: { id, store_id: storeId } }) as Promise<any>;

describeTwoStores('ImportSourceDisposalService · Postgres (u2-06)', () => {
  afterAll(() => closeTwoStoreHarness());
  afterEach(() => {
    (RequestContextService as unknown as { currentContext?: unknown }).currentContext = undefined;
  });

  it('el barrido toma la carga terminada de A por el filtro de relación: borra su prefijo y su adjunto sin vínculo; B (en applying) queda intacta', async () => {
    await withTwoStores(async (h) => {
      const env = makeEnv(h);
      const attA = await attachment(h, env, h.a);
      const attB = await attachment(h, env, h.b);
      const a = await storedRun(h, env, h.a, {}, { origin_ref: `vex_attachment:${attA.id}` });
      const b = await storedRun(
        h,
        env,
        h.b,
        { status: 'applying', completed_at: null, undo_until: null },
        { origin_ref: `vex_attachment:${attB.id}` },
      );

      const summary = await env.disposal.sweep(new Date());

      expect(summary).toMatchObject({ sources_deleted: 1, sources_failed: 0 });
      expect(env.s3.keys(importRunS3Prefix(h.a.organization_id, h.a.store_id, a.run.public_id))).toEqual([]);
      expect(await sourceRow(h, a.sourceId, h.a.store_id)).toMatchObject({
        storage_status: 'deleted',
        delete_reason: 'load_finished',
        s3_key: null,
        chat_attachment_kept: 'deleted',
        chat_attachment_s3_keys: null,
      });
      expect(await h.tx.ai_attachments.count({ where: { id: attA.id } })).toBe(0);
      expect(env.s3.keys(attA.s3_key)).toEqual([]);
      expect(env.s3.keys(attA.derived_text_key)).toEqual([]);

      expect(await sourceRow(h, b.sourceId, h.b.store_id)).toMatchObject({
        storage_status: 'stored',
        chat_attachment_kept: null,
      });
      expect(env.s3.keys(importRunS3Prefix(h.b.organization_id, h.b.store_id, b.run.public_id))).toHaveLength(2);
      expect(await h.tx.ai_attachments.count({ where: { id: attB.id } })).toBe(1);
      expect(env.s3.keys(attB.s3_key)).toEqual([attB.s3_key]);
    });
  });

  it('adjunto ligado a un gasto: el deleteMany condicional no lo borra; la copia de imports/ sí y la fuente queda linked', async () => {
    await withTwoStores(async (h) => {
      const env = makeEnv(h);
      const att = await attachment(h, env, h.a, { linked_entity_type: 'expense', linked_entity_id: 9 });
      const a = await storedRun(h, env, h.a, {}, { origin_ref: `vex_attachment:${att.id}` });

      await expect(env.disposal.disposeRun(a.run.id, h.a.store_id)).resolves.toBe('deleted');

      expect(await h.tx.ai_attachments.count({ where: { id: att.id } })).toBe(1);
      expect(env.s3.keys(att.s3_key)).toEqual([att.s3_key]);
      expect(await sourceRow(h, a.sourceId, h.a.store_id)).toMatchObject({
        storage_status: 'deleted',
        chat_attachment_kept: 'linked',
      });
      expect(env.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'import.source_deleted',
          metadata: expect.objectContaining({ scope: 'imports_copy', chat_attachment_kept: 'linked' }),
        }),
      );
    });
  });

  it('«Dividir»: el bloqueo FOR UPDATE del grupo corre en Postgres; sale la parte 1 → espera; sale la parte 2 → las dos fuentes quedan deleted y otra tienda con el mismo grupo no se toca', async () => {
    await withTwoStores(async (h) => {
      const env = makeEnv(h);
      const group = 'c0ffee00-0000-4000-8000-000000000001';
      const p1 = await storedRun(h, env, h.a, { split_group_id: group, split_part: 1 });
      const p2 = await storedRun(
        h,
        env,
        h.a,
        { split_group_id: group, split_part: 2, status: 'ready', completed_at: null, undo_until: null, applied_at: null },
        {},
        p1.run,
      );
      const other = await storedRun(h, env, h.b, {
        split_group_id: group,
        split_part: 2,
        status: 'ready',
        completed_at: null,
        undo_until: null,
        applied_at: null,
      });
      const prefix = importRunS3Prefix(h.a.organization_id, h.a.store_id, p1.run.public_id);

      await expect(env.disposal.disposeRun(p1.run.id, h.a.store_id)).resolves.toBe('waiting');
      expect(env.s3.keys(prefix)).toHaveLength(2);
      expect((await sourceRow(h, p1.sourceId, h.a.store_id)).storage_status).toBe('stored');

      await h.tx.import_runs.updateMany({
        where: { id: p2.run.id, store_id: h.a.store_id },
        data: { status: 'cancelled' },
      });
      await expect(env.disposal.disposeRun(p2.run.id, h.a.store_id)).resolves.toBe('deleted');

      expect(env.s3.keys(prefix)).toEqual([]);
      expect(await sourceRow(h, p1.sourceId, h.a.store_id)).toMatchObject({
        storage_status: 'deleted',
        delete_reason: 'load_finished',
      });
      expect(await sourceRow(h, p2.sourceId, h.a.store_id)).toMatchObject({
        storage_status: 'deleted',
        delete_reason: 'cancelled',
      });
      // B shares the group id but not the tenant: untouched.
      expect((await sourceRow(h, other.sourceId, h.b.store_id)).storage_status).toBe('stored');
    });
  });

  it('claves pendientes del adjunto: el filtro JSON las encuentra, un fallo suma a su propio contador y no mueve delete_attempts ni updated_at del original', async () => {
    await withTwoStores(async (h) => {
      const env = makeEnv(h);
      const att = await attachment(h, env, h.a);
      const a = await storedRun(h, env, h.a, {}, {
        storage_status: 'deleted',
        deleted_at: new Date(),
        s3_key: null,
        origin_ref: `vex_attachment:${att.id}`,
        chat_attachment_kept: 'deleted',
        chat_attachment_s3_keys: { keys: [att.s3_key, att.derived_text_key], attempts: 1, failed_at: null },
      });
      await h.tx.ai_attachments.deleteMany({ where: { id: att.id, store_id: h.a.store_id } });
      const before = await sourceRow(h, a.sourceId, h.a.store_id);

      env.s3.down = true;
      const first = new Date(Date.now() + 2 * HOUR);
      await env.disposal.sweep(first);
      const failed = await sourceRow(h, a.sourceId, h.a.store_id);
      expect(failed.chat_attachment_s3_keys).toEqual({
        keys: [att.s3_key, att.derived_text_key],
        attempts: 2,
        failed_at: first.toISOString(),
      });
      expect(failed.delete_attempts).toBe(before.delete_attempts);
      expect(failed.updated_at).toEqual(before.updated_at);
      expect(env.s3.keys(att.s3_key)).toEqual([att.s3_key]);

      env.s3.down = false;
      await env.disposal.sweep(new Date(first.getTime() + 3 * HOUR));
      expect((await sourceRow(h, a.sourceId, h.a.store_id)).chat_attachment_s3_keys).toBeNull();
      expect(env.s3.keys(att.s3_key)).toEqual([]);
      expect(env.s3.keys(att.derived_text_key)).toEqual([]);
    });
  });
});

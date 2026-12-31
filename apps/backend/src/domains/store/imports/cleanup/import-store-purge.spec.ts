/* eslint-disable @typescript-eslint/no-explicit-any */
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';

import { RequestContextService } from '@common/context/request-context.service';
import { StoresService as SuperadminStoresService } from '../../../superadmin/stores/stores.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { StoresService } from '../../stores/stores.service';
import { ImportArchiveRepository } from '../archive/import-archive.repository';
import { ImportArchiveWriterService } from '../archive/import-archive-writer.service';
import { sha, uuid, versionedS3 } from '../archive/import-archive.world-spec';
import { importRunS3Prefix } from '../contracts/imports-contract';
import { importRunArchivePrefix, importSourceArchiveKey } from './import-archive-key';
import { ImportCleanupService } from './import-cleanup.service';
import { ImportSourceArchiveReleaseService } from './import-source-archive-release.service';
import { ImportSourceDisposalService } from './import-source-disposal.service';
import { purgeStoreImportFiles, storeImportsCleanup } from './import-store-purge';

/**
 * u6-01 · borrado físico de una tienda con importaciones (D21, §18.2), contra
 * Postgres real y con commits reales: el arnés de dos tiendas corre dentro de
 * una transacción que siempre se revierte y no puede probar qué queda.
 *
 * Como administrador de la plataforma, quiero eliminar una tienda que ya
 * importó archivos, para que no queden ni sus filas ni sus archivos; y si no
 * se puede eliminar por otra causa, no perder nada.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=…/vendix_e2e npx jest … <this spec>
 */

describe('Archivos de una tienda eliminada (sin base de datos)', () => {
  const page = (n: number, more: boolean) => ({
    versions: [{ key: `imports-archive/1/2/r/${n}`, version_id: `v${n}` }],
    next_key_marker: more ? 'k' : null,
    next_version_id_marker: null,
  });

  it('sigue hasta vaciar el prefijo aunque una pasada no alcance (más de 20 páginas)', async () => {
    let pages = 0;
    const s3 = {
      listObjectVersions: jest.fn(async (prefix: string) =>
        prefix.startsWith('imports-archive/')
          ? page(++pages, pages < 45)
          : { versions: [], next_key_marker: null, next_version_id_marker: null },
      ),
      deleteFile: jest.fn(async () => undefined),
    };
    const alerts = { capture: jest.fn() };

    await purgeStoreImportFiles(s3 as any, { id: 2, organization_id: 1 }, alerts as any);

    expect(s3.deleteFile).toHaveBeenCalledTimes(45);
    expect(alerts.capture).not.toHaveBeenCalled();
  });

  it('un listado que nunca termina no se queda en bucle: alerta con el prefijo', async () => {
    const s3 = { listObjectVersions: jest.fn(async () => page(1, true)), deleteFile: jest.fn(async () => undefined) };
    const alerts = { capture: jest.fn() };

    await purgeStoreImportFiles(s3 as any, { id: 2, organization_id: 1 }, alerts as any);

    expect(alerts.capture.mock.calls.map(([a]) => a.details.prefix)).toEqual(['imports-archive/1/2/', 'imports/1/2/']);
  });
});

describeDestructiveE2E('Borrar una tienda con importaciones · Postgres (u6-01)', () => {
  let pool: Pool;
  let db: PrismaClient;
  const orgs: number[] = [];
  let seq = 0;

  const TABLES = [
    'import_archive_attachments',
    'import_archive_entries',
    'import_archives',
    'import_run_effects',
    'import_run_items',
    'import_reverts',
    'import_row_outcomes',
    'import_staging_rows',
    'import_decisions',
    'import_tables',
    'import_sources',
    'import_runs',
    'import_migrations',
    'import_mapping_cache',
  ] as const;

  beforeAll(() => {
    assertDisposableDatabase();
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    db = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  /** Only what this spec created: its own organizations. */
  afterAll(async () => {
    const stores = await db.stores.findMany({ where: { organization_id: { in: orgs } }, select: { id: true } });
    for (const { id } of stores) {
      await db.$transaction([
        ...storeImportsCleanup(db, id),
        db.store_settings.deleteMany({ where: { store_id: id } }),
        db.stores.delete({ where: { id } }),
      ]);
    }
    await db.users.deleteMany({ where: { organization_id: { in: orgs } } });
    await db.organizations.deleteMany({ where: { id: { in: orgs } } });
    await db.$disconnect();
    await pool.end();
  });

  async function newStore(organizationId?: number) {
    const tag = `u601-${process.pid}-${Date.now().toString(36)}-${++seq}`;
    const organization_id =
      organizationId ??
      (await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@harness.test` } })).id;
    if (!organizationId) orgs.push(organization_id);
    const store = await db.stores.create({ data: { organization_id, name: tag, slug: tag } });
    const user = await db.users.create({
      data: {
        organization_id,
        username: tag,
        email: `user-${tag}@harness.test`,
        first_name: 'Harness',
        last_name: 'U601',
        password: 'not-a-real-hash',
      },
    });
    return { store_id: store.id, organization_id, user_id: user.id };
  }
  type TestStore = Awaited<ReturnType<typeof newStore>>;

  /** A finished run with one row in every table of a run, and its files in S3. */
  async function newRun(s: TestStore, bucket: any, parent?: { id: number; archive_key: string }) {
    const own = { store_id: s.store_id, organization_id: s.organization_id };
    // The migration it belongs to, with a total written by hand (u6-13).
    const migration = await db.import_migrations.create({ data: { ...own, source_totals: { receivables: { amount: '1' } } } });
    const run = await db.import_runs.create({
      data: {
        ...own,
        migration_id: migration.id,
        public_id: uuid(),
        user_id: s.user_id,
        number: ++seq,
        status: 'completed',
        completed_at: new Date(),
        parent_run_id: parent?.id ?? null,
      },
    });
    const of = { ...own, run_id: run.id };
    const body = Buffer.from(`referencia,nombre\nA-${run.id},Café\n`);
    const source = await db.import_sources.create({
      data: { ...of, sha256: sha(body), file_name: 'inventario.csv', size_bytes: body.length, storage_status: 'stored' },
    });
    const archive_key = parent?.archive_key ?? importSourceArchiveKey(run, source.id);
    await db.import_sources.updateMany({
      where: { id: source.id, store_id: s.store_id },
      data: { archive_key, archived_at: new Date() },
    });
    if (!parent) {
      bucket.seed(archive_key, body);
      bucket.seed(archive_key, body); // a second version of the same object
    }
    bucket.seed(`${importRunS3Prefix(s.organization_id, s.store_id, run.public_id)}${sha(body)}`, body);
    const table = await db.import_tables.create({ data: { ...of, source_id: source.id, table_key: 's1' } });
    await db.import_decisions.create({ data: { ...of, table_id: table.id, kind: 'target', impact: 'high' } });
    await db.import_staging_rows.create({
      data: { ...of, table_id: table.id, row_ref: '2', row_number: 2, action: 'create', status: 'applied' },
    });
    await db.import_row_outcomes.create({ data: { ...of, source_id: source.id, table_key: 's1', row_number: 2, outcome: 'created' } });
    const revert = await db.import_reverts.create({ data: { ...of, user_id: s.user_id, scope: 'all' } });
    const item = await db.import_run_items.create({
      data: { ...of, table_id: table.id, entity: 'product', action: 'created', revert_id: revert.id },
    });
    await db.import_run_effects.create({ data: { ...of, item_id: item.id, kind: 'stock', ref_table: 'stock_levels' } });
    // Its historical archive (u6-02).
    const archive = await db.import_archives.create({
      data: { ...of, source_id: source.id, table_key: 's1', kind: 'products', name: 'Hoja1', status: 'complete', row_count: 1 },
    });
    await db.import_archive_entries.create({ data: { ...own, archive_id: archive.id, row_number: 2, chunk: 0, state: 'loaded' } });
    // A PDF of one of its sales (u6-14), also with an old version.
    const s3_key = `${importRunArchivePrefix(run)}attachments/${archive.id}/${uuid()}`;
    bucket.seed(s3_key, body);
    bucket.seed(s3_key, body);
    await db.import_archive_attachments.create({
      data: { ...own, archive_id: archive.id, file_name: 'FV-1.pdf', document_number: 'FV-1', mime: 'application/pdf', size_bytes: body.length, sha256: sha(body), s3_key, stored_at: new Date() },
    });
    return { id: run.id, archive_key };
  }

  /** Original → retry → retry of the retry, and a learned mapping. */
  async function importedStore(bucket: any, organizationId?: number) {
    const s = await newStore(organizationId);
    const parent = await newRun(s, bucket);
    const child = await newRun(s, bucket, parent);
    await newRun(s, bucket, child);
    await db.import_mapping_cache.create({
      data: { store_id: s.store_id, organization_id: s.organization_id, signature_hash: 'c'.repeat(64), decision: {} },
    });
    return s;
  }

  const rowsOf = async (s: TestStore) =>
    Object.fromEntries(
      await Promise.all(
        TABLES.map(async (t) => [t, await (db[t] as any).count({ where: { store_id: s.store_id } })] as const),
      ),
    );
  const NONE = Object.fromEntries(TABLES.map((t) => [t, 0]));
  const FULL = { ...Object.fromEntries(TABLES.map((t) => [t, 3])), import_mapping_cache: 1 };

  const filesOf = async (s3: any, s: TestStore) => {
    const lists = await Promise.all(
      ['imports-archive', 'imports'].map((p) => s3.listObjectVersions(`${p}/${s.organization_id}/${s.store_id}/`)),
    );
    return lists.reduce((n, l) => n + l.versions.length, 0);
  };

  function services() {
    const { s3, bucket, hooks } = versionedS3();
    const alerts = { capture: jest.fn() };
    const prisma = new Proxy(db as any, {
      get: (target, prop) => (prop === 'withoutScope' ? () => db : target[prop]),
    });
    const store = new StoresService(prisma, s3, {} as any, {} as any, undefined, alerts as any);
    const superadmin = new SuperadminStoresService(prisma, {} as any, {} as any, s3, undefined, alerts as any);
    const remove = {
      tienda: (s: TestStore) =>
        RequestContextService.runIsolated(
          { ...s, is_super_admin: false, is_owner: true, roles: [], permissions: [] } as any,
          () => store.remove(s.store_id),
        ),
      superadmin: (s: TestStore) => superadmin.remove(s.store_id),
    };
    return { s3, bucket, hooks, alerts, prisma, remove };
  }

  it.each(['tienda', 'superadmin'] as const)(
    'desde %s: 0 filas import_*, ningún archivo ni versión, y las otras tiendas intactas',
    async (from) => {
      const env = services();
      const a = await importedStore(env.bucket);
      const sister = await importedStore(env.bucket, a.organization_id);
      const b = await importedStore(env.bucket);
      expect(await rowsOf(a)).toEqual(FULL);
      const before = await filesOf(env.s3, a);
      expect(before).toBeGreaterThanOrEqual(5);

      await expect(env.remove[from](a)).resolves.toMatchObject({ id: a.store_id });

      expect(await db.stores.count({ where: { id: a.store_id } })).toBe(0);
      expect(await rowsOf(a)).toEqual(NONE);
      expect(await filesOf(env.s3, a)).toBe(0);
      for (const other of [sister, b]) {
        expect(await rowsOf(other)).toEqual(FULL);
        expect(await filesOf(env.s3, other)).toBe(before);
      }
      expect(env.alerts.capture).not.toHaveBeenCalled();
    },
  );

  it.each(['tienda', 'superadmin'] as const)(
    'desde %s: si otra llave impide borrarla, siguen la tienda, sus filas y sus archivos',
    async (from) => {
      const env = services();
      const a = await importedStore(env.bucket);
      await db.store_settings.create({ data: { store_id: a.store_id, settings: {} } });
      const before = await filesOf(env.s3, a);

      await expect(env.remove[from](a)).rejects.toMatchObject({ code: 'P2003' });

      expect(await db.stores.count({ where: { id: a.store_id } })).toBe(1);
      expect(await rowsOf(a)).toEqual(FULL);
      expect(await db.import_runs.count({ where: { store_id: a.store_id, parent_run_id: { not: null } } })).toBe(2);
      expect(await filesOf(env.s3, a)).toBe(before);
    },
  );

  it.each(['tienda', 'superadmin'] as const)(
    'desde %s: una tienda que nunca importó no consulta S3 ni levanta la alerta',
    async (from) => {
      const env = services();
      const a = await newStore();
      env.hooks.before = () => {
        throw new Error('AccessDenied');
      };

      await expect(env.remove[from](a)).resolves.toMatchObject({ id: a.store_id });

      expect(await db.stores.count({ where: { id: a.store_id } })).toBe(0);
      expect(env.alerts.capture).not.toHaveBeenCalled();
    },
  );

  it('S3 caído después del borrado: la tienda se elimina igual y la alerta dice qué prefijos quedaron', async () => {
    const env = services();
    const a = await importedStore(env.bucket);
    env.hooks.before = (name) => {
      if (name === 'ListObjectVersionsCommand') throw new Error('S3 down');
    };

    await expect(env.remove.tienda(a)).resolves.toMatchObject({ id: a.store_id });

    expect(await rowsOf(a)).toEqual(NONE);
    expect(env.alerts.capture.mock.calls.map(([x]) => [x.errorType, x.severity, x.details.prefix])).toEqual([
      ['IMPORT_STORE_FILES_DELETE_FAILED', 'critical', `imports-archive/${a.organization_id}/${a.store_id}/`],
      ['IMPORT_STORE_FILES_DELETE_FAILED', 'critical', `imports/${a.organization_id}/${a.store_id}/`],
    ]);
  });

  /** A finished import whose archive is due, and its writer. */
  async function archiving(env: ReturnType<typeof services>, file: { body?: string; received?: number } = {}) {
    const s = await newStore();
    const { id, archive_key } = await newRun(s, env.bucket);
    if (file.body) env.bucket.seed(archive_key, Buffer.from(file.body));
    const received = file.received ?? 1;
    const mine = { run_id: id, store_id: s.store_id };
    await db.import_archive_attachments.deleteMany({ where: { store_id: s.store_id } });
    await db.import_archive_entries.deleteMany({ where: { store_id: s.store_id } });
    await db.import_archives.deleteMany({ where: mine });
    await db.import_runs.updateMany({ where: { id, store_id: s.store_id }, data: { archive_status: 'pending' } });
    await db.import_tables.updateMany({ where: mine, data: { row_ledger: { received, first_row: received ? 2 : null, last_row: received ? 1 + received : null, discarded: [] } } });
    const repo = new ImportArchiveRepository(env.prisma);
    const writer = new ImportArchiveWriterService(repo, env.s3, env.alerts as any);
    return { s, repo, write: () => writer.execute({ id, store_id: s.store_id }) };
  }
  const isChunk = (input: any) => String(input.Key).endsWith('.ndjson.gz');

  it.each([
    ['con sus filas', {}],
    ['de una hoja con una sola fila', { body: 'referencia,nombre\n', received: 0 }],
  ])('si se elimina mientras se archiva, el trozo %s que llega después no queda suelto en S3 (u6-36)', async (_name, file) => {
    const env = services();
    const { s, write } = await archiving(env, file);
    let removed = false;
    env.hooks.before = async (name, input) => {
      if (name !== 'PutObjectCommand' || !isChunk(input) || removed) return;
      removed = true;
      // Deleted, and its files with it, before the chunk gets to S3.
      await env.remove.tienda(s);
      expect(await filesOf(env.s3, s)).toBe(0);
    };
    expect(await write()).toBe('skipped');
    expect(removed).toBe(true);
    expect(await filesOf(env.s3, s)).toBe(0);
    expect(env.alerts.capture).not.toHaveBeenCalled();
  });

  it('y si S3 no lo deja borrar, la alerta dice cuál quedó (u6-36)', async () => {
    const env = services();
    const { s, write } = await archiving(env);
    let removed = false;
    env.hooks.before = async (name, input) => {
      if (removed && name === 'ListObjectVersionsCommand') throw new Error('S3 down');
      if (name !== 'PutObjectCommand' || !isChunk(input)) return;
      await env.remove.tienda(s);
      removed = true;
    };
    expect(await write()).toBe('skipped');
    expect(env.alerts.capture.mock.calls.map(([x]) => [x.errorType, x.details.prefix.endsWith('/s1/0.ndjson.gz')])).toEqual([['IMPORT_STORE_FILES_DELETE_FAILED', true]]);
  });

  it.each([
    ['al anotar que su original no se puede leer', 'syncStates', { received: 2 }, null],
    ['al abrir una tabla', 'siblingTables', {}, []],
  ] as const)('si se elimina justo %s, no se alerta de una tienda que ya no existe (u6-36)', async (_name, before, file, answer) => {
    const env = services();
    const { s, repo, write } = await archiving(env, file);
    const step = jest.spyOn(repo as any, before).mockImplementationOnce(async () => {
      await env.remove.tienda(s);
      return answer as any;
    });
    expect(await write()).toBe('skipped');
    expect(step).toHaveBeenCalledTimes(1);
    expect(await filesOf(env.s3, s)).toBe(0);
    expect(env.alerts.capture).not.toHaveBeenCalled();
  });

  it('desactivar la tienda no borra nada: el barrido conserva los originales', async () => {
    const env = services();
    const a = await importedStore(env.bucket);
    const archived = async () =>
      (await env.s3.listObjectVersions(`imports-archive/${a.organization_id}/${a.store_id}/`)).versions.length;
    await db.stores.update({ where: { id: a.store_id }, data: { is_active: false } });

    const release = new ImportSourceArchiveReleaseService(env.prisma, env.s3, env.alerts as any);
    const disposal = new ImportSourceDisposalService(env.prisma, env.s3, undefined, { log: jest.fn() } as any);
    await new ImportCleanupService(env.prisma, env.s3, disposal, release).sweep();

    expect(await rowsOf(a)).toEqual(FULL);
    // The originals, and both versions of the attachment of each of its 3 imports (u6-14).
    expect(await archived()).toBe(2 + 3 * 2);
    expect(
      await db.import_sources.count({ where: { store_id: a.store_id, archive_key: { not: null }, archive_deleted_at: null } }),
    ).toBe(3);
  });

  it('toda tabla import_* de la base está en la lista del borrado', async () => {
    const found = await db.$queryRaw<{ table_name: string }[]>`
      SELECT table_name::text AS table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' AND table_name LIKE 'import\_%'`;
    const touched = new Set<string>();
    const recorder = new Proxy({} as any, {
      get: (_t, table: string) => ({ deleteMany: () => touched.add(table), updateMany: () => undefined }),
    });
    storeImportsCleanup(recorder, 1);

    expect([...touched].sort()).toEqual(found.map((t) => t.table_name).sort());
    expect([...touched].sort()).toEqual([...TABLES].sort());
  });
});

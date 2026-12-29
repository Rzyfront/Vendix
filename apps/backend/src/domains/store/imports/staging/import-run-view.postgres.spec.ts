/* eslint-disable @typescript-eslint/no-explicit-any */
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import type { FieldSpec } from '../contracts/imports-contract';
import { ImportRunAccessService } from './import-run-access.service';
import { ImportRunViewService } from './import-run-view.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import { ImportStagingRepository } from './import-staging.repository';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { fakeHandler, fakeRegistry } from './testing/staging-memory.double';

/**
 * u5-38 · «Revisar» con tablas grandes, contra Postgres real.
 * Como dueño que sube una lista de 50.000 productos, quiero ver solo los
 * repetidos, saber qué columna viene vacía y cuántas categorías y marcas ya
 * tengo, sin que la pantalla falle ni mezcle datos de otra tienda.
 *
 * Rows are committed, with unique tags, and stay in the disposable database:
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_db_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/staging/import-run-view.postgres.spec.ts
 */

const TAG = `${process.pid}${Date.now().toString(36)}`;
const field = (key: string, label: string, synonyms: string[], required = false): FieldSpec => ({ key, label, type: 'string', required, synonyms });
const products = fakeHandler({
  key: 'products',
  fields: [field('sku', 'SKU', ['sku'], true), field('name', 'Nombre', ['nombre'], true), field('category_names', 'Categorías', ['categorias']), field('brand_name', 'Marca', ['marca'])],
  matchKeys: [['sku']],
  movements: ['create'],
});
const HEADERS = ['SKU', 'Nombre', 'Categorías', 'Marca'];
const FIELDS = ['sku', 'name', 'category_names', 'brand_name'];
/** The columns of the file; only the ones of `mapped` have their field. */
const columnMap = (mapped: readonly string[]) =>
  HEADERS.map((header, column_index) => ({ column_index, header, field: mapped.includes(FIELDS[column_index]) ? FIELDS[column_index] : null, decided_by: 'rule' }));

interface SpecStore {
  store_id: number;
  organization_id: number;
  user_id: number;
}

describeDestructiveE2E('u5-38 · la revisión de una tabla grande (Postgres)', () => {
  jest.setTimeout(120_000);

  const prisma = new StorePrismaService();
  const db = () => prisma.withoutScope() as any;
  const repo = new ImportStagingRepository(prisma);
  const registry = fakeRegistry([products]);
  const access = new ImportRunAccessService(prisma as any);
  const decisions = new ImportStagingDecisionsService(prisma as any);
  const validation = new ImportStagingValidationService(prisma as any, repo, registry, decisions);
  const view = new ImportRunViewService(prisma, repo, registry, decisions, access, {} as any, undefined, undefined, undefined, undefined, undefined, validation);
  let a: SpecStore;
  let b: SpecStore;

  const as = <T>(who: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...who, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: [] } as any, fn);

  /** A run with a products table; `cells` is SQL over `g`, the number of the row. */
  async function table(who: SpecStore, rows: number, cells: string, match_key: string, mapped: readonly string[] = FIELDS): Promise<{ run: any; id: bigint }> {
    const tenant = { store_id: who.store_id, organization_id: who.organization_id };
    const number = (await db().import_runs.count({ where: { store_id: who.store_id } })) + 1;
    const run = await db().import_runs.create({ data: { ...tenant, user_id: who.user_id, number, status: 'ready' } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const { id } = await db().import_tables.create({
      data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', target_key: 'products', movement: 'create', status: 'ready', column_map: columnMap(mapped) },
    });
    await db().$executeRawUnsafe(
      `INSERT INTO import_staging_rows (run_id, store_id, organization_id, table_id, row_ref, row_number, action, status, errors, match_key, raw, data, updated_at)
       SELECT ${run.id}, ${who.store_id}, ${who.organization_id}, ${id}, '${source.id}:s1:' || g, g, 'create', 'valid', '[]', ${match_key}, jsonb_build_object('cells', c.cells),
         jsonb_build_object('sku', c.cells ->> 0, 'name', c.cells ->> 1, 'category_names', c.cells ->> 2, 'brand_name', c.cells ->> 3), now()
       FROM generate_series(1, ${rows}) g CROSS JOIN LATERAL (SELECT ${cells} AS cells) c`,
    );
    return { run, id };
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const create = async (label: string): Promise<SpecStore> => {
      const slug = `u538-${label}-${TAG}`;
      const org = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
      const store = await db().stores.create({ data: { organization_id: org.id, name: slug, slug } });
      const user = await db().users.create({
        data: { organization_id: org.id, username: slug, email: `dueno-${slug}@harness.test`, first_name: 'Dueño', last_name: 'U538', password: 'not-a-real-hash' },
      });
      return { store_id: store.id, organization_id: org.id, user_id: user.id };
    };
    a = await create('a');
    b = await create('b');
  });
  afterAll(() => prisma.$disconnect());

  it('«Repetidos en el archivo» responde con más claves de las que caben en una consulta, en orden y por páginas', async () => {
    const pairs = 33_500;
    // Row g and row g + pairs share their key; the last 10 rows do not repeat.
    const { run, id } = await table(a, pairs * 2 + 10, `jsonb_build_array('S', 'Producto', '', '')`, `CASE WHEN g > ${pairs * 2} THEN 'solo' || g ELSE lpad((((g - 1) % ${pairs}) + 1)::text, 6, '0') END`);
    const seen = (query: object) => as(a, () => view.rowsPage(run, id, { repeated: true, ...query }));
    const first = await seen({ page_size: 200 });
    expect(first.total).toBe(pairs * 2);
    expect(first.rows.slice(0, 4).map((row) => row.row_number)).toEqual([1, pairs + 1, 2, pairs + 2]);
    const last = await seen({ page: 335, page_size: 200 });
    expect(last.rows).toHaveLength(200);
    expect(last.rows.slice(-2).map((row) => row.row_number)).toEqual([pairs, pairs * 2]);
    expect((await seen({ page: 336, page_size: 200 })).rows).toEqual([]);
    // With another filter, only the ones that also pass it.
    await db().import_staging_rows.updateMany({ where: { run_id: run.id, row_number: { in: [2, pairs + 1, pairs * 2 + 1] } }, data: { status: 'warning' } });
    const warned = await seen({ status: 'warning' });
    expect([warned.total, warned.rows.map((row) => row.row_number)]).toEqual([2, [pairs + 1, 2]]);
  });

  it('una columna vacía se dice sin traer las filas; un solo valor en la última, o escrito por la persona, la quita', async () => {
    const { run, id } = await table(a, 3_000, `jsonb_build_array('S' || g, 'Producto', '', CASE WHEN g = 3000 THEN 'Norte' ELSE '' END)`, `'e' || g`, ['sku', 'name']);
    await db().import_staging_rows.updateMany({ where: { run_id: run.id, row_number: 1 }, data: { action: 'update', existing_choice: 'replace' } });
    const empty = async () => (await as(a, () => view.columns(run, id))).columns.flatMap((column) => (column.empty_of ? [column.header] : []));
    expect(await empty()).toEqual(['Categorías']);
    const own = await db().import_staging_rows.findFirst({ where: { run_id: run.id, row_number: 2_999 } });
    await db().import_staging_rows.updateMany({ where: { id: own.id }, data: { raw: { ...own.raw, edits: { '2': 'Aseo' } } } });
    expect(await empty()).toEqual([]);
    // Left out of the load, it says nothing any more.
    await db().import_staging_rows.updateMany({ where: { id: own.id }, data: { excluded: true } });
    expect(await empty()).toEqual(['Categorías']);
  });

  it('la relación hacia categorías y marcas cuenta las de la tienda y ninguna de otra', async () => {
    const cells = `jsonb_build_array('S' || g, 'Producto', (ARRAY['Bebidas, Café', 'bebidas ', 'Aseo'])[1 + g % 3], (ARRAY['Norte', 'NORTE', 'Sur'])[1 + g % 3])`;
    const { run, id } = await table(a, 30, cells, `'r' || g`, ['sku', 'name']);
    for (const [who, category, brand] of [[a, 'Bebidas', 'Norte'], [b, 'Aseo', 'Sur']] as const) {
      await db().categories.create({ data: { store_id: who.store_id, name: category, slug: category.toLowerCase() } });
      await db().brands.create({ data: { store_id: who.store_id, name: brand, slug: brand.toLowerCase() } });
    }
    const count = (column: string, to_target: string) => as(a, () => view.relationPreview(run, id, { column, to_target, to_field: 'name' }));
    expect(await count('2', 'categories')).toEqual({ matched_count: 1, new_count: 2 });
    expect(await count('3', 'brands')).toEqual({ matched_count: 1, new_count: 1 });
  });

  it('dos avisos de una fila en la misma página quedan los dos, en su orden; la de otra tienda no se toca', async () => {
    const { run, id } = await table(a, 4, `jsonb_build_array('S' || g, 'Producto', '', '')`, `'n' || g`);
    const rows = await db().import_staging_rows.findMany({ where: { table_id: id }, orderBy: { row_number: 'asc' } });
    const [two, one] = rows.map((row: any) => Number(row.id));
    await db().import_staging_rows.updateMany({ where: { id: BigInt(two) }, data: { errors: [{ code: 'before', message: 'Antes', severity: 'warning' }] } });
    const notice = (row_id: number, code: string) => ({ row_id, issue: { code, message: code, severity: 'warning' as const } });
    const apply = new ImportApplyRepository();
    await apply.addRowNotices(db(), a.store_id, run.id, [notice(two, 'first'), notice(one, 'only'), notice(two, 'second')]);
    // Nor from another store, nor from another run.
    await apply.addRowNotices(db(), b.store_id, run.id, [notice(one, 'foreign')]);
    await apply.addRowNotices(db(), a.store_id, run.id + 1, [notice(one, 'foreign')]);
    await apply.saveGroupKeys(db(), b.store_id, run.id, id, [{ row_id: one, group_key: 'foreign' }]);
    await apply.saveGroupKeys(db(), a.store_id, run.id, id, [{ row_id: one, group_key: 'own' }]);
    const after = await db().import_staging_rows.findMany({ where: { table_id: id }, orderBy: { row_number: 'asc' } });
    expect(after.map((row: any) => row.errors.map((issue: any) => issue.code))).toEqual([['before', 'first', 'second'], ['only'], [], []]);
    expect(after.map((row: any) => row.group_key)).toEqual([null, 'own', null, null]);
  });
});

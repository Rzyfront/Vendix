import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportEntityHandler,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import type {
  ImportRowValidation,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
} from '../contracts/imports-contract';
import type {
  ApplyCtx,
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  ImportRunItemF0 as ImportRunItem,
} from '../contracts/imports-f0-legacy.types';
import { Prisma } from '@prisma/client';
import { Logger } from '@nestjs/common';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  BulkImportTargetAdapter,
  type BulkImportTargetAdapterConfig,
  computeImportAfterHash,
  IMPORT_VALIDATE_MAX_SIBLINGS,
} from './bulk-import-target.adapter';

/**
 * T0.4 (odd/tasks/importador-universal.md, S4 · S7 · §2.2, §4.2, §9.1, §9.2).
 *
 * Como dueño de una tienda que revisa una importación en el Importador, quiero
 * que al corregir una celda la fila (y sus hermanas con la misma clave) se
 * revalide al momento, y que al deshacer la importación lo creado se archive
 * solo si nadie lo usó y lo actualizado vuelva a su valor anterior solo si
 * nadie lo cambió después, para no perder ni romper datos de la tienda.
 *
 * Se prueba el adaptador base con un handler falso y un Prisma con alcance
 * falso (el alcance por tienda real lo aplica StorePrismaService).
 */

type Delegate = {
  findMany: jest.Mock;
  updateMany: jest.Mock;
  count: jest.Mock;
};

const delegate = (): Delegate => ({
  findMany: jest.fn().mockResolvedValue([]),
  updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  count: jest.fn().mockResolvedValue(0),
});

function setup(overrides: Partial<BulkImportTargetAdapterConfig> = {}) {
  const inner = {
    entity: 'products',
    defaultUploadType: 'products',
    defaultApplyEndpoint: 'store/bulk-import/products/apply',
    requiredPermission: 'store:products:create',
    dryRun: jest.fn().mockResolvedValue({ rows: [], issues: [] }),
    applyPage: jest.fn().mockResolvedValue([{ row: 2, status: 'created', id: 7 }]),
  } as unknown as BulkImportEntityHandler & {
    dryRun: jest.Mock;
    applyPage: jest.Mock;
  };

  const queryRaw = jest.fn().mockResolvedValue([]);
  const prisma = {
    products: delegate(),
    sales_order_items: delegate(),
    import_staging_rows: delegate(),
    // The fake transaction client is the same scoped fake.
    $transaction: jest.fn(),
    withoutScope: () => ({ $queryRaw: queryRaw }),
    queryRaw,
  };
  prisma.$transaction.mockImplementation(
    (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
  );

  const config: BulkImportTargetAdapterConfig = {
    key: 'products',
    movements: ['create', 'update', 'upsert'],
    fields: [
      { key: 'sku', label: 'SKU', type: 'string', required: true, synonyms: [], max_length: 10 },
      { key: 'name', label: 'Nombre', type: 'string', required: true, synonyms: [] },
      { key: 'price', label: 'Precio', type: 'money', required: false, synonyms: [] },
      { key: 'kind', label: 'Tipo', type: 'enum', required: false, synonyms: [], enum_values: ['physical', 'service'] },
    ],
    relations: [],
    dependsOn: ['suppliers'],
    matchKeys: [['sku']],
    model: 'products',
    columns: ['name', 'base_price', 'state', 'updated_at'],
    matchColumns: { sku: 'sku' },
    archive: () => ({ state: 'archived' }),
    dependents: [
      { model: 'sales_order_items', foreignKey: 'product_id', label: 'ventas' },
    ],
    ...overrides,
  };

  const adapter = new BulkImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
    config,
  );
  return { adapter, inner, prisma };
}

const row = (
  id: number,
  data: Record<string, unknown>,
  extra: Partial<ImportStagingRow> = {},
): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
  ...extra,
});

const item = (extra: Partial<ImportRunItem>): ImportRunItem => ({
  run_id: 1,
  store_id: 1,
  entity: 'products',
  entity_id: 7,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

describe('BulkImportTargetAdapter — contract and delegation', () => {
  it('exposes the target metadata and the legacy handler permission', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('products');
    expect(adapter.entity).toBe('products');
    expect(adapter.requiredPermission).toBe('store:products:create');
    expect(adapter.defaultUploadType).toBe('products');
    expect(adapter.defaultApplyEndpoint).toBe('store/bulk-import/products/apply');
    expect(adapter.dependsOn).toEqual(['suppliers']);
    expect(adapter.matchKeys).toEqual([['sku']]);
  });

  it('delegates dryRun and applyPage to the wrapped writer untouched', async () => {
    const { adapter, inner } = setup();
    const ctx = { store_id: 1 } as never;
    await expect(adapter.dryRun(ctx)).resolves.toEqual({ rows: [], issues: [] });
    expect(inner.dryRun).toHaveBeenCalledWith(ctx);

    const session = { session_id: 's' } as unknown as BulkImportSessionRecord;
    const rows = [{ row: 2 }] as unknown as BulkPreparedRow[];
    const opts = { offset: 0, limit: 100, idempotency_key: 'k', skip_invalid: true };
    await expect(adapter.applyPage(session, rows, opts)).resolves.toEqual([
      { row: 2, status: 'created', id: 7 },
    ]);
    expect(inner.applyPage).toHaveBeenCalledWith(session, rows, opts);
  });

  it('refuses to wrap a writer of another entity', () => {
    expect(() => setup({ key: 'customers' })).toThrow(
      'cannot wrap the "products" writer as target "customers"',
    );
  });

  it('wraps the writer of another target only when writerEntity names it', () => {
    const { adapter } = setup({ key: 'service_stations', writerEntity: 'products' });
    expect(adapter.key).toBe('service_stations');
    expect(adapter.entity).toBe('service_stations');
    expect(() => setup({ key: 'service_stations', writerEntity: 'services' })).toThrow(
      'cannot wrap the "products" writer as target "service_stations"',
    );
  });

  it('refuses to track stock or cost columns, whose undo needs a compensation', () => {
    expect(() =>
      setup({ columns: ['name', 'stock_quantity', 'cost_price'] }),
    ).toThrow('cannot track stock_quantity, cost_price');
  });

  it('refuses a model the scoped Prisma service does not expose', () => {
    const { adapter } = setup({ model: 'not_a_model' });
    return expect(adapter.snapshotBefore([1], ['name'])).rejects.toThrow(
      'Prisma model "not_a_model" is not available',
    );
  });
});

describe('BulkImportTargetAdapter.validateRows', () => {
  it('reports required, type, enum and length problems per field', async () => {
    const { adapter } = setup();
    const result = await adapter.validateRows(
      [
        row(1, { sku: 'A-1', name: 'Camisa', price: '12.5', kind: 'service' }),
        row(2, { sku: '', name: 'Sin SKU', price: 'abc', kind: 'otro' }),
        row(3, { sku: 'DEMASIADO-LARGO', name: 'X' }),
      ],
      { table_id: '1', movement: 'create' },
    );

    const byId = Object.fromEntries(result.map((r) => [r.row_id, r]));
    expect(byId[1]).toMatchObject({ status: 'valid', action: 'create', issues: [] });
    expect(byId[2].status).toBe('error');
    expect(byId[2].action).toBe('error');
    expect(byId[2].issues.map((i) => [i.field, i.code])).toEqual([
      ['sku', 'required'],
      ['price', 'invalid_type'],
      ['kind', 'invalid_enum'],
    ]);
    expect(byId[2].issues[0].message).toBe('El campo «SKU» es obligatorio.');
    expect(byId[3].issues).toEqual([
      expect.objectContaining({ field: 'sku', code: 'too_long', severity: 'error' }),
    ]);
  });

  it('marks both rows that share a match key inside the file, including persisted siblings', async () => {
    const { adapter, prisma } = setup();
    // 1st call: persisted version of the edited subset (old key B-2), scoped.
    prisma.import_staging_rows.findMany
      .mockResolvedValueOnce([{ id: BigInt(1), run_id: 5, store_id: 3, data: { sku: 'B-2' } }])
      // 2nd call: scoped re-read of the siblings the key query found.
      .mockResolvedValueOnce([
        { id: BigInt(4), table_id: 't1', row_ref: 'Hoja1!4', row_number: 4, data: { sku: ' a-1 ', name: 'Otra' }, action: 'create', status: 'valid', existing_id: null, errors: [] },
        { id: BigInt(6), table_id: 't1', row_ref: 'Hoja1!6', row_number: 6, data: { sku: 'B-2', name: 'Vieja hermana' }, action: 'create', status: 'error', existing_id: null, errors: [{ code: 'duplicate_in_file' }] },
      ]);
    prisma.queryRaw.mockResolvedValueOnce([{ id: BigInt(4) }, { id: BigInt(6) }]);

    const result = await adapter.validateRows(
      [row(1, { sku: 'A-1', name: 'Editada' })],
      { table_id: '1', movement: 'create' },
    );

    // The key query is bound to the store and run of the scoped read, and
    // looks up the old and the new key, trimmed and lower case.
    const sql = prisma.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain('store_id = ');
    expect(sql.sql).toContain('lower(btrim(data ->> ');
    expect(sql.values).toEqual(
      expect.arrayContaining([3, 5, BigInt(1), 'sku', ['a-1', 'b-2']]),
    );
    const reread = prisma.import_staging_rows.findMany.mock.calls[1][0];
    expect(reread.where).toEqual({
      id: { in: [BigInt(4), BigInt(6)] },
      run_id: 5,
      table_id: BigInt(1),
    });

    const byId = Object.fromEntries(result.map((r) => [r.row_id, r]));
    expect(Object.keys(byId).sort()).toEqual(['1', '4', '6']);
    expect(byId[1].issues).toEqual([
      expect.objectContaining({ code: 'duplicate_in_file', field: 'sku', severity: 'error' }),
    ]);
    expect(byId[4].issues[0].code).toBe('duplicate_in_file');
    // The old sibling is no longer duplicated once its twin changed key.
    expect(byId[6]).toMatchObject({ status: 'valid', action: 'create', issues: [] });
  });

  it('lets an optional match field be empty without voiding the key', async () => {
    const { adapter, prisma } = setup({
      matchKeys: [['sku', 'variant']],
      optionalMatchFields: ['variant'],
    });
    const result = await adapter.validateRows(
      [
        row(1, { sku: 'A-1', name: 'Base' }),
        row(2, { sku: ' a-1', name: 'Base otra vez' }),
        row(3, { sku: 'A-1', variant: 'M', name: 'Mediana' }),
        row(4, { sku: 'A-1', variant: 'L', name: 'Grande' }),
      ],
      { table_id: 't1', movement: 'create' },
    );
    const dup = (id: number) =>
      result.find((r) => r.row_id === id)!.issues.some((i) => i.code === 'duplicate_in_file');
    expect([dup(1), dup(2), dup(3), dup(4)]).toEqual([true, true, false, false]);
    // A key with an optional part is in-file only: no store lookup by it.
    expect(prisma.products.findMany).not.toHaveBeenCalled();
  });

  it('finds a sibling stored with different letter case (Abc-1 vs ABC-1)', async () => {
    const { adapter, prisma } = setup();
    prisma.import_staging_rows.findMany
      .mockResolvedValueOnce([{ id: BigInt(1), run_id: 5, store_id: 3, data: { sku: 'X-9' } }])
      .mockResolvedValueOnce([
        { id: BigInt(2), table_id: 't1', row_ref: 'Hoja1!2', row_number: 2, data: { sku: 'Abc-1', name: 'Guardada' }, action: 'create', status: 'valid', existing_id: null },
      ]);
    prisma.queryRaw.mockResolvedValueOnce([{ id: BigInt(2) }]);

    const result = await adapter.validateRows(
      [row(1, { sku: 'ABC-1', name: 'Editada' })],
      { table_id: '1', movement: 'create' },
    );

    const sql = prisma.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toEqual(expect.arrayContaining([['abc-1', 'x-9']]));
    const byId = Object.fromEntries(result.map((r) => [r.row_id, r]));
    expect(byId[1].issues[0]).toMatchObject({ code: 'duplicate_in_file' });
    expect(byId[1].issues[0].message).toContain('Hoja1!2');
    expect(byId[2].issues[0]).toMatchObject({ code: 'duplicate_in_file' });
  });

  it('keeps a sibling duplicated on another key with a row the edit does not touch', async () => {
    // R (1) leaves SKU S-1; S (2) shares that old SKU and repeats the barcode
    // of T (3), which shares nothing with R.
    const { adapter, prisma } = setup({
      matchKeys: [['sku'], ['barcode']],
      matchColumns: undefined,
    });
    const stored = (id: number, data: Record<string, unknown>) => ({
      id: BigInt(id), table_id: 't1', row_ref: `Hoja1!${id}`, row_number: id,
      data, action: 'create', status: 'valid', existing_id: null,
    });
    prisma.import_staging_rows.findMany
      .mockResolvedValueOnce([{ id: BigInt(1), run_id: 5, store_id: 3, data: { sku: 'S-1', barcode: '111' } }])
      .mockResolvedValueOnce([stored(2, { sku: 'S-1', barcode: '999', name: 'S' })])
      .mockResolvedValueOnce([stored(3, { sku: 'T-1', barcode: '999', name: 'T' })]);
    prisma.queryRaw
      .mockResolvedValueOnce([{ id: BigInt(2) }])
      .mockResolvedValueOnce([{ id: BigInt(3) }]);

    const result = await adapter.validateRows(
      [row(1, { sku: 'R-2', barcode: '111', name: 'R' })],
      { table_id: '1', movement: 'create' },
    );

    // Second-level lookup: values of the sibling, excluding rows already read.
    const second = prisma.queryRaw.mock.calls[1][0] as Prisma.Sql;
    expect(second.values).toEqual(
      expect.arrayContaining([['s-1'], ['999'], [BigInt(1), BigInt(2)]]),
    );
    const byId = Object.fromEntries(result.map((r) => [r.row_id, r]));
    // T is only context: counted, not returned.
    expect(Object.keys(byId).sort()).toEqual(['1', '2']);
    expect(byId[1]).toMatchObject({ status: 'valid', issues: [] });
    expect(byId[2]).toMatchObject({ status: 'error' });
    expect(byId[2].issues).toEqual([
      expect.objectContaining({ code: 'duplicate_in_file', field: 'barcode' }),
    ]);
    expect(byId[2].issues[0].message).toContain('Hoja1!3');
  });

  it('does not return siblings when there are more than the sibling limit', async () => {
    const { adapter, prisma } = setup();
    prisma.import_staging_rows.findMany
      .mockResolvedValueOnce([{ id: BigInt(1), run_id: 5, store_id: 3, data: { sku: 'A-1' } }])
      .mockResolvedValueOnce([
        { id: BigInt(2), table_id: 't1', row_ref: 'Hoja1!2', row_number: 2, data: { sku: 'A-1', name: 'H' }, action: 'create', status: 'error', existing_id: null },
      ]);
    prisma.queryRaw.mockResolvedValueOnce(
      Array.from({ length: IMPORT_VALIDATE_MAX_SIBLINGS + 1 }, (_, i) => ({ id: BigInt(i + 2) })),
    );
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const result = await adapter.validateRows(
      [row(1, { sku: 'A-1', name: 'Editada' })],
      { table_id: '1', movement: 'create' },
    );

    const sql = prisma.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toContain(IMPORT_VALIDATE_MAX_SIBLINGS + 1);
    const reread = prisma.import_staging_rows.findMany.mock.calls[1][0];
    expect(reread.where.id.in).toHaveLength(IMPORT_VALIDATE_MAX_SIBLINGS);
    // Only the edited row comes back, still marked by the loaded twin.
    expect(result.map((r) => r.row_id)).toEqual([1]);
    expect(result[0].issues[0]).toMatchObject({ code: 'duplicate_in_file' });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('binds table_id as BIGINT in the scoped reads and the key query', async () => {
    const { adapter, prisma } = setup();
    prisma.import_staging_rows.findMany
      .mockResolvedValueOnce([{ id: BigInt(1), run_id: 5, store_id: 3, data: { sku: 'A-1' } }])
      .mockResolvedValueOnce([
        { id: BigInt(2), table_id: BigInt(42), row_ref: 'Hoja1!2', row_number: 2, data: { sku: 'A-1', name: 'H' }, action: 'create', status: 'valid', existing_id: null },
      ]);
    prisma.queryRaw.mockResolvedValueOnce([{ id: BigInt(2) }]);

    const result = await adapter.validateRows(
      [row(1, { sku: 'A-1', name: 'X' }, { table_id: '42' })],
      { table_id: '42', movement: 'create' },
    );

    // import_staging_rows.table_id is BIGINT: a string filter fails at runtime.
    expect(prisma.import_staging_rows.findMany.mock.calls[0][0].where.table_id).toBe(BigInt(42));
    expect(prisma.import_staging_rows.findMany.mock.calls[1][0].where.table_id).toBe(BigInt(42));
    const sql = prisma.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.values).toContain(BigInt(42));
    expect(sql.values).not.toContain('42');
    expect(result.find((r) => r.row_id === 2)).toBeDefined();
  });

  it('rejects a table_id that is not a numeric id', async () => {
    const { adapter, prisma } = setup();
    await expect(
      adapter.validateRows([row(1, { sku: 'A-1', name: 'X' })], { table_id: 'Hoja1', movement: 'create' }),
    ).rejects.toThrow('table_id');
    expect(prisma.import_staging_rows.findMany).not.toHaveBeenCalled();
  });

  it('limits the subset to the run given in the scope', async () => {
    const { adapter, prisma } = setup();
    await adapter.validateRows([row(1, { sku: 'A-1', name: 'X' })], {
      table_id: '1',
      run_id: 5,
      movement: 'create',
    });
    expect(prisma.import_staging_rows.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [BigInt(1)] },
      table_id: BigInt(1),
      run_id: 5,
    });
    // Nothing persisted for that run: no key query at all.
    expect(prisma.queryRaw).not.toHaveBeenCalled();
  });

  it('does not count records excluded by matchWhere (e.g. archived) as existing', async () => {
    const { adapter, prisma } = setup({ matchWhere: { state: { not: 'archived' } } });
    await adapter.validateRows([row(1, { sku: 'A-1', name: 'X' })], {
      table_id: '1',
      movement: 'upsert',
    });
    expect(prisma.products.findMany.mock.calls[0][0].where).toEqual({
      AND: [
        { state: { not: 'archived' } },
        { OR: [{ sku: { equals: 'A-1', mode: 'insensitive' } }] },
      ],
    });
  });

  it('resolves existing records by match key and derives the action from the movement', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 9, sku: 'A-1' }]);

    const rows = [row(1, { sku: 'a-1', name: 'Existe' }), row(2, { sku: 'N-1', name: 'Nueva' })];

    const upsert = await adapter.validateRows(rows, { table_id: '1', movement: 'upsert' });
    expect(upsert).toEqual([
      expect.objectContaining({ row_id: 1, action: 'update', existing_id: 9, status: 'valid' }),
      expect.objectContaining({ row_id: 2, action: 'create', existing_id: null, status: 'valid' }),
    ]);
    expect(prisma.products.findMany.mock.calls[0][0]).toEqual({
      where: {
        OR: [
          { sku: { equals: 'a-1', mode: 'insensitive' } },
          { sku: { equals: 'N-1', mode: 'insensitive' } },
        ],
      },
      select: { id: true, sku: true },
    });

    const create = await adapter.validateRows(rows, { table_id: '1', movement: 'create' });
    expect(create[0]).toMatchObject({ action: 'create', existing_id: 9, status: 'warning' });
    expect(create[0].issues[0]).toMatchObject({ code: 'exists_in_store', severity: 'warning' });

    const update = await adapter.validateRows(rows, { table_id: '1', movement: 'update' });
    expect(update[0]).toMatchObject({ action: 'update', existing_id: 9, status: 'valid' });
    expect(update[1]).toMatchObject({ action: 'error', status: 'error' });
    expect(update[1].issues[0].code).toBe('not_found_for_update');
  });

  it('keeps rows the user marked as skip, and ignores excluded rows', async () => {
    const { adapter } = setup();
    const result = await adapter.validateRows(
      [
        row(1, { sku: 'A-1', name: 'Omitida' }, { action: 'skip' }),
        row(2, { sku: 'A-1', name: 'Excluida' }, { status: 'excluded' }),
      ],
      { table_id: '1', movement: 'create' },
    );
    expect(result).toEqual([
      { row_id: 1, status: 'valid', action: 'skip', existing_id: null, issues: [] },
    ]);
  });
});

describe('BulkImportTargetAdapter.snapshotBefore and after_hash', () => {
  it('reads only allowed columns of the affected ids through the scoped client', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([
      { id: 7, name: 'Camisa', base_price: '10.00' },
    ]);

    const snapshot = await adapter.snapshotBefore(
      [7, 8],
      ['name', 'base_price', 'store_id', 'id', 'password'],
    );

    expect(prisma.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [7, 8] } },
      select: { id: true, name: true, base_price: true },
    });
    expect(snapshot).toEqual({ 7: { name: 'Camisa', base_price: '10.00' } });
  });

  it('does not query when there is nothing to read', async () => {
    const { adapter, prisma } = setup();
    await expect(adapter.snapshotBefore([], ['name'])).resolves.toEqual({});
    await expect(adapter.snapshotBefore([1], ['store_id'])).resolves.toEqual({});
    expect(prisma.products.findMany).not.toHaveBeenCalled();
  });

  it('hashes the same values identically regardless of key order and value wrappers', () => {
    const decimal = { toJSON: () => '10.5' };
    const a = computeImportAfterHash(
      { name: 'Camisa', base_price: decimal, updated_at: new Date('2026-12-07T00:00:00Z') },
      ['updated_at', 'name', 'base_price'],
    );
    const b = computeImportAfterHash(
      { base_price: '10.5', updated_at: '2026-12-07T00:00:00.000Z', name: 'Camisa', other: 1 },
      ['name', 'base_price', 'updated_at'],
    );
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).toBe(b);
    expect(computeImportAfterHash({ name: 'Otra' }, ['name'])).not.toBe(
      computeImportAfterHash({ name: 'Camisa' }, ['name']),
    );
    // A missing field hashes as null, so a later value is detected.
    expect(computeImportAfterHash({}, ['name'])).toBe(
      computeImportAfterHash({ name: null }, ['name']),
    );
  });

  it('computes after hashes of the written records', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7, name: 'Camisa' }]);
    const hashes = await adapter.computeAfterHashes([7, 8], ['name']);
    expect(hashes).toEqual({ 7: computeImportAfterHash({ name: 'Camisa' }, ['name']) });
  });

  it('captures after and its hash from the record even when an adapter overrides snapshotBefore', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7, name: 'Camisa' }]);
    // e.g. memberships: nothing to snapshot before the load.
    jest.spyOn(adapter, 'snapshotBefore').mockResolvedValue({});
    await expect(adapter.captureAfter([7], ['name'])).resolves.toEqual({
      7: { name: 'Camisa' },
    });
    await expect(adapter.computeAfterHashes([7], ['name'])).resolves.toEqual({
      7: computeImportAfterHash({ name: 'Camisa' }, ['name']),
    });
  });
});

describe('BulkImportTargetAdapter.revert', () => {
  it('archives a created record nobody used, inside a serializable transaction', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);

    await expect(adapter.revert(item({ action: 'created' }))).resolves.toEqual({
      status: 'reverted',
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(prisma.sales_order_items.count).toHaveBeenCalledWith({
      where: { product_id: 7 },
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { state: 'archived' },
    });
  });

  it('does not touch a created record already used downstream', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    prisma.sales_order_items.count.mockResolvedValue(3);

    const outcome = await adapter.revert(item({ action: 'created' }));
    expect(outcome).toEqual({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'Ya se usó en ventas; no se archiva.',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('skips a created record that no longer exists', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([]);
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toMatchObject({
      status: 'skipped',
      reason: 'not_found',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('blocks undoing a creation when the target has no archive strategy', async () => {
    const { adapter, prisma } = setup({ archive: null });
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toMatchObject({
      status: 'blocked',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('restores `before` when the record still matches its after_hash', async () => {
    const { adapter, prisma } = setup();
    const after = { name: 'Camisa nueva', base_price: '12.00' };
    prisma.products.findMany.mockResolvedValue([{ id: 7, ...after }]);

    const outcome = await adapter.revert(
      item({
        action: 'updated',
        before: { name: 'Camisa', base_price: '10.00', store_id: 99 },
        after_hash: computeImportAfterHash(after, ['base_price', 'name']),
      }),
    );

    expect(outcome).toEqual({ status: 'reverted' });
    expect(prisma.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [7] } },
      select: { id: true, name: true, base_price: true },
    });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { name: 'Camisa', base_price: '10.00' },
    });
  });

  it('restores a null Json column as SQL NULL', async () => {
    const { adapter, prisma } = setup({
      columns: ['name', 'dimensions'],
      jsonColumns: ['dimensions'],
    });
    const after = { name: 'Caja', dimensions: { alto: 2 } };
    prisma.products.findMany.mockResolvedValue([{ id: 7, ...after }]);

    await expect(
      adapter.revert(
        item({
          action: 'updated',
          before: { name: 'Caja vieja', dimensions: null },
          after_hash: computeImportAfterHash(after, ['name', 'dimensions']),
        }),
      ),
    ).resolves.toEqual({ status: 'reverted' });
    expect(prisma.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7 },
      data: { name: 'Caja vieja', dimensions: Prisma.DbNull },
    });
  });

  it('proves store ownership with the scoped client before the unscoped transaction', async () => {
    const { adapter, prisma } = setup();
    // The scoped read finds nothing: the record is not this store's.
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toMatchObject({
      status: 'skipped',
      reason: 'not_found',
    });
    await expect(
      adapter.revert(item({ action: 'updated', before: { name: 'Camisa' }, after_hash: 'x' })),
    ).resolves.toMatchObject({ status: 'skipped', reason: 'not_found' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('returns failed instead of throwing when a concurrent change aborts the undo', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error('serialization failure'), { code: 'P2034' }),
    );
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toEqual({
      status: 'failed',
      message: 'El registro cambió mientras se deshacía; vuelve a intentarlo.',
    });

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    prisma.$transaction.mockRejectedValueOnce(new Error('boom'));
    await expect(adapter.revert(item({ action: 'created' }))).resolves.toEqual({
      status: 'failed',
      message: 'No se pudo deshacer este registro.',
    });
    // The hidden cause is logged for support.
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('boom'));
    warn.mockRestore();
  });

  it('skips an updated record changed after the import', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7, name: 'Editado a mano' }]);
    const outcome = await adapter.revert(
      item({
        action: 'updated',
        before: { name: 'Camisa' },
        after_hash: computeImportAfterHash({ name: 'Camisa nueva' }, ['name']),
      }),
    );
    expect(outcome).toMatchObject({ status: 'skipped', reason: 'changed_after_import' });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('blocks an updated record without before (window expired) or without hash', async () => {
    const { adapter, prisma } = setup();
    prisma.products.findMany.mockResolvedValue([{ id: 7 }]);
    await expect(
      adapter.revert(item({ action: 'updated', before: null, after_hash: 'x' })),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'window_expired' });

    prisma.products.findMany.mockResolvedValue([{ id: 7, name: 'Camisa nueva' }]);
    await expect(
      adapter.revert(item({ action: 'updated', before: { name: 'Camisa' }, after_hash: null })),
    ).resolves.toMatchObject({ status: 'blocked', reason: 'changed_after_import' });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });

  it('skips an item already reverted and fails actions the base does not undo', async () => {
    const { adapter, prisma } = setup();
    await expect(
      adapter.revert(item({ reverted_at: '2026-12-07T00:00:00.000Z' })),
    ).resolves.toMatchObject({ status: 'skipped', reason: 'already_reverted' });
    await expect(adapter.revert(item({ action: 'stock_moved' }))).resolves.toMatchObject({
      status: 'failed',
    });
    await expect(adapter.revert(item({ entity: 'customers' }))).resolves.toMatchObject({
      status: 'failed',
    });
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
  });
});

describe('BulkImportTargetAdapter.refineValidations', () => {
  it('hands every validation and its row to the refine hook and returns what it gives back', async () => {
    const seen: { validations: ImportRowValidation[]; rows: ImportStagingRow[]; scope: ImportValidateScope }[] = [];
    class GroupAdapter extends BulkImportTargetAdapter {
      override refineValidations(
        validations: ImportRowValidation[],
        rows: ImportStagingRow[],
        scope: ImportValidateScope,
      ): Promise<ImportRowValidation[]> {
        seen.push({ validations, rows, scope });
        return Promise.resolve(
          validations.map((v) => ({ ...v, status: 'warning' as const })),
        );
      }
    }
    const base = setup();
    const adapter = new GroupAdapter(
      base.inner,
      base.prisma as unknown as StorePrismaService,
      (base.adapter as unknown as { config: BulkImportTargetAdapterConfig }).config,
    );
    const scope: ImportValidateScope = {
      table_id: 't1',
      movement: 'create',
      decisions: { duplicate: 'keep_first' },
    };

    const result = await adapter.validateRows(
      [row(1, { sku: 'A-1', name: 'Camisa' }), row(2, { sku: 'B-1', name: 'Pantalón' })],
      scope,
    );

    expect(seen).toHaveLength(1);
    expect(seen[0].rows.map((r) => r.id)).toEqual([1, 2]);
    expect(seen[0].validations.map((v) => [v.row_id, v.status])).toEqual([
      [1, 'valid'],
      [2, 'valid'],
    ]);
    expect(seen[0].scope).toBe(scope);
    expect(result.map((v) => v.status)).toEqual(['warning', 'warning']);
  });

  it('changes nothing in the base adapter', async () => {
    const { adapter } = setup();
    const validations: ImportRowValidation[] = [
      { row_id: 1, status: 'valid', action: 'create', existing_id: null, issues: [] },
    ];
    await expect(
      adapter.refineValidations(validations, [row(1, { sku: 'A-1' })], { table_id: 't1' }),
    ).resolves.toBe(validations);
  });
});

/**
 * Contrato v2 del deshacer (§9.3, u0-03): `laterActivity(items, ctx)` y
 * `revert(items, effects, ctx)` con `ctx = { tx, revert_public_id, now }`.
 *
 * Como dueño de una tienda que deshace una importación, quiero que el deshacer
 * solo toque registros de mi tienda y corra dentro de la transacción que abrió
 * el motor de deshacer, para que un registro de otra tienda nunca se archive
 * ni se restaure y para que un fallo a mitad no deje cambios a medias.
 *
 * Dentro de `ctx.tx` el alcance de StorePrismaService no aplica: el adaptador
 * pone `store_id` explícito en cada lectura y escritura del modelo destino.
 */
describe('BulkImportTargetAdapter v2 undo (ctx.tx)', () => {
  const STORE = 1;
  const OTHER_STORE = 2;

  const asStore = <T>(storeId: number | undefined, fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: 10, is_super_admin: false, is_owner: false },
      fn,
    );

  /** Fake interactive transaction client: records with their store. */
  function txWith(records: { id: number; store_id: number; [k: string]: unknown }[]) {
    const matches = (record: Record<string, unknown>, where: Record<string, unknown>) =>
      Object.entries(where).every(([key, cond]) => {
        if (cond && typeof cond === 'object' && 'in' in (cond as object)) {
          return ((cond as { in: unknown[] }).in).includes(record[key]);
        }
        return record[key] === cond;
      });
    const tx = {
      products: {
        findMany: jest.fn(
          async ({ where, select }: { where: Record<string, unknown>; select?: Record<string, boolean> }) =>
            records
              .filter((r) => matches(r, where))
              .map((r) =>
                select
                  ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]]))
                  : r,
              ),
        ),
        updateMany: jest.fn(
          async ({ where }: { where: Record<string, unknown> }) => ({
            count: records.filter((r) => matches(r, where)).length,
          }),
        ),
        count: jest.fn().mockResolvedValue(0),
      },
      sales_order_items: { findMany: jest.fn(), updateMany: jest.fn(), count: jest.fn().mockResolvedValue(0) },
    };
    return tx;
  }

  const ctxOf = (tx: unknown): RevertCtx => ({
    tx: tx as RevertCtx['tx'],
    revert_public_id: 'rv_1',
    now: new Date('2026-12-12T12:00:00Z'),
  });

  const v2Item = (extra: Partial<ImportRunItemV2>): ImportRunItemV2 => ({
    id: 501,
    run_id: 1,
    store_id: STORE,
    table_id: 't1',
    row_ref: 'r1',
    entity: 'products',
    entity_id: 7,
    action: 'created',
    movement: 'create',
    group_key: null,
    undo_mode: 'exact',
    normalized_row: null,
    before: null,
    after: null,
    after_hash: null,
    receipt: null,
    applied_at: '2026-12-10T12:00:00.000Z',
    revert_status: 'pending',
    revert_reason: null,
    revert_message: null,
    revert_ref: null,
    revert_id: null,
    reverted_at: null,
    ...extra,
  });

  it('archives a created record with ctx.tx: no own $transaction and every write through ctx.tx', async () => {
    const { adapter, prisma } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);

    const outcomes = await asStore(STORE, () =>
      adapter.revert([v2Item({ action: 'created' })], [], ctxOf(tx)),
    );

    expect(outcomes).toEqual([
      { item_id: 501, status: 'reverted', message_key: 'import_revert.reverted' },
    ]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.products.findMany).not.toHaveBeenCalled();
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.sales_order_items.count).not.toHaveBeenCalled();
    expect(tx.sales_order_items.count).toHaveBeenCalledWith({ where: { product_id: 7 } });
    expect(tx.products.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7, store_id: STORE },
      data: { state: 'archived' },
    });
    for (const [args] of tx.products.findMany.mock.calls) {
      expect(args.where).toMatchObject({ store_id: STORE });
    }
  });

  it('restores `before` with ctx.tx and the store predicate when the hash still matches', async () => {
    const { adapter, prisma } = setup();
    const after = { name: 'Camisa nueva', base_price: '12.00' };
    const tx = txWith([{ id: 7, store_id: STORE, ...after }]);

    const outcomes = await asStore(STORE, () =>
      adapter.revert(
        [
          v2Item({
            action: 'updated',
            movement: 'update',
            before: { name: 'Camisa', base_price: '10.00' },
            after_hash: computeImportAfterHash(after, ['base_price', 'name']),
          }),
        ],
        [],
        ctxOf(tx),
      ),
    );

    expect(outcomes).toEqual([
      { item_id: 501, status: 'reverted', message_key: 'import_revert.reverted' },
    ]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(tx.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7, store_id: STORE },
      data: { name: 'Camisa', base_price: '10.00' },
    });
  });

  it('returns not_found and writes nothing for a record of another store', async () => {
    const { adapter, prisma } = setup();
    // Product 7 exists, but in store 2; the undo runs for store 1.
    const tx = txWith([{ id: 7, store_id: OTHER_STORE, name: 'Ajeno' }]);

    const outcomes = await asStore(STORE, () =>
      adapter.revert(
        [
          v2Item({ id: 501, action: 'created' }),
          v2Item({
            id: 502,
            action: 'updated',
            movement: 'update',
            before: { name: 'Camisa' },
            after_hash: computeImportAfterHash({ name: 'Ajeno' }, ['name']),
          }),
        ],
        [],
        ctxOf(tx),
      ),
    );

    expect(outcomes).toEqual([
      { item_id: 501, status: 'not_applicable', reason: 'not_found', message_key: 'import_revert.not_found' },
      { item_id: 502, status: 'not_applicable', reason: 'not_found', message_key: 'import_revert.not_found' },
    ]);
    expect(tx.products.updateMany).not.toHaveBeenCalled();
    expect(tx.sales_order_items.count).not.toHaveBeenCalled();
    expect(prisma.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns not_found without querying for an item stamped with another store', async () => {
    const { adapter } = setup();
    const tx = txWith([{ id: 7, store_id: OTHER_STORE }]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const outcomes = await asStore(STORE, () =>
      adapter.revert([v2Item({ store_id: OTHER_STORE })], [], ctxOf(tx)),
    );
    const traces = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(outcomes).toEqual([
      { item_id: 501, status: 'not_applicable', reason: 'not_found', message_key: 'import_revert.not_found' },
    ]);
    expect(tx.products.findMany).not.toHaveBeenCalled();
    expect(tx.products.updateMany).not.toHaveBeenCalled();
    // A trace of the anomaly, with ids only (no personal data).
    expect(traces).toEqual([
      'undo of products: item 501 of run 1 belongs to store 2, not 1; left untouched',
    ]);
  });

  it('lets no other method of the target model through the tenant-filtered client', async () => {
    const { adapter } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);
    const update = jest.fn();
    const findFirst = jest.fn();
    Object.assign(tx.products, { update, findFirst });
    // A subclass hook that tries to write the target without the predicate.
    const hooks = adapter as unknown as {
      revertCreated: (item: unknown, client: Record<string, Record<string, () => unknown>>) => Promise<unknown>;
    };
    jest
      .spyOn(hooks, 'revertCreated')
      .mockImplementation(async (_item, client) => client.products.update());

    await expect(
      asStore(STORE, () => adapter.revert([v2Item({})], [], ctxOf(tx))),
    ).rejects.toThrow(
      'products.update is not allowed in the tenant-filtered undo client; use findMany, updateMany or count',
    );
    expect(update).not.toHaveBeenCalled();

    hooks.revertCreated = async (_item, client) => client.products.findFirst();
    await expect(
      asStore(STORE, () => adapter.revert([v2Item({})], [], ctxOf(tx))),
    ).rejects.toThrow('products.findFirst is not allowed');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('fails closed without a store in the request context', async () => {
    const { adapter } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const outcomes = await asStore(undefined, () =>
      adapter.revert([v2Item({})], [], ctxOf(tx)),
    );
    warn.mockRestore();
    expect(outcomes).toEqual([
      { item_id: 501, status: 'failed', message_key: 'import_revert.failed' },
    ]);
    expect(tx.products.findMany).not.toHaveBeenCalled();
    expect(tx.products.updateMany).not.toHaveBeenCalled();
  });

  it('ignores the static context a past run(...) left outside the AsyncLocalStorage', async () => {
    const { adapter } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);
    // A request of store 1 ran with `run`, which leaves a static fallback.
    RequestContextService.run(
      { store_id: STORE, is_super_admin: false, is_owner: false },
      () => undefined,
    );
    expect(RequestContextService.getStoreId()).toBe(STORE);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const outcomes = await adapter.revert([v2Item({})], [], ctxOf(tx));
    warn.mockRestore();
    expect(outcomes).toEqual([
      { item_id: 501, status: 'failed', message_key: 'import_revert.failed' },
    ]);
    expect(tx.products.updateMany).not.toHaveBeenCalled();
  });

  it('maps the per-item checks to v2 outcomes (used, changed, expired, already reverted, foreign action)', async () => {
    const { adapter } = setup();
    const tx = txWith([
      { id: 7, store_id: STORE, name: 'Editado a mano' },
      { id: 8, store_id: STORE, name: 'Camisa' },
    ]);
    tx.sales_order_items.count.mockResolvedValue(2);

    const outcomes = await asStore(STORE, () =>
      adapter.revert(
        [
          v2Item({ id: 1, entity_id: 8, action: 'created' }),
          v2Item({
            id: 2,
            action: 'updated',
            before: { name: 'Camisa' },
            after_hash: computeImportAfterHash({ name: 'Camisa nueva' }, ['name']),
          }),
          v2Item({ id: 3, action: 'updated', before: null, after_hash: 'x' }),
          v2Item({ id: 4, revert_status: 'reverted', reverted_at: '2026-12-11T00:00:00.000Z' }),
          v2Item({ id: 5, action: 'stock_set' }),
          v2Item({ id: 6, entity: 'customers' }),
          v2Item({ id: 7, entity_id: null }),
        ],
        [],
        ctxOf(tx),
      ),
    );

    expect(outcomes.map((o) => [o.item_id, o.status, o.reason])).toEqual([
      [1, 'blocked', 'used_downstream'],
      [2, 'blocked', 'changed_after_import'],
      [3, 'blocked', 'window_expired'],
      [4, 'reverted', 'already_reverted'],
      [5, 'failed', undefined],
      [6, 'failed', undefined],
      [7, 'not_applicable', 'not_found'],
    ]);
    expect(tx.products.updateMany).not.toHaveBeenCalled();
  });

  it('lets a database error inside ctx.tx propagate so the undo engine rolls back and retries', async () => {
    const { adapter } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);
    tx.products.updateMany.mockRejectedValueOnce(
      Object.assign(new Error('serialization failure'), { code: 'P2034' }),
    );
    await expect(
      asStore(STORE, () => adapter.revert([v2Item({})], [], ctxOf(tx))),
    ).rejects.toMatchObject({ code: 'P2034' });
  });

  it('opens its own serializable transaction only when no ctx.tx is given', async () => {
    const { adapter, prisma } = setup();
    const tx = txWith([{ id: 7, store_id: STORE }]);
    prisma.$transaction.mockImplementation((fn: (client: unknown) => Promise<unknown>) => fn(tx));
    const outcomes = await asStore(STORE, () =>
      adapter.revert([v2Item({})], [], { ...ctxOf(undefined), tx: undefined } as unknown as RevertCtx),
    );
    expect(outcomes[0]).toMatchObject({ status: 'reverted' });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(tx.products.updateMany).toHaveBeenCalledWith({
      where: { id: 7, store_id: STORE },
      data: { state: 'archived' },
    });
  });

  it('probes later activity through ctx.tx without writing and without throwing', async () => {
    const { adapter, prisma } = setup();
    const tx = txWith([
      { id: 7, store_id: STORE, name: 'Editado a mano' },
      { id: 8, store_id: STORE },
      { id: 9, store_id: OTHER_STORE },
    ]);
    tx.sales_order_items.count.mockImplementation(
      async ({ where }: { where: { product_id: number } }) => (where.product_id === 8 ? 1 : 0),
    );

    const found = await asStore(STORE, () =>
      adapter.laterActivity(
        [
          v2Item({ id: 1, entity_id: 8, action: 'created' }),
          v2Item({
            id: 2,
            entity_id: 7,
            action: 'updated',
            before: { name: 'Camisa' },
            after_hash: computeImportAfterHash({ name: 'Camisa nueva' }, ['name']),
          }),
          v2Item({ id: 3, entity_id: 9, action: 'created' }),
          v2Item({ id: 4, entity_id: 7, action: 'updated', before: null }),
          // Stamped with another store: nothing of this store, even if id 8 is.
          v2Item({ id: 5, entity_id: 8, store_id: OTHER_STORE }),
          // Already undone or another target's: no later activity to report.
          v2Item({ id: 6, entity_id: 8, revert_status: 'reverted' }),
          v2Item({ id: 7, entity_id: 8, entity: 'customers' }),
        ],
        ctxOf(tx),
      ),
    );

    expect(found).toEqual([
      { item_id: 1, reason: 'used_downstream' },
      { item_id: 2, reason: 'changed_after_import' },
      { item_id: 3, reason: 'not_found' },
      { item_id: 4, reason: 'window_expired' },
      { item_id: 5, reason: 'not_found' },
    ]);
    expect(tx.products.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    for (const [args] of tx.products.findMany.mock.calls) {
      expect(args.where).toMatchObject({ store_id: STORE });
    }

    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    tx.products.findMany.mockRejectedValueOnce(new Error('boom'));
    await expect(
      asStore(STORE, () => adapter.laterActivity([v2Item({})], ctxOf(tx))),
    ).resolves.toEqual([]);

    // A failure halfway keeps what the probe already found.
    tx.sales_order_items.count.mockReset();
    tx.sales_order_items.count
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error('boom'));
    await expect(
      asStore(STORE, () =>
        adapter.laterActivity(
          [v2Item({ id: 1, entity_id: 8 }), v2Item({ id: 2, entity_id: 7 })],
          ctxOf(tx),
        ),
      ),
    ).resolves.toEqual([{ item_id: 1, reason: 'used_downstream' }]);
    warn.mockRestore();
  });

  it('reads snapshotBefore and captureAfter through ctx.tx with the run store', async () => {
    const { adapter, prisma } = setup();
    const tx = txWith([
      { id: 7, store_id: STORE, name: 'Camisa', base_price: '10.00' },
      { id: 8, store_id: OTHER_STORE, name: 'Ajeno', base_price: '1.00' },
    ]);
    const ctx = {
      tx,
      snapshot: { store_id: STORE, organization_id: 10 },
      run_public_id: 'run_1',
    } as unknown as ApplyCtx;

    await expect(
      adapter.snapshotBefore([7, 8], ['name', 'base_price', 'store_id'], ctx),
    ).resolves.toEqual({ 7: { name: 'Camisa', base_price: '10.00' } });
    await expect(adapter.captureAfter([7, 8], ['name'], ctx)).resolves.toEqual({
      7: { name: 'Camisa' },
    });
    expect(tx.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [7, 8] }, store_id: STORE },
      select: { id: true, name: true, base_price: true },
    });
    expect(prisma.products.findMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

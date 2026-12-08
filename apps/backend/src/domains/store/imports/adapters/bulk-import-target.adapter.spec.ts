import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportEntityHandler,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import type {
  ImportStagingRow,
} from '../contracts/imports-contract';
import type {
  ImportRunItemF0 as ImportRunItem,
} from '../contracts/imports-f0-legacy.types';
import { Prisma } from '@prisma/client';
import { Logger } from '@nestjs/common';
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
      { table_id: 't1', movement: 'create' },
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
      { table_id: 't1', movement: 'create' },
    );

    // The key query is bound to the store and run of the scoped read, and
    // looks up the old and the new key, trimmed and lower case.
    const sql = prisma.queryRaw.mock.calls[0][0] as Prisma.Sql;
    expect(sql.sql).toContain('store_id = ');
    expect(sql.sql).toContain('lower(btrim(data ->> ');
    expect(sql.values).toEqual(
      expect.arrayContaining([3, 5, 't1', 'sku', ['a-1', 'b-2']]),
    );
    const reread = prisma.import_staging_rows.findMany.mock.calls[1][0];
    expect(reread.where).toEqual({
      id: { in: [BigInt(4), BigInt(6)] },
      run_id: 5,
      table_id: 't1',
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
      { table_id: 't1', movement: 'create' },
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
      { table_id: 't1', movement: 'create' },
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
      { table_id: 't1', movement: 'create' },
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

  it('limits the subset to the run given in the scope', async () => {
    const { adapter, prisma } = setup();
    await adapter.validateRows([row(1, { sku: 'A-1', name: 'X' })], {
      table_id: 't1',
      run_id: 5,
      movement: 'create',
    });
    expect(prisma.import_staging_rows.findMany.mock.calls[0][0].where).toEqual({
      id: { in: [BigInt(1)] },
      table_id: 't1',
      run_id: 5,
    });
    // Nothing persisted for that run: no key query at all.
    expect(prisma.queryRaw).not.toHaveBeenCalled();
  });

  it('does not count records excluded by matchWhere (e.g. archived) as existing', async () => {
    const { adapter, prisma } = setup({ matchWhere: { state: { not: 'archived' } } });
    await adapter.validateRows([row(1, { sku: 'A-1', name: 'X' })], {
      table_id: 't1',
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

    const upsert = await adapter.validateRows(rows, { table_id: 't1', movement: 'upsert' });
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

    const create = await adapter.validateRows(rows, { table_id: 't1', movement: 'create' });
    expect(create[0]).toMatchObject({ action: 'create', existing_id: 9, status: 'warning' });
    expect(create[0].issues[0]).toMatchObject({ code: 'exists_in_store', severity: 'warning' });

    const update = await adapter.validateRows(rows, { table_id: 't1', movement: 'update' });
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
      { table_id: 't1', movement: 'create' },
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

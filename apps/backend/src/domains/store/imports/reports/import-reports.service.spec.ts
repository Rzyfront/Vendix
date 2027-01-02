/* eslint-disable @typescript-eslint/no-explicit-any */
import { Workbook, ValueType } from 'exceljs';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { ImportReportsController } from './import-reports.controller';
import { ImportReportsService, IMPORT_REPORT_PAGE_SIZE } from './import-reports.service';

jest.mock('@common/utils/store-timezone.util', () => ({
  ...jest.requireActual('@common/utils/store-timezone.util'),
  resolveStoreTimezone: jest.fn(async () => 'America/Bogota'),
}));

const STORE = 10;
const ORG = 3;
const AUTHOR = 7;
const OTHER = 8;
const RUN_ID = 55;
const PUBLIC_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const NOW = new Date('2026-12-14T15:00:00Z');

type Row = Record<string, any>;

/** Equality, `in` and `gt` filters; select, ascending orderBy and take: what the service uses. */
function delegate(rows: Row[]) {
  const matches = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return cond.some((either: Row) => matches(row, either));
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        if ('in' in cond && !cond.in.some((v: unknown) => String(v) === String(row[key]))) return false;
        if ('array_contains' in cond) return cond.array_contains.every((want: Row) => (row[key] ?? []).some((have: Row) => Object.entries(want).every(([k, v]) => have[k] === v)));
        if ('gt' in cond && !(BigInt(row[key]) > BigInt(cond.gt))) return false;
        return true;
      }
      return String(row[key]) === String(cond);
    });
  return {
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    findMany: jest.fn(async ({ where, select, take, orderBy }: any) => {
      const keys: string[] = (Array.isArray(orderBy) ? orderBy : [orderBy ?? { id: 'asc' }]).map((o: Row) => Object.keys(o)[0]);
      const cmp = (a: Row, b: Row) => {
        for (const k of keys) {
          const x = BigInt(a[k] ?? Number.MAX_SAFE_INTEGER);
          const y = BigInt(b[k] ?? Number.MAX_SAFE_INTEGER);
          if (x !== y) return x < y ? -1 : 1;
        }
        return 0;
      };
      const found = rows.filter((r) => matches(r, where)).sort(cmp);
      const limited = take ? found.slice(0, take) : found;
      return limited.map((r) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])) : { ...r }));
    }),
  };
}

function runRow(over: Row = {}): Row {
  return {
    id: RUN_ID,
    public_id: PUBLIC_ID,
    store_id: STORE,
    organization_id: ORG,
    user_id: AUTHOR,
    number: 123,
    status: 'completed',
    completed_at: new Date('2026-12-13T15:00:00Z'),
    undo_until: new Date('2026-12-20T15:00:00Z'),
    context: {},
    created_at: new Date('2026-12-13T10:00:00Z'),
    ...over,
  };
}

const tables: Row[] = [
  { id: 1n, run_id: RUN_ID, store_id: STORE, source_id: 90, table_key: 's1', locator: 'Ajustes', target_key: 'inventory_adjustments', apply_order: 2 },
  { id: 2n, run_id: RUN_ID, store_id: STORE, source_id: 91, table_key: 's1', locator: 'Hoja1', target_key: 'customers', apply_order: 1 },
];
const sources: Row[] = [
  { id: 90, run_id: RUN_ID, store_id: STORE, file_name: 'inventario-****.xlsx' },
  { id: 91, run_id: RUN_ID, store_id: STORE, file_name: 'clientes.xlsx' },
];

function items(): Row[] {
  return [
    {
      id: 1n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:2', action: 'stock_set',
      normalized_row: { row_ref: '90:s1:2', data: { sku: 'A-1', quantity: -5, note: '=1+1' } },
    },
    {
      id: 2n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:3', action: 'stock_set',
      normalized_row: [{ row_ref: '90:s1:3', data: { sku: 'B-2', quantity: '-5', note: '@SUM(A1)', link: '=HYPERLINK("http://x")' } }],
    },
    {
      id: 3n, run_id: RUN_ID, store_id: STORE, table_id: 2n, row_ref: '91:s1:2', action: 'created',
      normalized_row: { row_ref: '91:s1:2', data: { name: 'Ana', email: 'ana@x.co' } },
    },
    // Past undo_until D15 clears normalized_row: such an item is skipped.
    { id: 4n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:4', action: 'stock_set', normalized_row: null },
    // Another run of the store: never read.
    { id: 5n, run_id: 99, store_id: STORE, table_id: 1n, row_ref: '90:s1:9', action: 'stock_set', normalized_row: { data: { sku: 'ZZ' } } },
  ];
}

function stagingRows(): Row[] {
  return [
    {
      // row_ref of part 2 of «Dividir»: its source_id points to part 1 (77); the place comes from the table.
      id: 11n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '77:s1:5', row_number: 5, status: 'error', excluded: false,
      data: { sku: '=HYPERLINK("http://x")', quantity: -5 },
      errors: [
        { field: 'sku', code: 'not_found', message: 'No existe ese SKU', severity: 'error' },
        { field: 'quantity', code: 'IMPORT_ROW_RELATION_MISSING', message: 'Falta la bodega', severity: 'error' },
        { field: 'sku', code: 'too_long', message: 'Aviso', severity: 'warning' },
      ],
    },
    {
      id: 12n, run_id: RUN_ID, store_id: STORE, table_id: 2n, row_ref: '91:s1:3', row_number: 3, status: 'excluded', excluded: true,
      data: { email: '@SUM(' }, errors: [{ field: 'email', code: 'invalid', message: 'Correo inválido', severity: 'error' }],
    },
  ];
}

/** Declared fields (only what the report reads: key, Spanish label and type): `expiration_date` is a `date` of the adjustments target. */
const registry = {
  get: (key: string) =>
    key === 'inventory_adjustments'
      ? {
          fields: [
            { key: 'sku', label: 'SKU', type: 'text' },
            { key: 'quantity', label: 'Cantidad', type: 'quantity' },
            { key: 'expiration_date', label: 'Fecha de vencimiento', type: 'date' },
          ],
        }
      : key === 'customers'
        ? { fields: [{ key: 'name', label: 'Nombre', type: 'text' }, { key: 'email', label: 'Correo', type: 'email' }] }
        : undefined,
};

function setup(over: { run?: Row; items?: Row[]; staging?: Row[]; outcomes?: Row[]; cards?: Row[] } = {}) {
  const prisma = {
    import_runs: delegate([runRow(over.run)]),
    import_decisions: { findMany: jest.fn(async () => over.cards ?? []) },
    import_tables: delegate(tables),
    import_sources: delegate(sources),
    import_run_items: delegate(over.items ?? items()),
    import_staging_rows: delegate(over.staging ?? stagingRows()),
    import_row_outcomes: delegate(over.outcomes ?? []),
  };
  const access = new ImportRunAccessService(prisma as any);
  const service = new ImportReportsService(prisma as any, access, registry as any);
  return { prisma, service };
}

function ctx(userId: number, permissions: string[]): RequestContext {
  return { user_id: userId, store_id: STORE, organization_id: ORG, permissions, is_super_admin: false, is_owner: false };
}

const READ_ALL = ['store:imports:use', 'store:inventory:adjustments:read', 'store:customers:read'];

async function sheetsOf(buffer: Buffer) {
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  return workbook;
}

function rowsOf(workbook: Workbook, name: string): any[][] {
  const sheet = workbook.getWorksheet(name)!;
  const out: any[][] = [];
  sheet.eachRow((row) => out.push((row.values as any[]).slice(1)));
  return out;
}

async function expectHttp(promise: Promise<unknown>, status: number, code: string) {
  const error: any = await promise.then(() => null, (e) => e);
  expect(error).not.toBeNull();
  expect(error.getStatus()).toBe(status);
  expect(JSON.stringify(error.getResponse())).toContain(code);
}

describe('ImportReportsService · «lo importado» (GET store/imports/:public_id/export/imported)', () => {
  it('dentro de la ventana devuelve las filas de import_run_items con row_ref, -5 como número y fórmulas neutralizadas', async () => {
    const { service } = setup();
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW));

    expect(file.filename).toMatch(/^importacion-123-lo-importado_.*\.xlsx$/);
    expect(file.omitted_targets).toEqual([]);
    const workbook = await sheetsOf(file.buffer);
    // apply_order: clientes (1) before inventario (2); no «Aviso» sheet.
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['Clientes', 'Inventario']);

    const inventory = rowsOf(workbook, 'Inventario');
    // Declared fields carry their Spanish label; a column the registry does not declare keeps its key.
    expect(inventory[0]).toEqual(['Ubicación', 'Referencia de fila', 'Acción', 'Estado', 'SKU', 'Cantidad', 'note', 'link']);
    expect(inventory).toHaveLength(3); // header + 2 rows; the item without normalized_row and the other run are left out
    expect(inventory[1].slice(0, 7)).toEqual(['inventario-****.xlsx · Ajustes · fila 2', '90:s1:2', 'Stock fijado', 'Vigente', 'A-1', -5, "'=1+1"]);
    // A staged string is never re-parsed: '-5' stays the text '-5' (u2-05 writes the typed value).
    expect(inventory[2]).toEqual(['inventario-****.xlsx · Ajustes · fila 3', '90:s1:3', 'Stock fijado', 'Vigente', 'B-2', '-5', "'@SUM(A1)", `'=HYPERLINK("http://x")`]);

    const sheet = workbook.getWorksheet('Inventario')!;
    expect(sheet.getCell('F2').type).toBe(ValueType.Number);
    expect(sheet.getCell('F3').type).toBe(ValueType.String);
    expect(sheet.getCell('G2').type).toBe(ValueType.String);

    expect(rowsOf(workbook, 'Clientes')[1]).toEqual(['clientes.xlsx · Hoja1 · fila 2', '91:s1:2', 'Creado', 'Vigente', 'Ana', 'ana@x.co']);
  });

  it('lo que el importador escribe para sí («__measure») no es una columna del archivo (u5-55)', async () => {
    const data = { sku: 'Q-1', quantity: '12.375', __stated_units: { quantity: 'kg' }, __measure: { unit: 'kg', stock_unit: 'g' }, __reactivate: true };
    const { service } = setup({
      items: [{ id: 1n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:2', action: 'created', revert_status: 'pending', normalized_row: [{ row_ref: '90:s1:2', data }] }],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW));
    const [headers, row] = rowsOf(await sheetsOf(file.buffer), 'Inventario');
    expect(headers).toEqual(['Ubicación', 'Referencia de fila', 'Acción', 'Estado', 'SKU', 'Cantidad']);
    expect(row.slice(4)).toEqual(['Q-1', '12.375']);
  });

  it('las filas deshechas (revert_status) se marcan «Deshecho» o «Deshecho en parte»', async () => {
    const row = (id: bigint, ref: string, action: string, revert_status: string): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: ref, action, revert_status,
      normalized_row: { row_ref: ref, data: { sku: `S-${String(id)}` } },
    });
    const { service } = setup({
      items: [
        row(1n, '90:s1:2', 'created', 'reverted'),
        row(2n, '90:s1:2', 'stock_set', 'reverted'),
        row(3n, '90:s1:3', 'created', 'reverted'),
        row(4n, '90:s1:3', 'stock_set', 'blocked'),
        row(5n, '90:s1:4', 'stock_set', 'pending'),
      ],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW));
    const inventory = rowsOf(await sheetsOf(file.buffer), 'Inventario');
    expect(inventory.slice(1).map((r) => [r[1], r[2], r[3]])).toEqual([
      ['90:s1:2', 'Creado, Stock fijado', 'Deshecho'],
      ['90:s1:3', 'Creado, Stock fijado', 'Deshecho en parte'],
      ['90:s1:4', 'Stock fijado', 'Vigente'],
    ]);
  });

  it('una fecha del normalizador (ISO en JSONB) sale como fecha solo en un campo de tipo date', async () => {
    const { service } = setup({
      items: [
        {
          id: 1n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:2', action: 'stock_set', revert_status: 'pending',
          normalized_row: { row_ref: '90:s1:2', data: { sku: '2026-12-31', expiration_date: '2026-12-31' } },
        },
      ],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW));
    const sheet = (await sheetsOf(file.buffer)).getWorksheet('Inventario')!;
    expect(sheet.getRow(1).getCell(6).value).toBe('Fecha de vencimiento');
    expect(sheet.getCell('E2').type).toBe(ValueType.String);
    expect(sheet.getCell('E2').value).toBe('2026-12-31');
    expect(sheet.getCell('F2').type).toBe(ValueType.Date);
    expect((sheet.getCell('F2').value as Date).toISOString()).toBe('2026-12-31T00:00:00.000Z');
  });

  it('pasado undo_until responde 409 IMPORT_UNDO_WINDOW_CLOSED', async () => {
    const { service, prisma } = setup({ run: { undo_until: new Date('2026-12-14T15:00:00Z') } });
    await expectHttp(
      RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW)),
      409,
      'IMPORT_UNDO_WINDOW_CLOSED',
    );
    expect(prisma.import_run_items.findMany).not.toHaveBeenCalled();
  });

  it('un run que todavía no cargó (sin undo_until) responde 409 IMPORT_RUN_STATE_CONFLICT', async () => {
    const { service } = setup({ run: { status: 'ready', completed_at: null, undo_until: null } });
    await expectHttp(
      RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW)),
      409,
      'IMPORT_RUN_STATE_CONFLICT',
    );
  });

  it('403: sin la lectura de ningún módulo destino no descarga «lo importado»', async () => {
    const { service, prisma } = setup();
    await expectHttp(
      RequestContextService.run(ctx(OTHER, ['store:imports:read']), () => service.imported(PUBLIC_ID, NOW)),
      403,
      'AUTH_PERM_001',
    );
    expect(prisma.import_run_items.findMany).not.toHaveBeenCalled();
  });

  it('con :read pero sin store:customers:read, el archivo no trae la tabla de clientes y lo dice', async () => {
    const { service } = setup();
    const file = await RequestContextService.run(
      ctx(OTHER, ['store:imports:read', 'store:inventory:adjustments:read']),
      () => service.imported(PUBLIC_ID, NOW),
    );
    expect(file.omitted_targets).toEqual(['customers']);
    const workbook = await sheetsOf(file.buffer);
    expect(workbook.worksheets.map((s) => s.name)).toEqual(['Inventario', 'Aviso']);
    expect(JSON.stringify(rowsOf(workbook, 'Inventario'))).not.toContain('Ana');
    expect(rowsOf(workbook, 'Aviso')[1][0]).toContain('Clientes');
  });

  /**
   * QUI-1471 · Como dueño que subió a sus empleados y movió esa hoja a
   * Clientes, quiero que quien no puede ver Nómina tampoco la descargue.
   */
  it('una hoja de empleados movida a Clientes no sale en ninguna descarga sin el permiso de Nómina', async () => {
    const { service } = setup({ cards: [{ table_id: 2n, suggested: { value: 'employees' }, chosen: { value: 'customers' } }] });
    const reads = ['store:imports:read', ...READ_ALL];
    for (const download of [() => service.imported(PUBLIC_ID, NOW), () => service.errors(PUBLIC_ID, NOW)]) {
      const file = await RequestContextService.run(ctx(OTHER, reads), download);
      expect(file.omitted_targets).toEqual(['employees']);
      expect(rowsOf(await sheetsOf(file.buffer), 'Aviso')[1][0]).toContain('Empleados');
      expect((await RequestContextService.run(ctx(OTHER, [...reads, 'store:payroll:employees:read']), download)).omitted_targets).toEqual([]);
      expect((await RequestContextService.run(ctx(AUTHOR, reads), download)).omitted_targets).toEqual([]);
    }
  });

  it('403: otra persona de la tienda con :use y sin :read no descarga ninguno de los dos archivos (§11.1)', async () => {
    const { service, prisma } = setup();
    for (const download of [() => service.imported(PUBLIC_ID, NOW), () => service.errors(PUBLIC_ID, NOW)]) {
      await expectHttp(RequestContextService.run(ctx(OTHER, READ_ALL), download), 403, 'AUTH_PERM_001');
    }
    expect(prisma.import_run_items.findMany).not.toHaveBeenCalled();
    expect(prisma.import_staging_rows.findMany).not.toHaveBeenCalled();
  });

  it('un run de otra tienda o inexistente sigue respondiendo 404 (no confirma que exista)', async () => {
    const { service } = setup({ run: { store_id: STORE + 1 } });
    await expectHttp(
      RequestContextService.run(ctx(OTHER, READ_ALL), () => service.imported(PUBLIC_ID, NOW)),
      404,
      'IMPORT_RUN_NOT_FOUND',
    );
    await expectHttp(
      RequestContextService.run(ctx(OTHER, READ_ALL), () => service.errors('8d1f2c3b-0000-4000-8000-000000000000', NOW)),
      404,
      'IMPORT_RUN_NOT_FOUND',
    );
  });

  it('lee import_run_items por páginas (50.000 filas, D6) sin perder filas', async () => {
    const many: Row[] = [];
    for (let i = 1; i <= IMPORT_REPORT_PAGE_SIZE + 3; i++) {
      many.push({
        id: BigInt(i), run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${i + 1}`, action: 'stock_set',
        normalized_row: { row_ref: `90:s1:${i + 1}`, data: { quantity: i } },
      });
    }
    const { service, prisma } = setup({ items: many });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.imported(PUBLIC_ID, NOW));
    expect(prisma.import_run_items.findMany).toHaveBeenCalledTimes(2);
    const workbook = await sheetsOf(file.buffer);
    expect(rowsOf(workbook, 'Inventario')).toHaveLength(IMPORT_REPORT_PAGE_SIZE + 4);
  });
});

describe('ImportReportsService · «filas con error» (GET store/imports/:public_id/export/errors)', () => {
  it('cada error trae ubicación desde la tabla, row_ref, código IMPORT_* y el valor neutralizado; los avisos no van', async () => {
    const { service } = setup({ run: { status: 'ready', completed_at: null, undo_until: null } });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    expect(file.filename).toMatch(/^importacion-123-errores_.*\.xlsx$/);

    const workbook = await sheetsOf(file.buffer);
    const rows = rowsOf(workbook, 'Filas con error');
    expect(rows[0]).toEqual(['Módulo', 'Ubicación', 'Referencia de fila', 'Columna', 'Valor', 'Código para soporte', 'Detalle', 'Mensaje', 'Sugerencia', 'Estado']);
    expect(rows).toHaveLength(4);
    expect(rows[1].slice(0, 8)).toEqual([
      'Inventario', 'inventario-****.xlsx · Ajustes · fila 5', '77:s1:5', 'SKU', `'=HYPERLINK("http://x")`,
      'IMPORT_ROW_RELATION_MISSING', 'Un dato de la fila no existe en la tienda.', 'No existe ese SKU',
    ]);
    expect(rows[1][9]).toBe('Con error');
    // A code without a text of its own leaves «Detalle» empty: «Mensaje» already says it.
    expect(rows[2].slice(2, 6)).toEqual(['77:s1:5', 'Cantidad', -5, 'IMPORT_ROW_RELATION_MISSING']);
    expect(rows[2][6] ?? null).toBeNull();
    expect(workbook.getWorksheet('Filas con error')!.getCell('E3').type).toBe(ValueType.Number);
    expect(rows[3].slice(0, 6)).toEqual(['Clientes', 'clientes.xlsx · Hoja1 · fila 3', '91:s1:3', 'Correo', "'@SUM(", 'IMPORT_ROW_INVALID']);
    expect(rows[3][9]).toBe('Excluida');
    for (const row of rows.slice(1)) {
      expect(row[2]).toEqual(expect.any(String));
      expect(row[5]).toMatch(/^IMPORT_/);
    }
  });

  it('un asiento que quedó por fuera va con su motivo; una línea en cero no (u3-11, D21)', async () => {
    const skipped = (id: bigint, row_number: number, errors: Row[]): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${row_number}`, row_number, status: 'applied', action: 'skip', excluded: false, data: {}, errors,
    });
    const { service } = setup({
      staging: [
        skipped(1n, 2, [{ code: 'unbalanced', message: 'CE-1: no cuadra', severity: 'warning' }]),
        skipped(2n, 3, [{ code: 'zero_balance', message: 'línea en cero', severity: 'warning' }]),
      ],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const rows = rowsOf(await sheetsOf(file.buffer), 'Filas con error').slice(1);
    expect(rows.map((r) => [r[2], r[6], r[7], r[9]])).toEqual([['90:s1:2', 'El asiento no cuadra: sus débitos y sus créditos son distintos.', 'CE-1: no cuadra', 'Excluida']]);
    expect(rows[0][8]).toBe('Corrige los valores para que sumen lo mismo.');
  });

  it('«Sugerencia» dice qué hacer con cada fila con error; la del módulo va primero (u5-54)', async () => {
    const failed = (id: bigint, errors: Row[], over: Row = {}): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${id}`, row_number: Number(id), status: 'error', excluded: false, data: {}, errors, ...over,
    });
    const issue = { field: 'quantity', code: 'negative_stock', message: 'x', severity: 'error' };
    const { service } = setup({ staging: [failed(2n, [issue]), failed(3n, [{ ...issue, suggestion: 'Escribe 5' }]), failed(4n, [issue], { status: 'excluded', excluded: true })] });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const rows = rowsOf(await sheetsOf(file.buffer), 'Filas con error').slice(1);
    expect(rows.map((r) => r[8] || null)).toEqual(['Escribe 0 o un número mayor.', 'Escribe 5', null]);
  });

  it('un producto creado sin su inventario también va, con su motivo (u6-21)', async () => {
    const created = (id: bigint, row_number: number, errors: Row[]): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${row_number}`, row_number, status: 'applied', excluded: false, data: { sku: `A-${row_number}` }, errors,
    });
    const { service } = setup({
      staging: [
        created(21n, 7, [{ field: 'stock_quantity', code: 'stock_not_loaded', reason: 'variants_without_quantity', message: 'Creado; inventario sin cargar: tiene variantes', severity: 'warning' }]),
        created(22n, 8, [{ field: 'sku', code: 'derived_key', message: 'Se usó el código de barras', severity: 'warning' }]),
      ],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const rows = rowsOf(await sheetsOf(file.buffer), 'Filas con error');
    expect(rows).toHaveLength(2);
    expect([rows[1][2], rows[1][6], rows[1][7], rows[1][9]]).toEqual([
      '90:s1:7',
      'El producto tiene variantes y la cantidad del archivo no dice de cuál es.',
      'Creado; inventario sin cargar: tiene variantes',
      'Creado sin inventario',
    ]);
  });

  it('una fila cargada que dejó algo por revisar también va: el NIT que otro tomó y el impuesto sin aprobar (u6-29)', async () => {
    const loaded = (id: bigint, over: Row): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${id}`, row_number: Number(id), status: 'imported', excluded: false, action: 'update', data: { sku: `S-${id}` }, ...over,
    });
    const nit = { field: 'tax_id', code: 'tax_id_other_supplier', message: 'El NIT ya lo tiene «Molinos»', severity: 'warning' };
    const staging = [
      loaded(21n, { errors: [{ ...nit, stage: 'apply' }] }),
      // «Revisar» showed it: the person already knew.
      loaded(22n, { errors: [nit] }),
      loaded(23n, { errors: [{ field: 'tax_category_names', code: 'tax_not_approved', message: 'El impuesto no cambió: lo aprueba el dueño o el contador', severity: 'warning' }] }),
      loaded(24n, { errors: [{ field: 'stock_quantity', code: 'stock_not_loaded', reason: 'stock_busy', message: 'Se guardó el producto, pero no su inventario', severity: 'warning', stage: 'apply' }] }),
      loaded(25n, { action: 'create', errors: [{ field: 'stock_quantity', code: 'stock_not_loaded', reason: 'stock_no_time', message: 'Se guardó el producto, pero no su inventario', severity: 'warning', stage: 'apply' }] }),
    ];
    const result = (row_number: number, outcome: string): Row => ({ id: BigInt(row_number), run_id: RUN_ID, store_id: STORE, source_id: 90, table_key: 's1', row_number, outcome });
    const outcomes = [21, 22, 23, 24, 25].map((n) => result(n, n === 25 ? 'created' : 'updated'));
    const { service } = setup({ staging, outcomes });
    const { buffer } = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const text = rowsOf(await sheetsOf(buffer), 'Filas con error').slice(1).map((row) => row.map((v) => String(v ?? '')).join(' | '));
    expect(text).toHaveLength(4);
    expect(text[0]).toContain('Molinos');
    expect(text[0]).toMatch(/Cargada con aviso$/);
    expect(text[1]).toContain('El impuesto no cambió: lo aprueba el dueño o el contador');
    expect(text[1]).toMatch(/Cargada con aviso$/);
    expect(text[2]).toMatch(/Ya existía: sin su inventario$/);
    expect(text[3]).toMatch(/Creado sin inventario$/);
    for (const line of text) expect(line).not.toMatch(/stock_busy|stock_no_time|tax_not_approved|tax_id_other_supplier/);

    // Before loading there is nothing loaded with a notice.
    const draft = setup({ staging, outcomes, run: { status: 'ready', undo_until: null, completed_at: null, expires_at: new Date(NOW.getTime() + 86_400_000) } });
    const before = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => draft.service.errors(PUBLIC_ID, NOW));
    const shown = rowsOf(await sheetsOf(before.buffer), 'Filas con error').slice(1).map((row) => row.join(' '));
    expect(shown.join()).not.toContain('Cargada con aviso');
  });

  it('carga parcial: sale con aviso la fila que se cargó y la que quedó igual por su impuesto, no la que faltó ni la que se omitió (u6-29, u2-14)', async () => {
    const issue = { field: 'tax_category_names', code: 'tax_not_approved', message: 'El impuesto no cambió: lo aprueba el dueño o el contador', severity: 'warning' };
    const row = (n: number): Row => ({
      id: BigInt(n), run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${n}`, row_number: n, status: 'warning', excluded: false, action: 'update', data: {}, errors: [issue],
    });
    const result = (row_number: number, outcome: string, over: Row = {}): Row => ({
      id: BigInt(row_number), run_id: RUN_ID, store_id: STORE, source_id: 90, table_key: 's1', row_number, outcome, ...over,
    });
    const { service } = setup({
      run: { status: 'partial' },
      staging: [31, 32, 33, 34, 35].map(row),
      outcomes: [
        result(31, 'updated'), result(32, 'pending'), result(33, 'unchanged'), result(34, 'existing'),
        // The same number in another sheet says nothing of this row.
        result(32, 'updated', { id: 90n, table_key: 's2' }),
      ],
      // Written by hand in «Revisar»: it is not of the file, its item says it was loaded.
      items: [{ id: 1n, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: '90:s1:35', action: 'updated', normalized_row: null }],
    });
    const { buffer } = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const lines = rowsOf(await sheetsOf(buffer), 'Filas con error').slice(1);
    expect(lines.map((line) => [line[2], line[9]])).toEqual([
      ['90:s1:31', 'Cargada con aviso'],
      ['90:s1:33', 'Sin cambios, con aviso'],
      ['90:s1:35', 'Cargada con aviso'],
    ]);
  });

  it('«Detalle» y «Columna» nunca muestran un código ni una clave interna (u5-04a)', async () => {
    const failed = (id: bigint, code: string): Row => ({
      id, run_id: RUN_ID, store_id: STORE, table_id: 1n, row_ref: `90:s1:${id}`, row_number: Number(id), status: 'error', excluded: false, data: { sku: 'A' },
      errors: [{ field: 'sku', code, message: 'Mensaje de la fila', severity: 'error' }],
    });
    const { service } = setup({
      staging: [failed(31n, 'price_invalid'), failed(32n, 'barcode_in_use'), failed(33n, 'IMPORT_ROW_INTERRUPTED'), failed(34n, 'codigo_sin_texto')],
    });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    const rows = rowsOf(await sheetsOf(file.buffer), 'Filas con error').slice(1);
    expect(rows.map((r) => r[6] ?? null)).toEqual([
      'El precio no es un número válido.',
      'El código de barras ya lo usa otro producto de la tienda.',
      'Revisa este registro: la carga se interrumpió mientras se guardaba',
      null,
    ]);
    // The only code of the file is the one of the catalog, in its own column and named as such (u2-08).
    expect(rows.every((r) => /^IMPORT_/.test(r[5]))).toBe(true);
    for (const row of rows) for (const cell of [row[3], row[6], row[7]]) expect(String(cell ?? '')).not.toMatch(/^[a-z]+(_[a-z]+)*$|^IMPORT_/);
  });

  it('sin store:customers:read omite los errores de clientes', async () => {
    const { service } = setup();
    const file = await RequestContextService.run(
      ctx(AUTHOR, ['store:imports:use', 'store:inventory:adjustments:read']),
      () => service.errors(PUBLIC_ID, NOW),
    );
    expect(file.omitted_targets).toEqual(['customers']);
    const rows = rowsOf(await sheetsOf(file.buffer), 'Filas con error');
    expect(rows.slice(1).every((r) => r[0] === 'Inventario')).toBe(true);
  });

  it.each([
    ['vencido', { status: 'expired' }],
    ['descartado', { status: 'cancelled' }],
    ['con expires_at cumplido aún sin barrer', { status: 'ready', expires_at: new Date('2026-12-14T14:59:59Z') }],
  ])('un borrador %s ya no descarga sus filas con error (409 IMPORT_RUN_STATE_CONFLICT)', async (_label, run) => {
    const { service, prisma } = setup({ run: { completed_at: null, undo_until: null, ...run } });
    await expectHttp(
      RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW)),
      409,
      'IMPORT_RUN_STATE_CONFLICT',
    );
    expect(prisma.import_staging_rows.findMany).not.toHaveBeenCalled();
  });

  it('un borrador vigente (expires_at futuro) sí descarga sus filas con error', async () => {
    const { service } = setup({ run: { status: 'needs_input', completed_at: null, undo_until: null, expires_at: new Date('2026-12-16T00:00:00Z') } });
    const file = await RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW));
    expect(rowsOf(await sheetsOf(file.buffer), 'Filas con error')).toHaveLength(4);
  });

  it('pasados los 7 días (undo_until) responde 409 IMPORT_UNDO_WINDOW_CLOSED', async () => {
    const { service } = setup({ run: { undo_until: new Date('2026-12-01T00:00:00Z') } });
    await expectHttp(
      RequestContextService.run(ctx(AUTHOR, READ_ALL), () => service.errors(PUBLIC_ID, NOW)),
      409,
      'IMPORT_UNDO_WINDOW_CLOSED',
    );
  });
});

describe('ImportReportsController', () => {
  it('envía el XLSX como adjunto (las tablas omitidas van en la hoja «Aviso», sin cabecera propia)', async () => {
    const reports = {
      imported: jest.fn(async () => ({ buffer: Buffer.from('x'), filename: 'importacion-1_2026-12-14.xlsx', omitted_targets: ['customers'] })),
      errors: jest.fn(async () => ({ buffer: Buffer.from('y'), filename: 'importacion-1-errores_2026-12-14.xlsx', omitted_targets: [] })),
    };
    const controller = new ImportReportsController(reports as any);
    const headers: Record<string, unknown> = {};
    const res: any = {
      setHeader: jest.fn((k: string, v: unknown) => (headers[k] = v)),
      set: jest.fn((h: Record<string, unknown>) => Object.assign(headers, h)),
      end: jest.fn(),
    };
    await controller.imported(PUBLIC_ID, res);
    expect(Object.keys(headers)).not.toContain('X-Import-Omitted-Tables');
    expect(String(headers['Content-Disposition'])).toContain('importacion-1_2026-12-14.xlsx');
    expect(res.end).toHaveBeenCalledWith(Buffer.from('x'));

    const res2: any = { setHeader: jest.fn(), set: jest.fn(), end: jest.fn() };
    await controller.errors(PUBLIC_ID, res2);
    expect(res2.end).toHaveBeenCalledWith(Buffer.from('y'));
  });
});

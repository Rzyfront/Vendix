import { readFileSync } from 'fs';
import { join } from 'path';
import { CustomersImportTargetAdapter } from '../../adapters/party/customers-import-target.adapter';
import { MembershipsImportTargetAdapter } from '../../adapters/party/memberships-import-target.adapter';
import { CustomersImportTarget, MembershipsImportTarget, SuppliersImportTarget } from '../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../adapters/products-import-target.adapter';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { TabularExtractorRegistry } from '../../extract/tabular/tabular-extractors';
import type { NormalizedTable } from '../../normalize/normalize.types';
import { TableNormalizer, type TableNormalizerSession } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import type { CascadeRunInput, CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { stockHistoryKind } from './rule-level';
import { RegistryCascadeTargetCatalog } from './target-catalog';

/**
 * u5-54 · no preguntar lo obvio (R1, R5).
 *
 * Como dueño que sube el libro de su negocio, quiero que Vendix reconozca mis
 * clientes por su cédula y su celular, y que lea el título escrito encima de
 * cada lista, para responder solo lo que de verdad es dudoso.
 */
const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;

/** `all`: also the members, as when their module is on. */
function service(all = false): ImportCascadeService {
  const registry = new ImportTargetRegistry();
  registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
  registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
  registry.register(new MembershipsImportTarget(new MembershipsImportTargetAdapter(inner('memberships'), {} as never)));
  registry.register(new ProductsImportTargetAdapter(inner('products'), {} as never, {} as never, {} as never));
  return new ImportCascadeService(new RegistryCascadeTargetCatalog(registry), {} as never, {} as never, undefined, undefined, all ? {} : IMPORT_DEFERRED_KINDS);
}
const today = service();
const everything = service(true);
const RUN = { run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, today: '2026-12-29', ai_disabled: true };

const inputOf = (sheet: string, table: NormalizedTable): CascadeTableInput => ({
  table_id: table.table_key, source_id: 1, table_key: table.table_key, locator: table.locator, sheet_name: sheet, format: 'sheet', table,
  ...(table.title ? { title: table.title } : {}),
});

/** The workbook as the analysis reads it: its extractor, chunk by chunk, and the normalizer. */
async function readWorkbook(path: string): Promise<CascadeTableInput[]> {
  const buffer = readFileSync(path);
  const meta = { source_id: 1, file_name: 'negocio-completo.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', format: 'sheet' as const, size_bytes: buffer.length };
  const normalizer = new TableNormalizer({ today: '2026-12-29' });
  const sessions = new Map<string, TableNormalizerSession>();
  const tables: CascadeTableInput[] = [];
  for await (const chunk of new TabularExtractorRegistry().pick(meta)!.extract({ ...meta, buffer }, { store_id: 1, locale: 'es-CO' })) {
    const session = sessions.get(chunk.table_key) ?? normalizer.session({ table_key: chunk.table_key, locator: chunk.locator, text_rendering: 'sheetjs' });
    sessions.set(chunk.table_key, session);
    const batches = session.push(chunk.rows, chunk.first_row_number, chunk.headers);
    if (!chunk.done) continue;
    const end = session.finish();
    for (const table of end.tables) {
      const rows = [...batches, ...end.batches].filter((b) => b.table_key === table.table_key).flatMap((b) => b.rows);
      tables.push(inputOf(chunk.locator.split(' · ').pop()!, { ...table, rows }));
    }
  }
  return tables;
}

const asks = (table: CascadeTableResult, kind = 'target') => table.decisions.some((d) => d.kind === kind && d.status === 'open');
const kindOf = (table: CascadeTableResult) => table.target.key ?? table.deferred_kind ?? table.unsupported_kind ?? null;

/** Rows as they are written; a title is a row of one cell. */
async function classify(sheet: string, rows: string[][], extra: Partial<CascadeRunInput> = {}, using = today): Promise<CascadeTableResult[]> {
  const tables = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: sheet, rows });
  return (await using.classify({ ...RUN, tables: tables.map((t) => inputOf(sheet, t)), ...extra })).tables;
}
const first = async (...args: Parameters<typeof classify>) => {
  const [table] = await classify(...args);
  return { key: kindOf(table), asks: asks(table) };
};
const CUSTOMERS = { key: 'customers', asks: false };
const SUPPLIERS = { key: 'suppliers', asks: false };
const ASKED = { key: null, asks: true };

const VALUES: [RegExp, [string, string]][] = [
  [/raz[oó]n/i, ['Granos Andinos SAS', 'Lácteos del Sur LTDA']],
  [/^(nombre|cliente|titular)/i, ['Ana Prueba', 'Luis Prueba']],
  [/apellido/i, ['Prueba', 'Ensayo']],
  [/nit/i, ['900123456', '901234567']],
  [/c[eé]dula|^c\.?c\.?$|documento|identificaci/i, ['1090000900', '52123456']],
  [/celular|tel[eé]fono/i, ['3005550090', '3005550091']],
  [/correo/i, ['ana@correo.test', 'luis@correo.test']],
  [/direcci/i, ['Calle 1 # 2-3', 'Carrera 4 # 5-6']],
  [/fecha/i, ['2026-01-10', '2026-02-11']],
  [/salario|precio|cuota/i, ['1500000', '1600000']],
];
const list = (headers: string): string[][] => {
  const names = headers.split(', ');
  return [names, ...[0, 1].map((i) => names.map((h) => VALUES.find(([re]) => re.test(h))?.[1][i] ?? `${h} ${i + 1}`))];
};

describe('negocio-completo.xlsx, el archivo de Rafael (u5-54)', () => {
  let input: CascadeTableInput[];
  let tables: CascadeTableResult[];
  beforeAll(async () => {
    input = await readWorkbook(join(__dirname, 'testing', 'negocio-completo.xlsx'));
    tables = (await today.classify({ ...RUN, tables: input })).tables;
  });

  it('reconoce las 10 tablas sin preguntar qué datos tienen', () => {
    expect(tables.map((t, i) => [input[i].locator, kindOf(t), asks(t)])).toEqual([
      ['Productos', 'products', false],
      ['Hoja2', 'customers', false],
      ['Proveedores', 'suppliers', false],
      ['Ventas 2026', 'historical_sales', false],
      ['Gastos', 'expenses', false],
      ['Asientos', 'journal_entries', false],
      ['PUC', 'chart_of_accounts', false],
      ['Cartera', 'receivables_opening', false],
      ['tabla 1 de Todo junto', 'products', false],
      ['tabla 2 de Todo junto', 'customers', false],
    ]);
  });

  it('ninguna columna abre pregunta de unidad', () => {
    expect(tables.flatMap((t) => t.decisions.filter((d) => d.kind === 'format' && d.status === 'open'))).toEqual([]);
  });
});

describe('clientes por su documento (u5-54)', () => {
  it.each([
    'Nombre completo, Cédula, Celular, Correo, Dirección',
    'Nombre, Cédula, Celular',
    'Nombre, C.C., Correo',
    'Nombre, Identificación, Dirección',
    'Nombre, Documento, Teléfono',
    'Nombres, Apellidos, Número de documento, Celular',
    'Nombre, Tipo de documento, Documento, Teléfono, Ciudad',
    'Nombre, Cédula, Teléfono, Celular, Notas',
  ])('%s → Clientes, sin preguntar', async (headers) => {
    for (const sheet of ['Hoja1', 'Base 2026']) expect(await first(sheet, list(headers))).toEqual(CUSTOMERS);
    expect(await first('Hoja1', list(headers), {}, everything)).toEqual(CUSTOMERS);
  });

  it.each([
    ['documento sin cómo ubicarla', 'Nombre, Cédula'],
    ['NIT', 'Nombre, NIT, Celular'],
    ['cédula o NIT', 'Nombre, Cédula o NIT, Celular'],
    ['condiciones de pago', 'Nombre, Cédula, Celular, Condiciones de pago'],
    ['banco', 'Nombre, Cédula, Celular, Banco, Número de cuenta'],
    ['persona de contacto', 'Nombre, Cédula, Teléfono, Persona de contacto'],
    ['días de entrega', 'Nombre, Cédula, Celular, Días de entrega'],
    ['cargo', 'Nombre, Cédula, Celular, Cargo'],
    ['EPS', 'Nombre, Cédula, Celular, EPS'],
    ['ARL', 'Nombre, Cédula, Celular, Correo, ARL'],
    ['fecha de ingreso', 'Nombre, Cédula, Celular, Fecha de ingreso'],
    ['tipo de contrato', 'Nombre, Cédula, Celular, Tipo de contrato'],
    ['plan', 'Nombre, Cédula, Celular, Plan'],
  ])('%s → nunca Clientes sin preguntar', async (_what, headers) => {
    for (const using of [today, everything]) expect((await first('Hoja1', list(headers), {}, using)).key).not.toBe('customers');
  });

  it.each(['Empleados', 'Personal', 'Vendedores', 'Socios', 'Afiliados gimnasio', 'Contactos', 'Estudiantes', 'Proveedores', 'Terceros', 'Clientes y proveedores'])(
    'la hoja «%s» habla de otras personas → no va sola a Clientes',
    async (sheet) => {
      for (const using of [today, everything]) expect((await first(sheet, list('Nombre, Cédula, Celular'), {}, using)).key).not.toBe('customers');
    },
  );

  it('una lista de contactos, de socios o de empleados sin documento → pregunta; con un nombre que no dice nada, como antes', async () => {
    for (const using of [today, everything]) {
      for (const sheet of ['Contactos', 'Socios', 'Empleados', 'Vendedores']) expect(await first(sheet, list('Nombre, Celular, Correo'), {}, using)).toEqual(ASKED);
      expect(await first('Hoja1', [['CONTACTOS'], ...list('Nombre, Teléfono, Dirección')], {}, using)).toEqual(ASKED);
      expect(await first('Clientes', list('Nombre, Celular, Correo'), {}, using)).toEqual(CUSTOMERS);
      expect(await first('Contactos de clientes', list('Nombre, Celular, Correo'), {}, using)).toEqual(CUSTOMERS);
      expect(await first('Hoja1', list('Nombre, Celular, Correo'), {}, using)).toEqual(CUSTOMERS);
    }
  });

  it('proveedores personas naturales: el nombre de la hoja, una columna o su código', async () => {
    expect(await first('Proveedores', list('Nombre, Cédula, Celular'))).toEqual(SUPPLIERS);
    expect(await first('Hoja1', list('Nombre proveedor, Cédula, Celular'))).toEqual(SUPPLIERS);
    expect(await first('Hoja1', list('Código proveedor, Nombre, Cédula, Celular'))).toEqual(SUPPLIERS);
  });

  it('una empresa en la lista, por su NIT o por su nombre → pregunta', async () => {
    const headers = ['Nombre', 'Documento', 'Teléfono'];
    expect(await first('Hoja1', [headers, ['Ana Prueba', '1090000900', '3005550090'], ['Granos Andinos', '900.123.456-7', '3005550091']])).toEqual(ASKED);
    expect(await first('Hoja1', [headers, ['Ana Prueba', '1090000900', '3005550090'], ['Granos Andinos S.A.S.', '52123456', '3005550091']])).toEqual(ASKED);
  });

  it('abierta desde Proveedores, sigue siendo de proveedores', async () => {
    expect(await first('Hoja1', list('Nombre, Cédula, Celular'), { context_hint: 'suppliers' })).toEqual(SUPPLIERS);
  });

  it('empleados con salario siguen en su módulo', async () => {
    const headers = 'Nombre completo, Cédula, Cargo, Salario, Celular';
    expect(await first('Hoja1', list(headers))).toEqual({ key: 'employees', asks: false });
    expect(await first('Hoja1', [['CLIENTES'], ...list(headers)])).toEqual({ key: 'employees', asks: false });
  });
});

describe('el título escrito encima de la tabla (u5-54)', () => {
  const NIT = list('Nombre, NIT, Teléfono');

  it('vale como el nombre de la hoja', async () => {
    expect(await first('Hoja1', NIT)).toEqual(ASKED);
    expect(await first('Hoja1', [['CLIENTES'], ...NIT])).toEqual(CUSTOMERS);
    expect(await first('Hoja1', [['LISTADO DE PROVEEDORES'], [], ...NIT])).toEqual(SUPPLIERS);
    expect(await first('Hoja1', [['Ferretería Prueba'], ['Clientes'], ['Generado el 2 de enero de 2026'], ...NIT])).toEqual(CUSTOMERS);
  });

  it('es de su tabla, no de la siguiente', async () => {
    const tables = await classify('Todo', [['CLIENTES'], ...NIT, [], ['PROVEEDORES'], ...NIT.map((row) => [...row, row[0] === 'Nombre' ? 'Correo' : 'a@correo.test'])]);
    expect(tables.map(kindOf)).toEqual(['customers', 'suppliers']);
  });

  it('el nombre de la hoja y el título se contradicen → pregunta', async () => {
    expect(await first('Clientes', [['PROVEEDORES'], ...NIT])).toEqual(ASKED);
    expect(await first('Proveedores', [['CLIENTES'], ...NIT])).toEqual(ASKED);
    expect(await first('Clientes', [['PROVEEDORES'], ...list('Nombre, Cédula, Celular')])).toEqual(ASKED);
  });

  it('un título que no dice nada no le quita su fuerza al nombre de la hoja', async () => {
    expect(await first('Clientes', [['Ferretería Prueba'], ...NIT])).toEqual(CUSTOMERS);
    expect(await first('Proveedores', [['Reporte de terceros'], ...NIT])).toEqual(SUPPLIERS);
  });

  it('de otras personas: no va sola a Clientes', async () => {
    for (const title of ['EMPLEADOS', 'SOCIOS', 'PROVEEDORES'])
      expect((await first('Hoja1', [[title], ...list('Nombre, Cédula, Celular')])).key).not.toBe('customers');
  });

  it('nunca gana a columnas que digan otra cosa', async () => {
    const products = [['Nombre', 'SKU', 'Precio'], ['Mesa', 'REV-1', '90000'], ['Silla', 'REV-2', '45000']];
    expect(await first('Hoja1', [['CLIENTES'], ...products])).toEqual({ key: 'products', asks: false });
    expect(await first('Hoja1', [['CLIENTES'], ...list('Nombre proveedor, NIT, Teléfono')])).toEqual(ASKED);
    expect(await first('Hoja1', [['LISTA DE PRODUCTOS'], ...list('Nombre, Cédula, Celular')])).toEqual(CUSTOMERS);
  });

  it('no le quita el candado a un historial ni archiva sola una tabla', async () => {
    const sales = [['Fecha', 'Factura', 'Cliente', 'Subtotal', 'IVA', 'Total'], ['2026-01-02', 'FV-1', 'Ana', '100', '19', '119'], ['2026-01-03', 'FV-2', 'Luis', '200', '38', '238']];
    const kardex = [['SKU', 'Producto', 'Entradas', 'Salidas', 'Saldo'], ['A1', 'Café', '10', '2', '8'], ['A2', 'Té', '5', '1', '4']];
    for (const title of ['CLIENTES', 'LISTA DE PRODUCTOS']) {
      expect(await first('Hoja1', [[title], ...sales])).toEqual({ key: 'historical_sales', asks: false });
      expect(await first('Hoja1', [[title], ...kardex])).toEqual({ key: 'inventory_movements', asks: false });
      const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: 'Hoja1', rows: [[title], ...kardex] });
      expect(stockHistoryKind(inputOf('Hoja1', table), { catalog: new RegistryCascadeTargetCatalog().list(), deferredKinds: IMPORT_DEFERRED_KINDS } as never)).toBe('inventory_movements');
    }
    const products = [['Producto', 'Cantidad', 'Precio'], ['Mesa', '3', '90000'], ['Silla', '2', '45000']];
    expect((await classify('Hoja1', [['VENTAS DE ENERO'], ...products]))[0].status).toBe('classified');
  });

  it('un título de anticipos a empleados pide el permiso de nómina, aunque no cambie el módulo', async () => {
    const [table] = await classify('Hoja1', [['ANTICIPOS A EMPLEADOS'], ['Nombre', 'Observación'], ['Ana', 'Enero'], ['Luis', 'Febrero']]);
    expect(table.is_payroll === true || table.unsupported_kind === 'employee_advances').toBe(true);
  });
});

describe('la unidad del nombre es la presentación (u5-54)', () => {
  const formats = async (rows: string[][]) =>
    (await classify('Productos', rows))[0].decisions.filter((d) => d.kind === 'format').map((d) => d.column);
  const row = (name: string, i: number) => [`SKU-${i}`, name, '12000'];
  const NAMES = ['Café molido 500 g', 'Gaseosa 1,5 L', 'Arroz 1 kg'];

  it.each(['Nombre', 'Producto', 'Descripción', 'Artículo'])('«%s» queda como viene y no pregunta', async (header) => {
    expect(await formats([['SKU', header, 'Precio'], ...NAMES.map(row)])).toEqual([]);
  });

  it.each(['Contenido', 'Contenido del producto', 'Empaque'])('«%s», escrita con su unidad, sí pregunta', async (header) => {
    expect(await formats([['SKU', 'Nombre', 'Precio', header], ...['Bolsa 500 g', 'Bolsa 250 g', 'Caja 100 g'].map((v, i) => [`SKU-${i}`, `Café ${i}`, '12000', v])])).toEqual([header]);
  });

  it('cantidad y peso siguen preguntando cómo se leen sus decimales', async () => {
    for (const header of ['Peso', 'Cantidad'])
      expect(await formats([['SKU', 'Nombre', 'Precio', header], ...['1,5 kg', '2,500 kg', '3,25 kg'].map((v, i) => [`SKU-${i}`, NAMES[i], '12000', v])])).toEqual([header]);
  });
});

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
import { MappingCacheService } from '../mapping-cache.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import type { CascadeRunInput, CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { stockHistoryKind } from './rule-level';
import { RowsBeyondSample } from './signatures';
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
function service(all = false, cache?: MappingCacheService): ImportCascadeService {
  const registry = new ImportTargetRegistry();
  registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
  registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
  registry.register(new MembershipsImportTarget(new MembershipsImportTargetAdapter(inner('memberships'), {} as never)));
  registry.register(new ProductsImportTargetAdapter(inner('products'), {} as never, {} as never, {} as never));
  return new ImportCascadeService(new RegistryCascadeTargetCatalog(registry), {} as never, {} as never, cache, undefined, all ? {} : IMPORT_DEFERRED_KINDS);
}
const today = service();
const everything = service(true);
const RUN = { run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, today: '2026-12-29', ai_disabled: true };

const inputOf = (sheet: string, table: NormalizedTable): CascadeTableInput => ({
  table_id: table.table_key, source_id: 1, table_key: table.table_key, locator: table.locator, sheet_name: sheet, format: 'sheet', table,
  ...(table.titles ? { titles: table.titles } : {}),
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
  [/^tipo de doc/i, ['CC', 'CE']],
  [/^estado$/i, ['Activo', 'Inactivo']],
  [/g[eé]nero/i, ['F', 'Masculino']],
  [/^autoriza/i, ['Sí', 'No']],
  [/postal/i, ['110111', '050021']],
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
const list = (headers: string, own: Record<string, [string, string]> = {}): string[][] => {
  const names = headers.split(', ');
  return [names, ...[0, 1].map((i) => names.map((h) => own[h]?.[i] ?? VALUES.find(([re]) => re.test(h))?.[1][i] ?? `${h} ${i + 1}`))];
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
    'Nombre, Cédula, Celular, Dir.',
    'Nombre, Cédula, Celular, Fecha nac.',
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

/** Las tablas de la revisión 1: todas preguntaban antes de la unidad. */
describe('en la duda se pregunta: un nombre o una columna que nadie conoce (u5-54)', () => {
  const PEOPLE = list('Nombre, Cédula, Celular');
  const notCustomers = async (sheet: string, rows: string[][]) => {
    for (const using of [today, everything]) expect((await first(sheet, rows, {}, using)).key).not.toBe('customers');
  };

  it.each([
    ...['Equipo de trabajo', 'Equipo', 'Staff', 'Payroll', 'Operarios', 'Domiciliarios', 'Técnicos', 'Barberos', 'Cocina', 'Cocineros', 'Planta', 'Turnos', 'Turnos enero'],
    ...['Administradores', 'Administrativos', 'Auxiliares', 'Ayudantes', 'Mensajeros', 'Estilistas', 'Instructores', 'Recursos humanos', 'RRHH'],
    ...['Distribuidores', 'Fabricantes', 'Mayoristas', 'Transportadores', 'Productores', 'Artesanos', 'Proveedoras', 'Prov.', 'Aliados'],
    ...['Visitantes', 'Inquilinos', 'Arrendatarios', 'Accionistas', 'Inversionistas', 'Jugadores'],
    ...['Empleados Acme SAS', 'Ferretería Prueba - Empleados'],
  ])('«%s», en la hoja o en el título → no va sola a Clientes', async (name) => {
    await notCustomers(name, PEOPLE);
    await notCustomers('Hoja1', [[name], ...PEOPLE]);
  });

  it.each([
    ...['Rol, Comisión', 'Rol', 'Oficio, Jefe inmediato', 'Oficio', 'Días de vacaciones, Seguridad social', 'Sucursal, Horario', 'Sede, Horario', 'Fecha de retiro', 'Dotación'],
    ...['Quincena', 'Ocupación', 'Función', 'Jefe', 'Supervisor', 'Honorarios', 'Horas', 'Horario', 'RH', 'Fondo', 'Talla uniforme', 'Placa', 'Departamento'],
    ...['Productos que vende', 'Producto que vende', 'Qué suministra', 'Mercancía', 'Insumo', 'Servicio que presta', 'Contacto'],
  ])('Nombre, Cédula, Celular y «%s» → no va sola a Clientes', (more) => notCustomers('Hoja1', list(`Nombre, Cédula, Celular, ${more}`)));

  it.each([
    ...['Ciudad, Departamento', 'Barrio, Municipio, País', 'Fecha de nacimiento', 'Cumpleaños, Género', 'Observaciones', 'Correo electrónico', 'E-mail', 'WhatsApp', 'Teléfono fijo'],
    ...['Fecha de registro, Estado', 'Código postal', 'Correo personal', 'Teléfono de contacto', 'Lugar de expedición', 'Autoriza tratamiento de datos'],
  ])('Nombre, Cédula, Celular y «%s» → Clientes, sin preguntar', async (more) => {
    expect(await first('Hoja1', list(`Nombre, Cédula, Celular, ${more}`))).toEqual(CUSTOMERS);
  });

  it.each(['Hoja 3', 'Sheet1', 'Datos', 'Listado general', 'Base de datos', 'Diciembre de 2026', 'Todo junto', 'Página 1', 'tabla 2'])(
    '«%s» no dice quiénes son → Clientes, sin preguntar',
    async (name) => {
      expect(await first(name, PEOPLE)).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [[name], ...PEOPLE])).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [[name], ...list('Nombre, Celular, Correo')])).toEqual(CUSTOMERS);
    },
  );

  it('el nombre del negocio encima: con documento pregunta, porque nadie sabe si dice quiénes son; sin él, como antes', async () => {
    for (const title of ['Ferretería Prueba', 'DISTRIBUIDORA DE LICORES EL SOCIO']) {
      expect(await first('Hoja1', [[title], ...PEOPLE])).toEqual(ASKED);
      expect(await first('Hoja1', [[title], ['CLIENTES'], ...PEOPLE])).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [[title], ...list('Nombre, Celular, Correo')])).toEqual(CUSTOMERS);
    }
  });

  it('una hoja «Clientes» sigue siendo de clientes con cualquier columna o renglón encima', async () => {
    expect(await first('Clientes', [['El Rincón de Ana'], ...PEOPLE])).toEqual(CUSTOMERS);
    expect(await first('Clientes', list('Nombre, Cédula, Celular, Vendedor'))).toEqual(CUSTOMERS);
  });

  it('una columna sin nombre y vacía es el ancho de la hoja; con datos, es una duda', async () => {
    const wide = (last: string) => [['Nombre', 'Cédula', 'Celular', ''], ['Ana Prueba', '1090000900', '3005550090', last], ['Luis Prueba', '52123456', '3005550091', last]];
    expect(await first('Hoja1', wide(''))).toEqual(CUSTOMERS);
    expect(await first('Hoja1', wide('Cajero'))).toEqual(ASKED);
  });

  it('una empresa después de la muestra también es una duda', async () => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: 'Hoja1', rows: PEOPLE });
    const read = async (extra: Partial<CascadeTableInput>) => (await today.classify({ ...RUN, tables: [{ ...inputOf('Hoja1', table), ...extra }] })).tables[0];
    expect(kindOf(await read({}))).toBe('customers');
    expect(asks(await read({ others_beyond_sample: true }))).toBe(true);
    const seen = (...rows: string[][]) => {
      const beyond = new RowsBeyondSample('Hoja1', '2026-12-29');
      for (const row of rows) beyond.add(table.columns, row.map((raw) => ({ raw })));
      return beyond.others;
    };
    expect(seen(['Ana', '1090000901', '3005550092'], ['Luis', '52123457', '3005550093'])).toBe(false);
    expect(seen(['Ana', '1090000901', '3005550092'], ['Granos', '900.123.456-7', '3005550093'])).toBe(true);
    expect(seen(['Ana', '1090000901', '3005550092'], ['Granos Andinos SAS', '52123457', '3005550093'])).toBe(true);
  });
});

it('lo que lee el normalizador trae sus columnas: la empresa de la última fila se ve (QUI-1469)', () => {
  const session = new TableNormalizer({ today: '2026-12-29' }).session({ table_key: 's1', locator: 'Hoja1' });
  const people = Array.from({ length: 300 }, (_x, i) => [`Ana ${i}`, String(1090000000 + i), '3005550090']);
  const batches = [...session.push([['Nombre', 'Cédula', 'Celular'], ...people, ['Granos Andinos SAS', '52123456', '3005550091']], 1), ...session.finish().batches];
  const beyond = new RowsBeyondSample('Hoja1', '2026-12-29');
  for (const batch of batches) for (const row of batch.rows) beyond.add(batch.columns, row.cells);
  expect(batches.flatMap((b) => b.rows)).toHaveLength(301);
  expect(beyond.others).toBe(true);
});

/** Revisión 2: el encabezado calla, pero la celda, el archivo o la pantalla lo dicen. */
describe('lo que dicen las celdas, el archivo y la pantalla (u5-54)', () => {
  const BASE = 'Nombre, Cédula, Celular';
  const everywhere = async (rows: string[][], extra: Partial<CascadeRunInput> = {}) => {
    for (const using of [today, everything]) for (const sheet of ['Hoja1', 'Listado general']) expect((await first(sheet, rows, extra, using)).key).not.toBe('customers');
  };

  it.each<[string, [string, string]]>([
    ['Tipo', ['Proveedor', 'Proveedor']],
    ['Tipo', ['Cliente', 'Proveedor']],
    ['Tipo', ['Empleado', 'Empleado']],
    ['Tipo', ['Operario', 'Cajero']],
    ['Tipo', ['Aliado', 'Cliente']],
    ['Tipo persona', ['Proveedor', 'Proveedor']],
    ['Tipo de persona', ['Empleado', 'Contratista']],
    ['Tipo de persona', ['Natural', 'Jurídica']],
    ['Tipo de documento', ['NIT', 'CC']],
    ['Estado', ['Contratado', 'Retirado']],
    ['Registro', ['Proveedor', 'Proveedor']],
    ['Dato', ['Mesero', 'Cajera']],
    ['Otro', ['Empleado', 'Cliente']],
    ['Observaciones', ['Cajera', 'Mesero']],
    ['Notas', ['Proveedor de quesos', 'Paga a tiempo']],
  ])('columna «%s» con %j → no va sola a Clientes', async (column, values) => {
    await everywhere(list(`${BASE}, ${column}`, { [column]: values }));
    await everywhere(list(`Nombre, Identificación, Teléfono, Dirección, Correo, ${column}`, { [column]: values }));
  });

  it.each<[string, [string, string]]>([
    ['Tipo', ['Cliente', 'Cliente frecuente']],
    ['Tipo de persona', ['Natural', 'Persona natural']],
    ['Tipo de documento', ['Cédula de ciudadanía', 'C.E.']],
    ['Tipo de documento', ['TI', 'Pasaporte']],
    ['Estado', ['Activo', 'INACTIVO']],
    ['Estado', ['', 'Activo']],
    ['Estado civil', ['Soltera', 'Unión libre']],
    ['Edad', ['35', '41 años']],
    ['Registro', ['2026-01-10', '2026-02-11']],
    ['Notas', ['Llamar por la tarde', 'Prefiere WhatsApp']],
    ['Lugar de expedición', ['Bogotá', 'Cali']],
    ['Acepta comunicaciones', ['Sí', 'No']],
    ['Teléfono 2', ['6015550090', '']],
  ])('columna «%s» con %j → Clientes, sin preguntar', async (column, values) => {
    expect(await first('Hoja1', list(`${BASE}, ${column}`, { [column]: values }))).toEqual(CUSTOMERS);
  });

  it('un proveedor o un empleado después de la muestra también es una duda', () => {
    const others = (header: string, ...cells: string[]) => {
      const beyond = new RowsBeyondSample('Hoja1', '2026-12-29');
      for (const cell of cells) beyond.add([{ header: 'Nombre' }, { header: 'Cédula' }, { header }], [{ raw: 'Ana' }, { raw: '1090000901' }, { raw: cell }]);
      return beyond.others;
    };
    expect(others('Tipo', 'Cliente', 'Proveedor')).toBe(true);
    expect(others('Tipo de documento', 'CC', 'NIT')).toBe(true);
    expect(others('Notas', 'Paga a tiempo', 'Cajera')).toBe(true);
    expect(others('Tipo', 'Cliente', 'Cliente')).toBe(false);
  });

  const inFile = async (files: string[], sheet: string, rows: string[][]) => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: sheet, rows });
    const [read] = (await today.classify({ ...RUN, tables: [{ ...inputOf(sheet, table), file_names: files }] })).tables;
    return { key: kindOf(read), asks: asks(read) };
  };

  it.each([
    ['ferreteria-el-tornillo.csv', ['ferreteria-el-tornillo.csv'], CUSTOMERS],
    ['datos/El Tornillo.csv · datos/El Tornillo.csv', ['todo.zip', 'datos/El Tornillo.csv'], CUSTOMERS],
    ['empleados.csv', ['empleados.csv'], ASKED],
    ['datos/socios.csv · datos/socios.csv', ['todo.zip', 'datos/socios.csv'], ASKED],
  ])('un CSV no tiene hoja: «%s» frena si habla de otras personas, y no se le exige ser neutro', async (locator, file_names, expected) => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator, rows: list('Nombre, Cédula, Celular') });
    const [read] = (await today.classify({ ...RUN, tables: [{ ...inputOf('', table), sheet_name: undefined, file_names }] })).tables;
    expect({ key: kindOf(read), asks: asks(read) }).toEqual(expected);
  });

  it.each([['proveedores.xlsx'], ['empleados.xlsx'], ['Lista_Empleados 2026.xlsx'], ['listaProveedores2026.xls'], ['socios.xlsx'], ['terceros.xlsx'], ['clientes y proveedores.xlsx'], ['todo.zip', 'nomina/empleados.xlsx'], ['empleados.zip', 'enero.csv'], ['equipo.xlsx'], ['cuadrilla 2.xlsx'], ['aliados.xlsx']])(
    'el archivo «%s» habla de otras personas: «Hoja1» pregunta',
    async (...files) => {
      expect(await inFile(files, 'Hoja1', list('Nombre, Cédula, Celular, Dirección'))).toEqual(ASKED);
      expect(await inFile(files, 'Hoja1', list('Nombre, Celular, Correo'))).toEqual(ASKED);
      // It only makes it doubt: what the sheet, a title or the columns say stays.
      expect(await inFile(files, 'Clientes', list('Nombre, Cédula, Celular'))).toEqual(CUSTOMERS);
      expect(await inFile(files, 'Hoja1', [['CLIENTES'], ...list('Nombre, Cédula, Celular')])).toEqual(CUSTOMERS);
      expect(await inFile(files, 'Proveedores', list('Nombre, Cédula, Celular'))).toEqual(SUPPLIERS);
      expect(await inFile(files, 'Hoja1', [['SKU', 'Producto', 'Precio'], ['A-1', 'Mesa', '90000']])).toEqual({ key: 'products', asks: false });
    },
  );

  it.each(['negocio-completo.xlsx', 'Ferretería El Paisa.xlsx', 'clientes.xlsx', 'datos personales.xlsx', 'Libro1.xlsx', 'clientes por vendedor.xlsx', 'Equipos El Paisa.xlsx'])('el archivo «%s» no hace dudar', async (file) => {
    expect(await inFile([file], 'Hoja1', list('Nombre, Cédula, Celular'))).toEqual(CUSTOMERS);
  });

  it('abierta desde Empleados, Membresías o Proveedores no va sola a Clientes; desde Productos, sí', async () => {
    for (const context_hint of ['employees', 'memberships', 'suppliers'] as const) await everywhere(list(BASE), { context_hint });
    for (const context_hint of ['products', 'customers'] as const) expect(await first('Hoja1', list(BASE), { context_hint })).toEqual(CUSTOMERS);
  });

  it('un cargo en las notas hace dudar; el número del renglón, no', async () => {
    for (const note of ['Barbera', 'Mecánico', 'Jefe de planta', 'Nos vende la leche'])
      expect([note, await first('Hoja1', list(`${BASE}, Notas`, { Notas: [note, 'Paga a tiempo'] }))]).toEqual([note, ASKED]);
    for (const header of ['#', 'N°', 'Ítem']) {
      expect([header, await first('Hoja1', list(`${header}, ${BASE}`, { [header]: ['1', '2'] }))]).toEqual([header, CUSTOMERS]);
    }
    expect(await first('Hoja1', list(`Ítem, ${BASE}`, { Ítem: ['7', '900'] }))).toEqual(ASKED);
  });

  it('«Datos personales» no es el personal; «Referencias» pueden ser las de una persona', async () => {
    expect(await first('Datos personales', list('Nombre, Celular, Correo'))).toEqual(CUSTOMERS);
    expect(await first('Referencias', list(BASE))).toEqual(ASKED);
  });
});

describe('el título escrito encima de la tabla (u5-54)', () => {
  const NIT = list('Nombre, NIT, Teléfono');

  it.each([
    [['EMPLEADOS'], ['Sede Norte']],
    [['EMPLEADOS'], ['Diciembre de 2026']],
    [['EMPLEADOS'], ['Ferretería Prueba']],
    [['PROVEEDORES'], [], ['Ferretería Prueba']],
    [['LISTADO: EMPLEADOS']],
    [['Listado: Proveedores']],
    [['EMPLEADOS', 'Diciembre de 2026']],
  ])('de otras personas, con otro renglón encima o debajo → no va sola a Clientes (%j)', async (...above) => {
    for (const using of [today, everything])
      expect((await first('Hoja1', [...above, ...list('Nombre, Cédula, Celular')], {}, using)).key).not.toBe('customers');
  });

  it('el renglón que dice qué es la tabla vale aunque tenga otro debajo', async () => {
    for (const below of ['Ferretería Prueba', 'Sede Norte', 'Diciembre de 2026', 'NIT: 900123456-7']) {
      expect(await first('Hoja1', [['CLIENTES'], [below], ...NIT])).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [['PROVEEDORES'], [below], ...NIT])).toEqual(SUPPLIERS);
    }
    expect(await first('Hoja1', [['LISTADO: CLIENTES'], ...NIT])).toEqual(CUSTOMERS);
  });

  it('dos títulos que dicen cosas distintas → pregunta', async () => {
    expect(await first('Hoja1', [['CLIENTES'], ['PROVEEDORES'], ...NIT])).toEqual(ASKED);
    expect(await first('Hoja1', [['CLIENTES'], ['EMPLEADOS'], ...list('Nombre, Cédula, Celular')])).toEqual(ASKED);
    expect(await first('Hoja1', [['Relación de personal'], ['CLIENTES'], ...NIT])).toEqual(ASKED);
  });

  const GOODS: [string, string][] = [
    ['Ferretería y Servicios El Paisa SAS', 'Código, Nombre, Precio, Categoría'],
    ['Talleres y Servicios El Paisa SAS', 'Nombre, Precio, Descripción'],
    ['PRODUCTOS Y SERVICIOS', 'Código, Nombre, Precio, Categoría'],
    ['Precios de productos y servicios', 'Código, Nombre, Costo, Precio, Stock'],
    ['Restaurante La Carta', 'SKU, Producto, Precio, Costo, Stock'],
  ];
  const goods = (headers: string) => {
    const names = headers.split(', ');
    const cell: Record<string, string[]> = { Código: ['A-1', 'A-2'], SKU: ['A-1', 'A-2'], Nombre: ['Mesa', 'Silla'], Producto: ['Mesa', 'Silla'], Precio: ['90000', '45000'], Cantidad: ['3', '8'], Costo: ['50000', '20000'], Stock: ['3', '8'], Categoría: ['Hogar', 'Hogar'], Descripción: ['De madera', 'De pino'] };
    return [names, ...[0, 1].map((i) => names.map((h) => cell[h][i]))];
  };
  it.each(GOODS)('«%s» no saca una lista de productos de Productos ni abre una pregunta', async (title, headers) => {
    for (const sheet of ['Hoja1', 'Productos', 'Inventario', 'Lista de precios'])
      expect(await first(sheet, [[title], ['NIT: 900123456-7'], ...goods(headers)])).toEqual({ key: 'products', asks: false });
  });

  /** Revisión 2: la base las cargaba sin preguntar. */
  it.each([
    ...['Ventas y Servicios del Caribe SAS', 'Ventas y Servicios Ltda', 'Comercializadora y Ventas El Paisa SAS', 'Distribuciones y Ventas ABC', 'Distribuciones y Ventas'],
    ...['Traslados y Mudanzas', 'VENTAS', 'VENTAS POR MAYOR', 'VENTAS DE ENERO', 'Kardex SAS', 'KARDEX', 'Facturas y Papeles SAS', 'Movimientos de inventario', 'Traslados', 'Compras y Ventas SAS'],
    ...['Punto de venta Centro', 'Hotel Reservas del Mar', 'Pagos'],
  ])('«%s» encima de una lista de productos clara no pregunta: lo dicen sus columnas o su hoja', async (title) => {
    for (const headers of ['SKU, Producto, Precio, Stock', 'SKU, Producto, Precio, Costo, Stock', 'Producto, Costo, Precio'])
      for (const sheet of ['Hoja1', 'Productos', 'Inventario', 'Lista de precios'])
        expect([headers, sheet, await first(sheet, [[title], ...goods(headers)])]).toEqual([headers, sheet, { key: 'products', asks: false }]);
    for (const sheet of ['Productos', 'Inventario', 'Lista de precios'])
      for (const headers of ['Producto, Cantidad, Precio', 'Código, Producto, Cantidad, Precio'])
        expect([headers, sheet, await first(sheet, [[title], ...goods(headers)])]).toEqual([headers, sheet, { key: 'products', asks: false }]);
  });

  it('en una hoja sin nombre y sin columnas propias, solo duda si el título empieza por lo que ya pasó', async () => {
    const plain = goods('Producto, Cantidad, Precio');
    for (const title of ['Ventas y Suministros del Norte SAS', 'Comercializadora y Ventas El Paisa', 'Distribuciones y Ventas ABC'])
      expect(await first('Hoja1', [[title], ...plain])).toEqual({ key: 'products', asks: false });
  });

  it('el nombre del negocio no hace dudar de una hoja o una columna que ya dice quiénes son', async () => {
    for (const title of ['Taller y Repuestos Los Socios', 'Precios para distribuidores', 'Proveedores Unidos SAS', 'Ventas y Servicios SAS', 'LISTA DE PRECIOS CLIENTES MAYORISTAS'])
      for (const headers of ['Nombre, Cédula, Celular', 'Nombre, Celular, Correo', 'Nombre, NIT, Teléfono'])
        expect([title, headers, await first('Clientes', [[title], ...list(headers)])]).toEqual([title, headers, CUSTOMERS]);
    for (const title of ['Clientes Felices SAS', 'Clientes Felices', 'LISTA DE PRECIOS CLIENTES MAYORISTAS']) {
      expect(await first('Hoja1', [[title], ...list('Proveedor, NIT, Teléfono', { Proveedor: ['Granos', 'Lácteos'] })])).toEqual(SUPPLIERS);
      expect(await first('Proveedores', [[title], ...NIT])).toEqual(SUPPLIERS);
    }
    for (const title of ['EMPLEADOS', 'LISTADO DE EMPLEADOS 2026']) expect(await first('Clientes', [[title], ...list('Nombre, Cédula, Celular')])).toEqual(ASKED);
  });

  it('una razón social o una lista de precios no decide de quién es la lista', async () => {
    expect(await first('Hoja1', [['Proveedores Unidos SAS'], ...list('Nombre, Cédula, Celular')])).toEqual(ASKED);
    expect(await first('Hoja1', [['LISTA DE PRECIOS CLIENTES MAYORISTAS'], ...NIT])).toEqual(ASKED);
    expect(await first('Hoja1', [['CLIENTES'], ...list('Nombre, Cédula, Celular, Cargo, EPS')])).toEqual(ASKED);
  });

  it('un título larguísimo también cuenta: deja en duda, no decide', async () => {
    const long = (who: string) => `LISTADO DE LOS ${who} DE LA EMPRESA COMERCIALIZADORA DE GRANOS Y ABARROTES DEL SUR SAS`;
    for (const who of ['EMPLEADOS', 'PROVEEDORES', 'CLIENTES']) expect(await first('Hoja1', [[long(who)], ...list('Nombre, Cédula, Celular, Ciudad')])).toEqual(ASKED);
    expect(await first('Hoja1', [[long('EMPLEADOS')], ...list('Nombre, Celular, Correo')])).toEqual(ASKED);
    expect(await first('Hoja1', [[long('PRODUCTOS')], ...goods('SKU, Producto, Precio, Stock')])).toEqual({ key: 'products', asks: false });
  });

  it('«MENÚ» o «SERVICIOS» solos tampoco: las columnas ya dicen que son productos', async () => {
    for (const title of ['MENU', 'MENÚ', 'SERVICIOS', 'Lista de servicios']) {
      for (const sheet of ['Hoja1', 'Productos'])
        expect(await first(sheet, [[title], ...goods('SKU, Producto, Precio, Costo, Stock')])).toEqual({ key: 'products', asks: false });
    }
  });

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
    for (const title of ['VENTAS DE ENERO', 'REPORTE DE VENTAS', 'KARDEX']) expect(await first('Hoja1', [[title], ...products])).toEqual(ASKED);
  });

  it('un título de anticipos a empleados pide el permiso de nómina, aunque no cambie el módulo', async () => {
    for (const below of [[], [['Sede Norte']]]) {
      const [table] = await classify('Hoja1', [['ANTICIPOS A EMPLEADOS'], ...below, ['Nombre', 'Observación'], ['Ana', 'Enero'], ['Luis', 'Febrero']]);
      expect(table.is_payroll === true || table.unsupported_kind === 'employee_advances').toBe(true);
    }
  });
});

/**
 * Como dueño que sube la lista que le exportó su programa, quiero que el
 * renglón de arriba («Servicio al cliente: 300…») no cambie de quién es la
 * lista, y que una de empleados o de dos grupos me pregunte.
 */
describe('un título decide solo si es el nombre de la lista (u5-54)', () => {
  const NIT = 'Nombre, NIT, Teléfono';
  const DOCUMENT = 'Nombre, Cédula, Celular';
  const CONTACT = 'Nombre, Celular, Correo';
  const under = (titles: string[], headers: string, sheet = 'Hoja1') => first(sheet, [...titles.map((title) => title.split(' | ')), ...list(headers)]);

  it.each([
    ['Línea de atención al cliente 018000123456'],
    ['Ferretería Prueba', 'Servicio al cliente: 3001234567'],
    ['Servicio al cliente'],
    ['Clientes Felices'],
    ['Nota: precios sujetos a cambio para clientes'],
    ['Cliente: Distribuidora ABC'],
    ['Nota: no incluir proveedores'],
    ['Listado de proveedores'],
    ['PROVEEDORES'],
  ])('«%s» no saca de Proveedores lo que las columnas ya dicen que son proveedores', async (...titles) => {
    for (const headers of ['Código, Nombre, NIT, Teléfono', 'Código, Razón social, NIT, Teléfono'])
      expect([headers, await under(titles, headers)]).toEqual([headers, SUPPLIERS]);
  });

  it.each([
    'CLIENTES Y EMPLEADOS',
    'Clientes y proveedores',
    'Vendedores y sus clientes',
    'Clientes / Empleados',
    'Listado de empleados y clientes',
    'PERSONAL DE SERVICIO AL CLIENTE',
    'EMPLEADOS DE SERVICIO AL CLIENTE',
    'Equipo de trabajo servicio al cliente',
    'Nómina servicio al cliente',
    'Asesores de servicio al cliente',
    'Equipo de servicio al cliente',
  ])('«%s»: nunca va sola a Clientes', async (title) => {
    for (const headers of [DOCUMENT, CONTACT, NIT, `${DOCUMENT}, Horario`, `${DOCUMENT}, Oficio`, `${DOCUMENT}, Banco`, `${DOCUMENT}, Fecha de ingreso`])
      expect([headers, (await under([title], headers)).key]).not.toEqual([headers, 'customers']);
    expect(await under([title], DOCUMENT)).toEqual(ASKED);
    // The code of the supplier already says it: it stays, or two groups are asked about.
    expect([null, 'suppliers']).toContain((await under([title], 'Código, Nombre, NIT, Teléfono')).key);
  });

  it.each(['Proveedor: Granos Andinos', 'Cliente: Distribuidora ABC', 'Nota: no incluir proveedores', 'Pagos a proveedores', 'Cajero: Juan'])(
    '«%s» no habla: decide lo que dicen las columnas',
    async (title) => {
      expect(await under([title], NIT)).toEqual(ASKED);
      expect(await under([title], CONTACT)).toEqual(CUSTOMERS);
      // A name of persons that is not known never lets the document decide alone.
      expect(await under([title], DOCUMENT)).toEqual(ASKED);
      expect(await under([title], CONTACT, 'Clientes')).toEqual(CUSTOMERS);
    },
  );

  it.each(['CLIENTES', 'Clientes activos', 'Listado de clientes 2026', 'Base de datos de clientes', 'LISTADO: CLIENTES', 'Clientes frecuentes', 'Clientes VIP', 'Nuestros clientes', 'Directorio de clientes'])(
    '«%s» es el nombre de la lista: Clientes',
    async (title) => {
      for (const headers of [NIT, DOCUMENT, CONTACT]) expect([headers, await under([title], headers)]).toEqual([headers, CUSTOMERS]);
    },
  );

  it.each(['PROVEEDORES', 'Listado de proveedores', 'Proveedores activos 2026'])('«%s» es el nombre de la lista: Proveedores', async (title) => {
    for (const headers of [NIT, DOCUMENT]) expect([headers, await under([title], headers)]).toEqual([headers, SUPPLIERS]);
  });

  it('la pareja escrita en dos celdas se lee igual que con dos puntos', async () => {
    const wide = 'Código, Nombre, NIT, Teléfono, Dirección';
    for (const pair of ['Cliente | Distribuidora ABC', 'Proveedor | Granos Andinos']) expect([pair, await under([pair, ''], wide)]).toEqual([pair, SUPPLIERS]);
    for (const pair of ['Cajero | Juan', 'Vendedor: Ana']) expect([pair, await under([pair, ''], `${CONTACT}, Dirección, Ciudad`)]).toEqual([pair, CUSTOMERS]);
  });

  it('el nombre del negocio no hace preguntar por una lista sin documento', async () => {
    for (const title of ['Gimnasio Los Socios', 'Hotel El Vendedor', 'Taller Los Socios', 'Asesores Contables Ltda', 'Consulte con su asesor'])
      expect([title, await under([title], CONTACT)]).toEqual([title, CUSTOMERS]);
  });

  it('una página leída con IA no trae su título: con documento, pregunta', async () => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: 'pág. 1', rows: list(DOCUMENT) });
    const read = async (extra: Partial<CascadeTableInput>) => {
      const { tables } = await today.classify({ ...RUN, tables: [{ ...inputOf('', table), sheet_name: undefined, file_names: ['documento.pdf'], ...extra }] });
      return { key: kindOf(tables[0]), asks: asks(tables[0]) };
    };
    expect(await read({ titles_unread: true })).toEqual(ASKED);
    expect(await read({})).toEqual(CUSTOMERS);
  });
});

/**
 * Como dueño que ya dijo que esas columnas son de sus proveedores, quiero que
 * la lista del mes siguiente vaya al mismo módulo, sin volver a decirlo.
 */
describe('lo que la tienda ya confirmó manda sobre lo deducido (u5-54)', () => {
  const HEADERS = ['Nombre', 'Cédula', 'Celular'];
  const FIELDS: Record<string, [string, string, string]> = {
    suppliers: ['name', 'tax_id', 'phone'],
    customers: ['first_name', 'document_number', 'phone'],
    employees: ['first_name', 'document_number', 'phone'],
  };
  /** The real memory over rows in memory. */
  async function remembering(target: string, headers = HEADERS, fields: string[] = FIELDS[target]): Promise<ImportCascadeService> {
    const rows: Record<string, any>[] = [];
    const match = (row: Record<string, any>, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => row[k] === v);
    const cache = new MappingCacheService({
      import_mapping_cache: {
        findFirst: async ({ where }: any) => rows.find((row) => match(row, where)) ?? null,
        findMany: async ({ where }: any) => rows.filter((row) => match(row, where)),
        updateMany: async ({ where }: any) => ({ count: rows.filter((row) => match(row, where)).length }),
        create: async ({ data }: any) => void rows.push({ id: rows.length + 1, ...data }),
      },
    } as never);
    await cache.remember({
      store_id: 1, organization_id: 1, headers, format: 'sheet', target_key: target as never, movement: null,
      columns: new Map(headers.map((_h, i) => [i, fields[i]])),
    });
    expect(rows).toHaveLength(1);
    return service(false, cache);
  }
  const PEOPLE = list(HEADERS.join(', '));

  it('recuerda proveedores: van a Proveedores, con sus columnas y sin preguntar', async () => {
    const [table] = await classify('Hoja1', PEOPLE, {}, await remembering('suppliers'));
    expect({ key: kindOf(table), asks: asks(table) }).toEqual(SUPPLIERS);
    expect(table.target.decided_by).toBe('cache');
    expect(table.column_map.map((c) => c.field)).toEqual(FIELDS.suppliers);
  });

  it('recuerda clientes: Clientes', async () => {
    expect(await first('Hoja1', PEOPLE, {}, await remembering('customers'))).toEqual(CUSTOMERS);
  });

  it('recuerda un módulo que hoy está apagado: queda en Clientes', async () => {
    expect(await first('Hoja1', PEOPLE, {}, await remembering('employees'))).toEqual(CUSTOMERS);
  });

  it('otra tienda sin recuerdo, o con uno que no cubre las columnas: Clientes', async () => {
    const using = await remembering('suppliers');
    expect(await first('Hoja1', PEOPLE, { store_id: 2 }, using)).toEqual(CUSTOMERS);
    expect(await first('Hoja1', list('Nombre, Documento, Correo, Dirección, Ciudad'), {}, using)).toEqual(CUSTOMERS);
  });

  it('solo cede lo deducido: el nombre de la hoja y el título siguen ganando al recuerdo', async () => {
    const using = await remembering('suppliers');
    expect(await first('Clientes', PEOPLE, {}, using)).toEqual(CUSTOMERS);
    expect(await first('Hoja1', [['CLIENTES'], ...PEOPLE], {}, using)).toEqual(CUSTOMERS);
  });

  /**
   * u5-58: el recuerdo no guarda bajo qué título se confirmó. Lo dicho de una
   * lista sin título, o de «CLIENTES», no decide una que se llama «Citas odontología».
   */
  describe('bajo un título que apartaría la tabla, el recuerdo no decide', () => {
    const BOOKING: [string[], string, string[], string[][]] = [
      ['Cliente', 'Servicio', 'Fecha', 'Hora'], 'customers', ['first_name', 'notes', 'birth_date', 'notes'],
      [['Ana', 'Corte', '2026-01-02', '10:00'], ['Luis', 'Manicure', '2026-01-03', '11:00']],
    ];
    const QUOTE: typeof BOOKING = [['Fecha', 'Concepto', 'Valor'], 'products', ['description', 'name', 'base_price'], [['2026-01-02', 'Corte', '120000'], ['2026-01-03', 'Manicure', '80000']]];
    const VEHICLE: typeof BOOKING = [['Placa', 'Marca', 'Cliente'], 'customers', ['notes', 'notes', 'first_name'], [['ABC123', 'Mazda', 'Ana'], ['DEF456', 'Renault', 'Luis']]];
    const BOOKED = { key: 'bookings_history', asks: false };

    it.each<[string, typeof BOOKING, object]>([
      ...['Hotel Las Reservas', 'Citas Dra. Pérez', 'Citas odontología', 'Citas de la clínica', 'Tareas del Hogar'].map((t) => [t, BOOKING, ASKED] as [string, typeof BOOKING, object]),
      ...['CITAS', 'Citas pagadas', 'Reservas por pagar', 'Turnos y Citas'].map((t) => [t, BOOKING, BOOKED] as [string, typeof BOOKING, object]),
      ['Cotizaciones Rápidas', QUOTE, ASKED],
      ['Vehículos vendidos', VEHICLE, ASKED],
    ])('«%s»', async (title, [headers, target, fields, rows], expected) => {
      const using = await remembering(target, headers, fields);
      // Sin título el recuerdo sí vale: lo que cambia es el título.
      expect((await first('Hoja1', [headers, ...rows], {}, using)).key).toBe(target);
      expect(await first('Hoja1', [[title], headers, ...rows], {}, using)).toEqual(expected);
      expect(await first('Hoja1', [[title], headers, ...rows])).toEqual(expected);
    });
  });

  it.each<[string, string, string, string[]]>([
    ['Fecha, Cliente, Total', 'customers', 'Hotel Las Reservas', ['birth_date', 'first_name', 'notes']],
    ['Cliente, Producto, Cantidad, Total', 'products', 'Separes y Regalos Luna', ['description', 'name', 'stock_quantity', 'base_price']],
    ['Cliente, Servicio, Total', 'products', 'Cotizaciones Rápidas', ['description', 'name', 'base_price']],
    ['Fecha, Cliente, Servicio, Total', 'products', 'Hotel Las Reservas', ['description', 'description', 'name', 'base_price']],
  ])('«%s» puede ser historial: con recuerdo de %s pregunta sin título y también bajo «%s»', async (names, target, title, fields) => {
    const headers = names.split(', ');
    const using = await remembering(target, headers, fields);
    const cells: Record<string, string[]> = { Fecha: ['2026-01-02', '2026-01-03'], Cliente: ['Ana', 'Luis'], Total: ['120000', '80000'], Producto: ['Arroz', 'Panela'], Cantidad: ['2', '3'], Servicio: ['Corte', 'Manicure'] };
    const rows = [headers, ...[0, 1].map((i) => headers.map((h) => cells[h][i]))];
    for (const titles of [[], ['Ana María'], [title]]) expect([titles, await first('Hoja1', [...titles.map((t) => [t]), ...rows], {}, using)]).toEqual([titles, ASKED]);
  });

  /** El recuerdo no guarda el título: no sabe si la respuesta fue para una lista de clientes o de los dos grupos. */
  it('dos grupos o dos títulos contrarios siguen preguntando aunque haya un recuerdo', async () => {
    for (const target of ['suppliers', 'customers']) {
      const using = await remembering(target);
      for (const titles of [['Clientes y proveedores'], ['CLIENTES', 'PROVEEDORES'], ['EMPLEADOS']])
        expect([target, titles, await first('Hoja1', [...titles.map((t) => [t]), ...PEOPLE], {}, using)]).toEqual([target, titles, ASKED]);
    }
  });
});

/**
 * Como dueña de un spa que se llama «Spa Citas y Belleza», quiero que Vendix me
 * pregunte qué es mi hoja de fechas, clientes y totales, y no la guarde sola
 * como citas por el nombre de mi negocio (u5-58).
 */
describe('el nombre de un negocio no archiva ni difiere una tabla en duda (u5-58)', () => {
  const PAST = ['2026-01-02', '2026-01-03'];
  const FUTURE = ['2027-02-02', '2027-02-03'];
  const CELLS: Record<string, [string, string]> = {
    Cliente: ['Ana Prueba', 'Luis Prueba'], Total: ['120000', '80000'], Valor: ['120000', '80000'], Hora: ['10:00', '11:00'],
    Servicio: ['Corte', 'Manicure'], Concepto: ['Primera', 'Segunda'],
  };
  const dated = (headers: string, days: string[]) => {
    const names = headers.split(', ');
    return [names, ...[0, 1].map((i) => names.map((h) => (h === 'Fecha' ? days[i] : CELLS[h][i])))];
  };
  const TABLES = ['Fecha, Cliente, Total', 'Cliente, Servicio, Fecha, Hora', 'Fecha, Hora, Cliente, Servicio', 'Fecha, Concepto, Valor'];

  it.each([
    ...['Hotel Reservas del Mar SAS', 'Spa Citas y Belleza', 'Tareas y Oficios SAS', 'Cotizaciones y Acabados', 'Separes y Regalos Luna', 'Reservas y Productos', 'Reservas & Productos', 'Separes y Artículos'],
    ...['Peluquería Citas Bellas', 'Hotel Las Reservas', 'Cotizaciones Rápidas', 'Cupones y Regalos', 'Agenda Bella', 'Vehículos del Sur', 'Promociones La 14'],
    ...['Centro de Citas', 'Centro de Reservas', 'La Zona de Reservas', 'La Reserva', 'Citas Colombia', 'Reservas Cartagena', 'Reservas La 14', 'Reservas La Mesa', 'Reservas del Sur'],
    ...['Separes La 14', 'Separes Cali', 'Cotizaciones Medellín', 'Cotizaciones Colombia', 'Cotizaciones del Sur', 'Oriente Cotizaciones', 'Citas Santa Marta'],
  ])('«%s» → pregunta, con fechas pasadas y futuras', async (title) => {
    for (const headers of TABLES)
      for (const days of [PAST, FUTURE])
        for (const using of [today, everything]) {
          const plain = await first('Hoja1', dated(headers, days), {}, using);
          // What the columns alone already say does not change.
          expect([headers, days[0], await first('Hoja1', [[title], ...dated(headers, days)], {}, using)]).toEqual([headers, days[0], plain.key ? plain : ASKED]);
        }
    expect(await first('Hoja1', [[title], ...dated('Fecha, Cliente, Total', PAST)])).toEqual(ASKED);
  });

  it.each([
    ['CITAS', 'bookings_history', 'bookings_opening'],
    ['Reservas de enero', 'bookings_history', 'bookings_opening'],
    ['LISTADO DE RESERVAS 2026', 'bookings_history', 'bookings_opening'],
    ['Agenda de citas', 'bookings_history', 'bookings_opening'],
    ['Agenda semanal', 'bookings_history', 'bookings_opening'],
    ['Reservas de habitaciones', 'bookings_history', 'bookings_opening'],
    ['Citas médicas', 'bookings_history', 'bookings_opening'],
    ...['Citas sede norte', 'Citas de la sede centro', 'Reservas de Bogotá', 'Citas zona sur', 'Reservas al 31 de diciembre', 'Citas del 14 de enero', 'Reservas de Santa Marta'].map(
      (title): [string, string, string] => [title, 'bookings_history', 'bookings_opening'],
    ),
    ...['Mis citas', 'Nuestras reservas', 'Control de citas', 'Citas programadas', 'Citas agendadas', 'Citas por atender', 'Citas por cliente', 'Reservas de mesas'].map(
      (title): [string, string, string] => [title, 'bookings_history', 'bookings_opening'],
    ),
    ['Listado de cotizaciones realizadas', 'quotes', 'quotes'],
    ['Cotizaciones por vencer', 'quotes', 'quotes'],
    ['COTIZACIONES', 'quotes', 'quotes'],
    ['Cotizaciones pendientes', 'quotes', 'quotes'],
    ['PLAN SEPARE', 'layaway_opening', 'layaway_opening'],
    ['Separes', 'layaway_opening', 'layaway_opening'],
    ['Tareas', 'crm_records', 'crm_records'],
  ])('«%s» es el nombre de la lista: decide', async (title, past, future) => {
    expect(await first('Hoja1', [[title], ...dated('Fecha, Cliente, Total', PAST)])).toEqual({ key: past, asks: false });
    expect(await first('Hoja1', [[title], ...dated('Fecha, Cliente, Total', FUTURE)])).toEqual({ key: future, asks: false });
    // Also under the name of the business.
    expect(await first('Hoja1', [['Ferretería Prueba'], [title], ...dated('Fecha, Cliente, Total', PAST)])).toEqual({ key: past, asks: false });
  });

  it('el nombre de la hoja sigue como estaba', async () => {
    expect(await first('Hotel Las Reservas', dated('Fecha, Cliente, Total', PAST))).toEqual({ key: 'bookings_history', asks: false });
    expect(await first('Citas', [['Spa Citas y Belleza'], ...dated('Fecha, Cliente, Total', PAST)])).toEqual({ key: 'bookings_history', asks: false });
  });
});

/** Un cliente también es un contacto: si algo ya dice «clientes», no hay nada que preguntar (u5-58). */
describe('«Contactos» junto a otra seña que dice clientes (u5-58)', () => {
  const CONTACT = list('Nombre, Celular, Correo');
  const NIT = list('Cliente, NIT, Teléfono');
  const inFile = async (file: string, sheet: string, rows: string[][]) => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: sheet, rows });
    const [read] = (await today.classify({ ...RUN, tables: [{ ...inputOf(sheet, table), file_names: [file] }] })).tables;
    return { key: kindOf(read), asks: asks(read) };
  };

  it.each(['CONTACTOS', 'Listado de contactos', 'Clientes y contactos', 'Contactos y clientes'])('«%s» en la hoja «Clientes» o sobre la columna «Cliente» → Clientes', async (title) => {
    for (const using of [today, everything]) {
      for (const rows of [CONTACT, NIT, list('Nombre, Cédula, Celular')]) expect(await first('Clientes', [[title], ...rows], {}, using)).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [[title], ...NIT], {}, using)).toEqual(CUSTOMERS);
    }
  });

  it.each(['Contactos clientes.xlsx', 'clientes y contactos.xlsx', 'Contactos_Clientes 2026.xlsx'])('el archivo «%s» no hace dudar', async (file) => {
    expect(await inFile(file, 'Hoja1', CONTACT)).toEqual(CUSTOMERS);
    expect(await inFile(file, 'Hoja1', [['CONTACTOS'], ...CONTACT])).toEqual(CUSTOMERS);
  });

  /** Con un «Código» a secas las columnas suponen Proveedores: quitar el título las mandaba allá sin preguntar. */
  it.each(['Código, Nombre, NIT, Teléfono', 'Código, Nombre, Cédula, Celular', 'Código, Razón social, NIT, Teléfono, Contacto', 'Código, Nombre, NIT, Teléfono, Dirección, Ciudad'])(
    'en «clientes.xlsx», «Clientes y contactos» sobre «%s» es de clientes, nunca de proveedores',
    async (headers) => {
      for (const file of ['clientes.xlsx', 'Clientes 2026.xlsx'])
        for (const titles of [['Clientes y contactos'], ['CONTACTOS'], ['Contactos y clientes', 'Ferretería X']])
          expect([file, titles, await inFile(file, 'Hoja1', [...titles.map((t) => [t]), ...list(headers)])]).toEqual([file, titles, CUSTOMERS]);
      expect(await inFile('ferreteria.xlsx', 'Hoja1', [['Clientes y contactos'], ...list(headers)])).toEqual(ASKED);
    },
  );

  it('si aun así las columnas no son de clientes, se pregunta', async () => {
    for (const headers of ['Código, Nombre, NIT, Teléfono, Cargo', 'Código proveedor, Nombre, NIT, Teléfono'])
      expect([headers, await inFile('clientes.xlsx', 'Hoja1', [['Clientes y contactos'], ...list(headers)])]).toEqual([headers, ASKED]);
  });

  it.each(['CONTACTOS', 'Contactos del norte', 'Contactos de Bogotá'])('«%s» en la hoja «Clientes» del archivo «contactos.xlsx» → Clientes', async (title) => {
    for (const rows of [CONTACT, NIT]) expect(await inFile('contactos.xlsx', 'Clientes', [[title], ...rows])).toEqual(CUSTOMERS);
    expect(await inFile('contactos proveedores.xlsx', 'Clientes', [[title], ...CONTACT])).toEqual(ASKED);
  });

  it('abierto desde Proveedores, «CONTACTOS» no se lee como «CLIENTES»: pregunta', async () => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: 'Hoja1', rows: [['CONTACTOS'], ...CONTACT] });
    const { tables } = await today.classify({ ...RUN, context_hint: 'suppliers', tables: [{ ...inputOf('Hoja1', table), file_names: ['clientes.xlsx'] }] });
    expect({ key: kindOf(tables[0]), asks: asks(tables[0]) }).toEqual(ASKED);
  });

  it('otro título que es «CLIENTES» también cuenta como seña', async () => {
    expect(await first('Hoja1', [['CLIENTES'], ['CONTACTOS'], ...CONTACT])).toEqual(CUSTOMERS);
  });

  it('sin otra seña, o si alguna dice otro grupo, se sigue preguntando', async () => {
    expect(await inFile('contactos equipo clientes.xlsx', 'Hoja1', CONTACT)).toEqual(ASKED);
    for (const title of ['CONTACTOS', 'Clientes y contactos']) expect(await first('Hoja1', [[title], ...CONTACT])).toEqual(ASKED);
    for (const title of ['Contactos de proveedores', 'Contactos y empleados', 'SOCIOS', 'Clientes y proveedores']) expect(await first('Clientes', [[title], ...CONTACT])).toEqual(ASKED);
    expect(await first('Clientes', [['CONTACTOS'], ['PROVEEDORES'], ...CONTACT])).toEqual(ASKED);
    expect(await inFile('contactos.xlsx', 'Hoja1', CONTACT)).toEqual(ASKED);
    expect(await inFile('contactos clientes y proveedores.xlsx', 'Hoja1', CONTACT)).toEqual(ASKED);
    expect(await inFile('contactos clientes y empleados.xlsx', 'Hoja1', CONTACT)).toEqual(ASKED);
    expect(await inFile('proveedores.xlsx', 'Clientes', [['CONTACTOS'], ...CONTACT])).toEqual(ASKED);
  });
});

describe('el título frente a un código a secas, y con su sede o su fecha (u5-58)', () => {
  it('«Código» no dice de quién es: «CLIENTES» encima decide; «Código proveedor» sí lo dice: pregunta', async () => {
    expect(await first('Hoja1', list('Código, Nombre, NIT, Teléfono'))).toEqual(SUPPLIERS);
    expect(await first('Hoja1', [['CLIENTES'], ...list('Código, Nombre, NIT, Teléfono')])).toEqual(CUSTOMERS);
    expect(await first('Clientes', list('Código, Nombre, NIT, Teléfono'))).toEqual(CUSTOMERS);
    expect(await first('Hoja1', [['CLIENTES'], ...list('Código proveedor, Nombre, NIT, Teléfono')])).toEqual(ASKED);
  });

  it.each(['Clientes de Bogotá', 'Clientes sede norte', 'Clientes al 31 de diciembre', 'CLIENTES SANTA MARTA'])('«%s» decide igual que como nombre de hoja', async (title) => {
    for (const headers of ['Nombre, NIT, Teléfono', 'Nombre, Cédula, Celular', 'Nombre, Celular, Correo']) {
      expect([headers, await first(title, list(headers))]).toEqual([headers, CUSTOMERS]);
      expect([headers, await first('Hoja1', [[title], ...list(headers)])]).toEqual([headers, CUSTOMERS]);
    }
    expect(await first('Proveedores', [[title], ...list('Nombre, NIT, Teléfono')])).toEqual(ASKED);
  });

  it('con otra palabra, o con otro grupo, sigue preguntando', async () => {
    for (const title of ['Clientes de crédito', 'Clientes fiados', 'Clientes y proveedores de Bogotá', 'Empleados sede norte', 'Sede Norte'])
      expect([title, await first('Hoja1', [[title], ...list('Nombre, Cédula, Celular')])]).toEqual([title, ASKED]);
  });

  /** «Centro de Proveedores» y «Proveedores del Sur» pueden ser el negocio: el lugar solo es neutro detrás de «Clientes». */
  it.each(['Proveedores del Sur', 'Centro de Proveedores', 'Zona Proveedores', 'Proveedores de Bogotá'])('«%s» puede ser un negocio: pregunta', async (title) => {
    for (const headers of ['Nombre, Cédula, Celular', 'Nombre, NIT, Teléfono', 'Razón social, NIT, Teléfono, Contacto'])
      expect([headers, await first('Hoja1', [[title], ...list(headers)])]).toEqual([headers, ASKED]);
  });

  it.each(['Barberos del Norte', 'Técnicos del Sur', 'Socios Cali', 'Distribuidores del Sur', 'Afiliados Colombia', 'Asesores de Cali', 'Proveedores de Bogotá'])(
    'el negocio «%s» no hace preguntar por su hoja «Clientes»',
    async (title) => {
      expect(await first('Clientes', [[title], ...list('Nombre, Cédula, Celular')])).toEqual(CUSTOMERS);
      expect(await first('Hoja1', [[title], ...list('Cliente, Cédula, Celular')])).toEqual(CUSTOMERS);
    },
  );
});

describe('la unidad del nombre es la presentación (u5-54)', () => {
  const formats = async (rows: string[][]) =>
    (await classify('Productos', rows))[0].decisions.filter((d) => d.kind === 'format').map((d) => d.column);
  const row = (name: string, i: number) => [`SKU-${i}`, name, '12000'];
  const NAMES = ['Café molido 500 g', 'Gaseosa 1,5 L', 'Arroz 1 kg'];

  it.each(['Nombre', 'Producto', 'Descripción', 'Artículo', 'Nombre comercial', 'Nombre del producto', 'Descripción larga', 'Nombre (obligatorio)', 'Título del producto', 'Nom. producto', 'Nombre producto base'])('«%s» queda como viene y no pregunta', async (header) => {
    expect(await formats([['SKU', header, 'Precio'], ...NAMES.map(row)])).toEqual([]);
  });

  it.each(['Contenido', 'Contenido del producto', 'Empaque', 'Stock producto', 'Existencias de productos', 'Neto producto', 'Largo del producto'])('«%s», escrita con su unidad, sí pregunta', async (header) => {
    expect(await formats([['SKU', 'Nombre', 'Precio', header], ...['Bolsa 500 g', 'Bolsa 250 g', 'Caja 100 g'].map((v, i) => [`SKU-${i}`, `Café ${i}`, '12000', v])])).toEqual([header]);
  });

  it('cantidad y peso siguen preguntando cómo se leen sus decimales', async () => {
    for (const header of ['Peso', 'Cantidad'])
      expect(await formats([['SKU', 'Nombre', 'Precio', header], ...['1,5 kg', '2,500 kg', '3,25 kg'].map((v, i) => [`SKU-${i}`, NAMES[i], '12000', v])])).toEqual([header]);
  });
});

/**
 * Como dueño que exporta sus clientes con el código que les puso su programa,
 * quiero que ese código no los convierta en proveedores, y que el nombre del
 * archivo o de mi negocio no me haga preguntas de más.
 */
describe('un código, un archivo o un apellido no dicen que sea otra persona (QUI-1469)', () => {
  const CODES = ['1', '2'] as [string, string];
  const coded = (headers: string, codes = CODES) => list(headers, { Código: codes, 'Cód.': codes, 'Código interno': codes });
  const inFile = async (file: string, rows: string[][], using = today) => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: 'Hoja1', rows });
    const [read] = (await using.classify({ ...RUN, tables: [{ ...inputOf('Hoja1', table), file_names: [file] }] })).tables;
    return { key: kindOf(read), asks: asks(read) };
  };

  it.each([
    'Código, Nombre, Cédula, Celular',
    'Código, Nombre, Cédula, Celular, Dirección, Correo',
    'Cód., Nombre, Cédula, Celular',
    'Código interno, Nombre, Documento, Teléfono',
    'Nombre, Cédula, Celular, Código',
  ])('%s → Clientes, sin preguntar', async (headers) => {
    for (const using of [today, everything])
      for (const codes of [CODES, ['0015', '0020'], ['C-001', 'CLI002']] as [string, string][])
        expect([codes, await first('Hoja1', coded(headers, codes), {}, using)]).toEqual([codes, CUSTOMERS]);
    expect(await inFile('clientes.xlsx', coded(headers))).toEqual(CUSTOMERS);
  });

  it('con un código que no es de cliente, otra columna o un nombre que nadie conoce → pregunta, no Proveedores', async () => {
    const base = 'Código, Nombre, Cédula, Celular';
    for (const using of [today, everything]) {
      for (const codes of [['PROV-1', 'PROV-2'], ['EMP-1', 'EMP-2'], ['A-1', 'B-2']] as [string, string][])
        expect([codes, await first('Hoja1', coded(base, codes), {}, using)]).toEqual([codes, ASKED]);
      for (const more of ['Horario', 'Condiciones de pago']) expect([more, await first('Hoja1', coded(`${base}, ${more}`), {}, using)]).toEqual([more, ASKED]);
      expect(await first('Ferretería Prueba', coded(base), {}, using)).toEqual(ASKED);
      expect(await first('Hoja1', coded('Código, Nombre, Cédula'), {}, using)).toEqual(ASKED);
    }
    expect(await inFile('empleados.xlsx', coded(base))).toEqual(ASKED);
  });

  it('lo que sí dice que son proveedores sigue decidiendo', async () => {
    const base = 'Código, Nombre, Cédula, Celular';
    expect(await first('Hoja1', list('Código proveedor, Nombre, Cédula, Celular'))).toEqual(SUPPLIERS);
    expect(await first('Hoja1', coded('Código, Nombre, NIT, Teléfono'))).toEqual(SUPPLIERS);
    expect(await first('Proveedores', coded(base))).toEqual(SUPPLIERS);
    expect(await first('Hoja1', [['PROVEEDORES'], ...coded(base)])).toEqual(SUPPLIERS);
    expect(await first('Hoja1', coded(base), { context_hint: 'suppliers' })).toEqual(SUPPLIERS);
    expect(await first('Hoja1', [['EMPLEADOS'], ...coded(base)])).toEqual(ASKED);
  });

  it.each(['clientes_vendedor_ana.xlsx', 'clientes asesores.xlsx', 'Listado clientes vendedor 2.xlsx'])('el archivo «%s» es de clientes: no hace dudar', async (file) => {
    for (const headers of ['Nombre, Celular, Correo', 'Nombre, Cédula, Celular']) expect([headers, await inFile(file, list(headers))]).toEqual([headers, CUSTOMERS]);
  });

  it.each(['Ferretería Los Socios.xlsx', 'Técnicos del Sur.xlsx', 'Hotel El Vendedor.xlsx'])('el archivo «%s» es el nombre de un negocio: una lista sin documento entra como antes', async (file) => {
    expect(await inFile(file, list('Nombre, Celular, Correo'))).toEqual(CUSTOMERS);
  });

  it.each(['clientes y proveedores.xlsx', 'clientes y vendedores.xlsx', 'clientes empleados.xlsx', 'Empleados Acme.xlsx', 'socios.xlsx', 'clientes/socios.xlsx', 'tecnicos 2026.xlsx'])('el archivo «%s» sigue haciendo dudar', async (file) => {
    for (const headers of ['Nombre, Celular, Correo', 'Nombre, Cédula, Celular']) expect([headers, await inFile(file, list(headers))]).toEqual([headers, ASKED]);
  });

  const SOLD = [['Producto', 'Cantidad', 'Precio'], ['Mesa', '3', '90000'], ['Silla', '2', '45000']];
  it.each(['Ventas El Paisa', 'Facturas y Papeles El Paisa', 'VENTAS LOS ANDES'])('«%s» es el nombre del negocio: los productos entran sin preguntar', async (title) => {
    expect(await first('Hoja1', [[title], ...SOLD])).toEqual({ key: 'products', asks: false });
  });
  it.each(['Ventas de la sede Norte', 'Ventas El Paisa enero', 'Ventas El Paisa 2026', 'Ventas el lunes', 'Ventas la semana pasada', 'Reporte de ventas El Paisa', 'Ventas y facturas El Paisa', 'Kardex El Paisa'])(
    '«%s» puede ser lo que ya pasó → pregunta',
    async (title) => {
      expect(await first('Hoja1', [[title], ...SOLD])).toEqual(ASKED);
    },
  );

  it.each(['CLIENTES FERRETERÍA EL PAISA', 'Clientes - Ferretería El Paisa', 'Clientes de Cali', 'Listado de clientes - El Paisa', 'CLIENTES FERRETERÍA EL PAISA SAS'])('«%s» dice que son clientes', async (title) => {
    for (const headers of ['Nombre, Cédula, Celular', 'Nombre, NIT, Teléfono', 'Nombre, Celular, Correo'])
      expect([headers, await first('Hoja1', [[title], ...list(headers)])]).toEqual([headers, CUSTOMERS]);
  });
  it.each(['Clientes Felices', 'Clientes Felices - Ferretería', 'Clientes de Colombia SAS', 'Clientes - Empleados', 'Clientes de empleados', 'Precios - Clientes de Cali', 'Cliente - Distribuidora ABC'])('«%s» no lo dice → pregunta', async (title) => {
    expect(await first('Hoja1', [[title], ...list('Nombre, NIT, Teléfono')])).toEqual(ASKED);
  });

  it('un apellido o quien recomendó al cliente no hacen preguntar por toda la lista', async () => {
    const people = (name: string, note: string) => [['Nombre', 'Cédula', 'Celular', 'Notas'], [name, '1090000900', '3005550090', note], ['Luis Prueba', '52123456', '3005550091', 'Paga a tiempo']];
    for (const name of ['Carlos Barbero', 'Lucia Sa']) expect([name, await first('Hoja1', people(name, ''))]).toEqual([name, CUSTOMERS]);
    for (const note of ['vendedor lo recomendó', 'El vendedor la recomendó', 'Recomendado por la vendedora', 'Atendida por vendedor Ana']) expect([note, await first('Hoja1', people('Ana Prueba', note))]).toEqual([note, CUSTOMERS]);
    for (const name of ['Barbero Carlos', 'Carlos (barbero)', 'Carlos - Barbero', 'Carlos cajero', 'Bavaria SA', 'Lucia S.A.']) expect([name, await first('Hoja1', people(name, ''))]).toEqual([name, ASKED]);
    for (const note of ['vendedor', 'Barbero', 'Recomendado por Ana, es vendedor', 'Es vendedora, la recomendó Luis', 'Proveedor de quesos']) expect([note, await first('Hoja1', people('Ana Prueba', note))]).toEqual([note, ASKED]);
  });
});

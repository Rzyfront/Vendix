import { CustomersImportTargetAdapter } from '../../adapters/party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../adapters/products-import-target.adapter';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportCascadeService } from './import-cascade.service';
import { hasPayrollHeaders, hiddenSheetMayBePayroll } from './signatures';
import { RegistryCascadeTargetCatalog } from './target-catalog';

/**
 * u6-21 · listas cortas de proveedores, clientes y productos
 * (odd/tasks/importador-universal.md §18.4.1, R21-4).
 *
 * Como dueño que sube su lista de proveedores con solo Nombre y NIT, quiero
 * que Vendix la reconozca o me pregunte de qué es, para que no me cree
 * clientes que no existen.
 */
function realCatalog(): RegistryCascadeTargetCatalog {
  const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;
  const registry = new ImportTargetRegistry();
  registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
  registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
  registry.register(new ProductsImportTargetAdapter(inner('products'), {} as never, {} as never, {} as never));
  return new RegistryCascadeTargetCatalog(registry);
}

async function targetOf(name: string, rows: string[][], context_hint?: string) {
  const service = new ImportCascadeService(realCatalog(), { openBudget: jest.fn(), askPayload: jest.fn() } as never, { check: jest.fn(), charge: jest.fn() } as never, undefined, undefined, {});
  const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: name, rows });
  const result = await service.classify({
    store_id: 1, organization_id: 1, run_id: 1, run_public_id: '00000000-0000-4000-8000-000000000001', user_id: 1, revision: 1, attempt: 1, ai_disabled: true, context_hint,
    tables: [{ table_id: 't1', source_id: 1, table_key: 's1', locator: name, sheet_name: name, format: 'sheet', table }],
  } as never);
  const [out] = result.tables;
  return { key: out.target.key, asks: out.decisions.some((d) => d.kind === 'target' && d.status === 'open') };
}

const NAME_NIT = [['Nombre', 'NIT'], ['Distribuidora Andina SAS', '900123456'], ['Lácteos del Sur SAS', '901234567']];

describe('Clientes, Proveedores y Productos con pocas columnas (u6-21)', () => {
  it('lo que reemplaza a la llave sale del adaptador: el NIT vale por el código del proveedor', () => {
    const groups = Object.fromEntries(realCatalog().list().map((spec) => [spec.key, spec.required_groups]));
    expect(groups.suppliers).toContainEqual(['code', 'tax_id']);
  });

  it('hoja «Proveedores» con Nombre y NIT → Proveedores', async () => {
    expect(await targetOf('Proveedores', NAME_NIT)).toEqual({ key: 'suppliers', asks: false });
  });

  it('la misma con un nombre que no dice nada → pregunta el módulo, nunca Clientes sin preguntar', async () => {
    expect(await targetOf('Hoja1', NAME_NIT)).toEqual({ key: null, asks: true });
    expect(await targetOf('Clientes y proveedores', NAME_NIT)).toEqual({ key: null, asks: true });
  });

  it('una lista de clientes con NIT → Clientes', async () => {
    expect(await targetOf('Clientes', NAME_NIT)).toEqual({ key: 'customers', asks: false });
    expect(await targetOf('Hoja1', [['Nombres', 'Apellidos', 'NIT', 'Correo'], ['Ana', 'Ruiz', '900123456', 'ana@x.co'], ['Luis', 'Díaz', '901234567', 'luis@x.co']])).toEqual({
      key: 'customers',
      asks: false,
    });
  });

  it('QUI-1471 · «Productos» sin precio y con su proveedor no se va a Proveedores: se pregunta', async () => {
    for (const extra of [['Proveedor', 'Granos Andinos', 'Lácteos del Sur'], ['Precio proveedor', '25000', '31000']]) {
      const rows = [['Código', 'Nombre', extra[0]], ['A-1', 'Arroz', extra[1]], ['A-2', 'Leche', extra[2]]];
      const { key } = await targetOf('Productos', rows);
      expect([extra[0], key]).not.toEqual([extra[0], 'suppliers']);
    }
  });

  /** One optional column that suppliers know and customers do not is not a reason to be a supplier. */
  const OPTIONAL_ONLY: string[][] = [
    ['Nombre', 'NIT', 'Contacto', 'Teléfono'],
    ['Nombre', 'NIT', 'Teléfono', 'Celular'],
    ['Nombre', 'NIT', 'Celular', 'Correo', 'Notas'],
    ['Nombre', 'NIT', 'Condiciones de pago'],
  ];
  const VALUES: Record<string, string[]> = {
    Nombre: ['Distribuidora Andina SAS', 'Lácteos del Sur SAS'],
    'Nombre cliente': ['Distribuidora Andina SAS', 'Lácteos del Sur SAS'],
    'Nombre proveedor': ['Distribuidora Andina SAS', 'Lácteos del Sur SAS'],
    Código: ['C-01', 'C-02'],
    NIT: ['900123456', '901234567'],
    Contacto: ['Ana Ruiz', 'Luis Díaz'],
    Teléfono: ['6012345678', '6018765432'],
    Celular: ['3001234567', '3007654321'],
    Correo: ['ana@x.co', 'luis@x.co'],
    Notas: ['Paga a tiempo', 'Llamar antes'],
    'Condiciones de pago': ['30 días', '60 días'],
    Moneda: ['COP', 'COP'],
    'Días de entrega': ['3', '5'],
  };
  const list = (headers: string[]) => [headers, ...[0, 1].map((i) => headers.map((h) => VALUES[h][i]))];

  it.each(OPTIONAL_ONLY.map((headers) => [headers.join(' · '), headers] as const))('%s: manda el nombre de la hoja; sin él, se pregunta', async (_what, headers) => {
    expect(await targetOf('Clientes', list(headers))).toEqual({ key: 'customers', asks: false });
    expect(await targetOf('Proveedores', list(headers))).toEqual({ key: 'suppliers', asks: false });
    expect(await targetOf('Hoja1', list(headers))).toEqual({ key: null, asks: true });
    expect(await targetOf('Clientes y proveedores', list(headers))).toEqual({ key: null, asks: true });
  });

  it('una columna que dice «cliente» o «proveedor» vale como el nombre de la hoja', async () => {
    expect(await targetOf('Hoja1', list(['Nombre cliente', 'NIT', 'Teléfono', 'Notas']))).toEqual({ key: 'customers', asks: false });
    expect(await targetOf('Clientes', list(['Nombre cliente', 'NIT', 'Teléfono', 'Notas']))).toEqual({ key: 'customers', asks: false });
    expect(await targetOf('Hoja1', list(['Nombre proveedor', 'NIT', 'Teléfono']))).toEqual({ key: 'suppliers', asks: false });
    // The sheet says one and the column the other.
    expect(await targetOf('Clientes', list(['Nombre proveedor', 'NIT', 'Teléfono']))).toEqual({ key: null, asks: true });
  });

  it('con «Código»: sin nombre útil es de proveedores, que lo exige; en una hoja «Clientes» no', async () => {
    const headers = ['Código', 'Nombre', 'NIT', 'Teléfono'];
    expect(await targetOf('Hoja1', list(headers))).toEqual({ key: 'suppliers', asks: false });
    expect(await targetOf('Clientes', list(headers))).toEqual({ key: 'customers', asks: false });
  });

  it('el nombre dice un módulo y las columnas no son de él: pregunta, nunca elige el otro', async () => {
    expect(await targetOf('Clientes', list(['Nombre', 'NIT', 'Condiciones de pago', 'Moneda', 'Días de entrega']))).toEqual({ key: null, asks: true });
    expect(await targetOf('Proveedores', list(['Nombre', 'Teléfono', 'Correo']))).toEqual({ key: null, asks: true });
  });

  it('sin nombre útil, la pantalla desde la que se abrió desempata', async () => {
    const rows = list(['Nombre', 'NIT', 'Contacto', 'Teléfono']);
    expect(await targetOf('Hoja1', rows, 'customers')).toEqual({ key: 'customers', asks: false });
    expect(await targetOf('Hoja1', rows, 'suppliers')).toEqual({ key: 'suppliers', asks: false });
  });

  it('productos con código de barras y sin SKU → Productos', async () => {
    const rows = [['Nombre', 'Código de barras', 'Precio'], ['Café 500 g', '7701234567897', '12000'], ['Té verde', '7709876543210', '8000']];
    expect(await targetOf('Hoja1', rows)).toEqual({ key: 'products', asks: false });
  });
});

/**
 * u5-03a (de u6-21) · como dueño que subió un libro con la hoja de empleados
 * oculta, quiero que Vendix pida el permiso de nómina para abrir ese archivo,
 * para que nadie más vea esos datos.
 */
describe('Cédula abreviada: hoja oculta de empleados y lista visible de clientes (u5-03a)', () => {
  it.each(['CC', 'C.C.', 'C.C', 'cc', 'Doc', 'Doc.', 'Cédula'])('hoja oculta con Nombre, %s y Cargo → pide el permiso de nómina', (document) => {
    expect(hiddenSheetMayBePayroll({ headers: ['Nombre', document, 'Cargo'], sheet: 'Hoja3' })).toBe(true);
  });

  it('hoja oculta de clientes con CC y sin cargo → no lo pide', () => {
    expect(hiddenSheetMayBePayroll({ headers: ['Nombre', 'CC', 'Teléfono'], sheet: 'Hoja3' })).toBe(false);
  });

  it('lista visible de clientes con CC → es de Clientes y no pide el permiso de nómina', async () => {
    const headers = ['Nombres', 'Apellidos', 'CC', 'Correo'];
    expect(hasPayrollHeaders(headers)).toBe(false);
    expect(hasPayrollHeaders(['Nombre', 'CC', 'Cargo'])).toBe(false);
    expect(await targetOf('Clientes', [headers, ['Ana', 'Ruiz', '1020304050', 'ana@x.co'], ['Luis', 'Díaz', '1020304051', 'luis@x.co']])).toEqual({
      key: 'customers',
      asks: false,
    });
  });
});

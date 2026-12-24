import { CustomersImportTargetAdapter } from '../../adapters/party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../adapters/products-import-target.adapter';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportCascadeService } from './import-cascade.service';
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

async function targetOf(name: string, rows: string[][]) {
  const service = new ImportCascadeService(realCatalog(), { openBudget: jest.fn(), askPayload: jest.fn() } as never, { check: jest.fn(), charge: jest.fn() } as never, undefined, undefined, {});
  const [table] = new TableNormalizer({ today: '2026-12-13' }).normalize({ table_key: 's1', locator: name, rows });
  const result = await service.classify({
    store_id: 1, organization_id: 1, run_id: 1, run_public_id: '00000000-0000-4000-8000-000000000001', user_id: 1, revision: 1, attempt: 1, ai_disabled: true,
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

  it('productos con código de barras y sin SKU → Productos', async () => {
    const rows = [['Nombre', 'Código de barras', 'Precio'], ['Café 500 g', '7701234567897', '12000'], ['Té verde', '7709876543210', '8000']];
    expect(await targetOf('Hoja1', rows)).toEqual({ key: 'products', asks: false });
  });
});

import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import { IMPORT_DEFERRED_KINDS, type ImportFormatClass, type ImportTargetKey } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { DocumentLinesImportTarget } from '../document-lines/document-lines.import-target';
import { InventoryAdjustmentsImportTarget } from '../inventory-adjustments.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { OrgInventoryAdjustmentsImportTarget } from './org-inventory-adjustments.import-target';

/**
 * u3-19 · clasificación (D10, D11): al salir de `IMPORT_DEFERRED_KINDS`, el
 * archivo de ajustes con Tienda se reconoce sin IA y los archivos de stock de
 * una sola tienda siguen en su módulo.
 */

const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

/** The list as the parent leaves it when it integrates u3-19. */
const INTEGRATED = Object.fromEntries(Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'org_inventory_adjustments'));

interface Options {
  format?: ImportFormatClass;
  deferred?: object;
  context_hint?: ImportTargetKey;
  mine?: boolean;
}

const classify = async (rows: string[][], options: Options = {}) => {
  const registry = new ImportTargetRegistry();
  registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, new BulkColumnMapperService()));
  registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
  registry.register(new DocumentLinesImportTarget({} as never));
  if (options.mine ?? true) {
    registry.register(new OrgInventoryAdjustmentsImportTarget({} as never, {} as never, {} as never));
  }
  const service = new ImportCascadeService(
    new RegistryCascadeTargetCatalog(registry),
    forbidden('classifier (AI)'),
    forbidden('AI quota'),
    undefined,
    undefined,
    (options.deferred ?? INTEGRATED) as never,
  );
  const table = new TableNormalizer({ today: '2026-12-24' }).normalize({ table_key: 's1', locator: 's1', rows })[0];
  const result = await service.classify({
    run_id: 7,
    run_public_id: 'run7',
    revision: 1,
    attempt: 1,
    store_id: 11,
    organization_id: 5,
    user_id: 2,
    // No AI calls left: what R does not decide goes to the person.
    k_calls_used: 20,
    ...(options.context_hint ? { context_hint: options.context_hint } : {}),
    tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: options.format ?? 'sheet', table }],
  });
  return result.tables[0];
};

const FILE = [
  ['Tienda', 'Bodega', 'SKU', 'Cantidad', 'Motivo'],
  ['Tienda Norte', 'Bodega Norte', 'A1', '-3', 'Daño'],
  ['Tienda Sur', 'Bodega Sur', 'A2', '-4', 'Robo'],
];

describe('Ajustes de organización · deja de ser «aún no se importa aquí»', () => {
  it('con la clave en la lista sigue diferido; sin ella es `org_inventory_adjustments` con sus columnas y sin IA', async () => {
    expect((await classify(FILE, { deferred: IMPORT_DEFERRED_KINDS })).deferred_kind).toBe('org_inventory_adjustments');
    const t = await classify(FILE);
    expect(t.deferred_kind ?? null).toBeNull();
    expect(t.target).toMatchObject({ key: 'org_inventory_adjustments', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['store', 'location', 'sku', 'quantity', 'adjustment_type']);
  });

  it.each(['pdf', 'image'] as const)('la tabla de un %s se clasifica igual que la del Excel', async (format) => {
    const t = await classify(FILE, { format });
    expect(t.target).toMatchObject({ key: 'org_inventory_adjustments' });
    expect(t.column_map.map((c) => c.field)).toEqual(['store', 'location', 'sku', 'quantity', 'adjustment_type']);
  });

  it('abierto desde Ajustes de la organización, un archivo sin Tienda también es suyo', async () => {
    const t = await classify([['SKU', 'Bodega', 'Cantidad'], ['A1', 'Central', '3'], ['A2', 'Central', '4']], {
      context_hint: 'org_inventory_adjustments',
    });
    expect(t.target).toMatchObject({ key: 'org_inventory_adjustments' });
  });
});

describe('Cero regresión: los archivos de una tienda quedan donde estaban', () => {
  const FILES: Record<string, string[][]> = {
    conteo: [['SKU', 'Bodega', 'Cantidad', 'Costo unitario'], ['A1', 'Principal', '3', '100'], ['A2', 'Principal', '4', '200']],
    'conteo sin bodega': [['Código', 'Existencias'], ['A1', '3'], ['A2', '4']],
    'ajuste con motivo': [['SKU', 'Cantidad', 'Motivo'], ['A1', '-3', 'Daño'], ['A2', '-4', 'Robo']],
    'conteo con sucursal': [['SKU', 'Sucursal', 'Cantidad'], ['A1', 'Norte', '3'], ['A2', 'Norte', '4']],
    'conteo con sede': [['SKU', 'Sede', 'Cantidad'], ['A1', 'Norte', '3'], ['A2', 'Norte', '4']],
    productos: [['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad'], ['Tuerca', 'A1', '500', '100', '3'], ['Perno', 'A2', '600', '200', '4']],
    pedido: [['Pedido', 'SKU', 'Producto', 'Cantidad'], ['OC-7', 'A1', 'Tuerca', '3'], ['OC-7', 'A2', 'Perno', '4']],
  };
  const facts = (t: Awaited<ReturnType<typeof classify>>) => ({
    target: t.target,
    deferred: t.deferred_kind ?? null,
    columns: t.column_map.map((c) => c.field),
    decisions: t.decisions.map((d) => d.kind),
  });

  it.each(Object.entries(FILES))('%s', async (_name, rows) => {
    expect(facts(await classify(rows))).toEqual(facts(await classify(rows, { mine: false, deferred: IMPORT_DEFERRED_KINDS })));
  });
});

import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import { IMPORT_DEFERRED_KINDS, type ImportFormatClass, type ImportTargetKey } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { DocumentLinesImportTarget } from '../document-lines/document-lines.import-target';
import { ExpensesImportTarget } from '../expenses/expenses.import-target';
import { InventoryAdjustmentsImportTarget } from '../inventory-adjustments.import-target';
import { PriceTierOverridesImportTarget } from '../price-tier-overrides.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { PRODUCT_IMAGES_ZIP_HEADERS } from '../../extract/tabular/product-images-zip.reader';
import { forbidden } from './serials-images.fakes-spec';
import { SerialsImagesImportTargetsRegistrar } from './serials-images-import-targets.registrar';

/**
 * u3-17 · clasificación de seriales e imágenes (D10, D11, D20; S2, S19).
 *
 * Como persona que sube un archivo, quiero que el Importador reconozca solo
 * mi lista de IMEI o mi ZIP de fotos, para no decirle qué es.
 *
 * While the parent keeps both keys in `IMPORT_DEFERRED_KINDS` nothing is
 * offered; without them they are a destination, by rule and without AI. The
 * files of the other modules keep their classification.
 */
describe('u3-17 · seriales e imágenes dejan de ser diferidos (sin IA)', () => {
  /** The list as the parent leaves it when it integrates the unit. */
  const integrated = Object.fromEntries(
    Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'serial_numbers' && key !== 'product_images_zip'),
  );

  const catalog = (withUnit: boolean) => {
    const registry = new ImportTargetRegistry();
    registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, new BulkColumnMapperService()));
    registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
    registry.register(new ExpensesImportTarget({} as never, {} as never, {} as never, {} as never));
    registry.register(new PriceTierOverridesImportTarget({} as never, {} as never));
    registry.register(new DocumentLinesImportTarget({} as never));
    if (withUnit) new SerialsImagesImportTargetsRegistrar(registry, {} as never, {} as never, {} as never, {} as never).onModuleInit();
    return new RegistryCascadeTargetCatalog(registry);
  };

  const classify = async (rows: string[][], options: { format?: ImportFormatClass; deferred?: object; withUnit?: boolean } = {}) => {
    const cascade = new ImportCascadeService(
      catalog(options.withUnit ?? true),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      (options.deferred ?? integrated) as never,
    );
    const [table] = new TableNormalizer({ today: '2026-12-24' }).normalize({ table_key: 's1', locator: 's1', rows });
    const result = await cascade.classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 11,
      organization_id: 5,
      user_id: 2,
      // As the analysis of a file runs it.
      ai_disabled: true,
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: options.format ?? 'sheet', table }],
    });
    const found = result.tables.find((t) => t.table_id === 's1');
    if (!found) throw new Error('the table was not classified');
    return found;
  };

  const SERIALS = [
    ['SKU', 'Bodega', 'Serial', 'Garantía hasta'],
    ['CEL-001', 'Principal', '356938035643809', '2028-01-31'],
    ['CEL-001', 'Principal', '356938035643817', '2028-01-31'],
  ];
  const IMAGES = [[...PRODUCT_IMAGES_ZIP_HEADERS], ['CAM-001', 'CAM-001/1.jpg'], ['CAM-002', 'CAM-002/1.jpg']];

  it.each<ImportFormatClass>(['sheet', 'pdf', 'image'])('una lista de seriales leída de «%s» es de Seriales, con cada columna en su campo', async (format) => {
    const t = await classify(SERIALS, { format });
    expect(t.target).toMatchObject({ key: 'serial_numbers', decided_by: 'rule' });
    expect(t.movement).toMatchObject({ kind: 'create' });
    expect(t.column_map.map((c) => c.field)).toEqual(['sku', 'location', 'serial_number', 'warranty_expiry']);
    expect(t.deferred_kind ?? null).toBeNull();
  });

  it.each([
    [['Referencia', 'IMEI'], ['sku', 'serial_number']],
    [['Código', 'Número de serie'], ['sku', 'serial_number']],
  ])('también con los nombres de otras listas: %j', async (headers, fields) => {
    const t = await classify([headers, ['CEL-001', '356938035643809'], ['CEL-002', '356938035643817']]);
    expect(t.target).toMatchObject({ key: 'serial_numbers' });
    expect(t.column_map.map((c) => c.field)).toEqual(fields);
  });

  it('las fotos del ZIP son de Imágenes de productos', async () => {
    const t = await classify(IMAGES, { format: 'zip' });
    expect(t.target).toMatchObject({ key: 'product_images_zip', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['folder_sku', 'zip_path']);
  });

  it('mientras sigan en la lista de diferidos no se ofrecen: la lista de seriales dice que llega después', async () => {
    const serials = await classify([['SKU', 'Serial'], ['CEL-001', '356938035643809']], { deferred: IMPORT_DEFERRED_KINDS });
    expect(serials.deferred_kind).toBe('serial_numbers');
    expect(serials.target?.key ?? null).toBeNull();
    const images = await classify(IMAGES, { format: 'zip', deferred: IMPORT_DEFERRED_KINDS });
    expect(images.target?.key ?? null).not.toBe('product_images_zip');
  });

  it('los archivos de los demás módulos siguen igual', async () => {
    const cases: [ImportTargetKey, string[][]][] = [
      ['inventory_adjustments', [['SKU', 'Cantidad'], ['A1', '3'], ['A2', '4']]],
      ['inventory_adjustments', [['SKU', 'Bodega', 'Cantidad', 'Costo unitario'], ['A1', 'Principal', '3', '100'], ['A2', 'Principal', '4', '200']]],
      ['products', [['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad'], ['Tuerca', 'A1', '500', '100', '3'], ['Perno', 'A2', '600', '200', '4']]],
      ['products', [['Nombre', 'SKU', 'Precio', 'Imagen'], ['Tuerca', 'A1', '500', 'https://x.co/a.jpg'], ['Perno', 'A2', '600', 'https://x.co/b.jpg']]],
    ];
    for (const [key, rows] of cases) {
      const before = await classify(rows, { withUnit: false, deferred: IMPORT_DEFERRED_KINDS });
      const after = await classify(rows);
      expect(before.target).toMatchObject({ key });
      expect(after.target).toMatchObject({ key, decided_by: before.target?.decided_by });
      expect(after.column_map.map((c) => c.field)).toEqual(before.column_map.map((c) => c.field));
    }
  });
});

import { Workbook } from 'exceljs';
import { RequestContextService } from '@common/context/request-context.service';
import {
  EXENTO,
  fakeStore,
  IVA_19,
  product,
  stateOf,
  STORE_ID,
} from '../../../../testing/product-tax.test-helper';
import {
  ProductTaxExcelService,
  type TaxExcelChange,
} from './product-tax-excel.service';

describe('ProductTaxExcelService (QUI-1209, vía B)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Descarga, edita la columna «Impuesto nuevo» y devuelve el archivo. */
  async function edited(
    excel: ProductTaxExcelService,
    edits: Record<number, string | number>,
  ): Promise<Buffer> {
    const book = new Workbook();
    await book.xlsx.load((await excel.exportWorkbook()) as any);
    book.getWorksheet('Productos')?.eachRow((row) => {
      const id = Number(row.getCell(1).value);
      if (id in edits) row.getCell(6).value = edits[id];
    });
    return Buffer.from((await book.xlsx.writeBuffer()) as ArrayBuffer);
  }

  const items = (changes: TaxExcelChange[]) =>
    changes.map(({ product_id, tax_category_id, excluded, fingerprint }) => ({
      product_id,
      tax_category_id,
      excluded,
      fingerprint,
    }));

  it('exportar, editar 20 e importar aplica solo esos 20', async () => {
    const store = fakeStore(
      Array.from({ length: 50 }, (_, i) => product(i + 1, `Artículo ${i + 1}`, IVA_19)),
    );
    const excel = new ProductTaxExcelService(store.review);
    const edits = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [i + 1, 'Exento']),
    );
    const plan = await excel.preview(await edited(excel, edits));
    expect(plan).toMatchObject({ rows: 50, unchanged: 30, issues: [] });
    expect(plan.changes).toHaveLength(20);
    expect(store.update).not.toHaveBeenCalled();

    const result = await excel.apply({
      batch_id: plan.batch_id,
      items: items(plan.changes),
    });
    expect(result).toMatchObject({ applied: 20, failed: 0 });
    const taxes = store.products.map(
      (row) => stateOf(row).assignments[0].tax_category_id,
    );
    expect(taxes.slice(0, 20).every((id) => id === EXENTO.id)).toBe(true);
    expect(taxes.slice(20).every((id) => id === IVA_19.id)).toBe(true);
    const [entry] = await store.review.history();
    expect(entry).toMatchObject({
      via: 'excel',
      batch_id: plan.batch_id,
      products: 20,
      approved_by: 'Ana Prueba',
    });
  });

  it('la revisión no propone como segura la vuelta atrás de un Excel', async () => {
    const store = fakeStore([
      product(1, 'Leche condensada', EXENTO, { fiscal_category_code: 'LECHE' }),
      product(2, 'Lápiz labial', EXENTO, { fiscal_category_code: 'LAPICES' }),
    ]);
    const excel = new ProductTaxExcelService(store.review);
    const plan = await excel.preview(
      await edited(excel, { 1: 'IVA 19 %', 2: 'IVA 19 %' }),
    );
    expect(
      await excel.apply({ batch_id: plan.batch_id, items: items(plan.changes) }),
    ).toMatchObject({ applied: 2 });
    // El Excel cambia el impuesto y conserva la clasificación.
    expect(stateOf(store.products[0]).fiscal_category_code).toBe('LECHE');

    for (const item of (await store.review.review()).items) {
      expect(item).toMatchObject({
        change: null,
        confidence: 'media',
        lowers: true,
        doubt_for: 'tienda',
      });
      expect(item.doubt).toContain('hoy tiene otro impuesto');
    }
  });

  it('un archivo sin editar no cambia nada', async () => {
    const store = fakeStore([product(1, 'A', IVA_19), product(2, 'B')]);
    const excel = new ProductTaxExcelService(store.review);
    expect(await excel.preview(await excel.exportWorkbook())).toMatchObject({
      rows: 2,
      unchanged: 2,
      changes: [],
      issues: [],
    });
  });

  it('excluido no es lo mismo que exento, y se entiende lo escrito a mano', async () => {
    const store = fakeStore(
      [1, 2, 3, 4, 5].map((id) => product(id, `P${id}`, IVA_19)),
    );
    const excel = new ProductTaxExcelService(store.review);
    const plan = await excel.preview(
      await edited(excel, {
        1: 'Excluido de IVA',
        2: 'exento',
        3: '5%',
        4: 0.05,
        5: 'Sin impuesto',
      }),
    );
    expect(plan.issues).toEqual([]);
    expect(
      plan.changes.map((row) => [row.tax_category_id, row.excluded]),
    ).toEqual([
      [null, true],
      [10, false],
      [5, false],
      [5, false],
      [null, false],
    ]);
  });

  it('rechaza retenciones, tarifas que no existen y el 0 ambiguo', async () => {
    const store = fakeStore([1, 2, 3].map((id) => product(id, `P${id}`, IVA_19)));
    const excel = new ProductTaxExcelService(store.review);
    const plan = await excel.preview(
      await edited(excel, { 1: 'Retefuente 2,5 %', 2: 'IVA 16%', 3: '0%' }),
    );
    expect(plan.changes).toEqual([]);
    expect(plan.issues.map((row) => row.row)).toEqual([2, 3, 4]);
    expect(plan.issues[0].message).toContain('retención');
    expect(plan.issues[1].message).toContain('no está entre los impuestos');
    expect(plan.issues[2].message).toContain('Excluido');
  });

  it('una tienda sin responsabilidad de IVA no puede asignarlo', async () => {
    const store = fakeStore([product(1, 'P1')], { responsibilities: ['O-49'] });
    const excel = new ProductTaxExcelService(store.review);
    const plan = await excel.preview(await edited(excel, { 1: 'IVA 19 %' }));
    expect(plan.changes).toEqual([]);
    expect(plan.issues[0].message).toContain('no figura como responsable de IVA');
  });

  it('si el impuesto cambió después de descargar o de revisar, no lo pisa', async () => {
    const store = fakeStore([product(1, 'P1', IVA_19)]);
    const excel = new ProductTaxExcelService(store.review);
    const file = await edited(excel, { 1: 'Exento' });
    const plan = await excel.preview(file);
    store.products[0].product_tax_assignments = [];
    const late = await excel.apply({
      batch_id: plan.batch_id,
      items: items(plan.changes),
    });
    expect(late).toMatchObject({ applied: 0, failed: 1 });
    const again = await excel.preview(file);
    expect(again.changes).toEqual([]);
    expect(again.issues[0].message).toContain('Descarga uno nuevo');
  });

  it('un archivo sin las columnas necesarias se rechaza', async () => {
    const book = new Workbook();
    book.addWorksheet('Hoja').addRow(['Nombre', 'Precio']);
    const excel = new ProductTaxExcelService(fakeStore([]).review);
    await expect(
      excel.preview(Buffer.from((await book.xlsx.writeBuffer()) as ArrayBuffer)),
    ).rejects.toMatchObject({ errorCode: 'BULK_PROD_FILE_INVALID' });
  });
});

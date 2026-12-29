import { SalesHistoryColumns, saleKey, saleTotalOf, type SaleLineCells } from './sales-history-columns';

/**
 * u6-06 · qué columnas de un archivo dicen la factura y sus productos (§18.3).
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero que mis ventas
 * anteriores se entiendan como las exportó mi sistema, en una hoja o en dos,
 * para ver qué compró cada cliente sin arreglar el Excel.
 */
const line = (values: Partial<SaleLineCells>): SaleLineCells => ({ sku: 'A', name: null, quantity: null, unit_price: null, total: null, sale_total: null, ...values });

describe('Ventas anteriores · columnas (u6-06)', () => {
  it.each([
    [['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Vendedor'], true, false],
    [['Factura', 'Fecha', 'NIT cliente', 'SKU', 'Producto', 'Cantidad', 'Precio', 'Total'], true, true],
    [['No. Factura', 'Código', 'Descripción', 'Cant.', 'Valor unitario'], true, true],
    [['Número', 'Referencia', 'Cantidad'], true, true],
    [['Fecha factura', 'Total factura', 'Cliente'], false, false],
    // What it is about says nothing of its products.
    [['Factura', 'Cliente', 'Descripción', 'Total'], true, false],
    [['Factura de compra', 'SKU', 'Cantidad'], false, true],
  ])('%j: con número %s, con productos %s', (headers, number, lines) => {
    const columns = new SalesHistoryColumns(headers);
    expect([columns.hasNumber, columns.hasLines]).toEqual([number, lines]);
  });

  it('el prefijo en su columna es parte del número, y no se repite si ya viene en él', () => {
    const columns = new SalesHistoryColumns(['Prefijo', 'Factura', 'Total']);
    expect(columns.numberOf(['FV', '120', '1'])).toEqual({ text: 'FV-120', key: 'FV-120', bare: '120' });
    expect(columns.numberOf(['FV', 'FV-120', '1'])).toMatchObject({ text: 'FV-120' });
    expect(columns.numberOf(['FV', '', '1'])).toBeNull();
  });

  it('el mismo número escrito de otra forma es la misma factura; otro número no', () => {
    expect(new Set(['FV-0120', 'fv 120', 'FV120'].map(saleKey)).size).toBe(1);
    expect(saleKey('FV-1-20')).not.toBe(saleKey('FV-120'));
    expect(saleKey('POS-120')).not.toBe(saleKey('FV-120'));
  });

  it('lee la línea con sus cifras como las escribe Excel o un CSV de Colombia, y no toma el «Total» de abajo por un producto', () => {
    const headers = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Precio unitario', 'Total'];
    const excel = new SalesHistoryColumns(headers, [['FV-1', 'A-1', 'Café', '2', '1,235.50', '2,471.00']], true);
    expect(excel.lineOf(['FV-1', 'A-1', 'Café', '2', '1,235.50', '2,471.00'])).toEqual({ sku: 'A-1', name: 'Café', quantity: 2, unit_price: 1235.5, total: 2471, sale_total: null });
    const csv = new SalesHistoryColumns(headers, [['FV-1', 'A-1', 'Café', '2', '1.235,50', '2.471,00']]);
    expect(csv.lineOf(['FV-1', 'A-1', 'Café', '2', '1.235,50', '2.471,00'])).toMatchObject({ unit_price: 1235.5, total: 2471 });
    expect(csv.lineOf(['', '', 'Total', '2', '', '2.471,00'])).toBeNull();
    expect(csv.lineOf(['FV-1', '', '', '', '', '10'])).toBeNull();
  });

  describe('total de la venta', () => {
    it('suma el de cada línea', () => {
      expect(saleTotalOf([line({ quantity: 2, unit_price: 100, total: 200 }), line({ quantity: 1, unit_price: 50, total: 50 })])).toEqual({ total: 250, by_line: true });
      // Two lines that cost the same are two lines.
      expect(saleTotalOf([line({ quantity: 1, unit_price: 50, total: 50 }), line({ quantity: 1, unit_price: 50, total: 50 })])).toEqual({ total: 100, by_line: true });
    });

    it('no multiplica el de la factura repetido en cada fila, ni pierde el que viene solo en la primera', () => {
      expect(saleTotalOf([line({ quantity: 2, unit_price: 100, total: 250 }), line({ quantity: 1, unit_price: 50, total: 250 })])).toEqual({ total: 250, by_line: false });
      expect(saleTotalOf([line({ quantity: 2, unit_price: 100, total: 250 }), line({ quantity: 1, unit_price: 50 })])).toEqual({ total: 250, by_line: false });
      expect(saleTotalOf([line({ total: 200, sale_total: 250 }), line({ total: 50, sale_total: 250 })])).toEqual({ total: 250, by_line: true });
    });

    it('lo que el archivo no dice no se inventa', () => {
      expect(saleTotalOf([])).toEqual({ total: null, by_line: true });
      expect(saleTotalOf([line({ quantity: 2, unit_price: 100 })]).total).toBeNull();
      // Of each line or of the sale: nothing tells.
      expect(saleTotalOf([line({ total: 250 }), line({ total: 250 })]).total).toBeNull();
      // One line without its total.
      expect(saleTotalOf([line({ quantity: 1, unit_price: 50, total: 50 }), line({ quantity: 1, unit_price: 30, total: 30 }), line({})]).total).toBeNull();
    });
  });
});

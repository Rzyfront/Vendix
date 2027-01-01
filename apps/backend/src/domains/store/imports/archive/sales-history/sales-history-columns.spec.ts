import { ImportArchiveIndexer } from '../import-archive-index';
import { CustomerSalesHistoryService } from './customer-sales-history.service';
import { SalesHistoryColumns, isOfReturns, mentionsReturns, saleKey, saleTotalOf, settledLines, type SaleLineCells } from './sales-history-columns';

/**
 * u6-06 · qué columnas de un archivo dicen la factura y sus productos (§18.3).
 *
 * Como dueño de un negocio que se cambió a Vendix, quiero que mis ventas
 * anteriores se entiendan como las exportó mi sistema, en una hoja o en dos,
 * para ver qué compró cada cliente sin arreglar el Excel.
 */
const line = (values: Partial<SaleLineCells>): SaleLineCells => ({ sku: 'A', name: null, quantity: null, unit_price: null, total: null, sale_total: null, subtotal: null, tax: null, discount: null, ...values });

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

  it.each([
    ['No.', true], ['N°', true], ['Número', true], ['Orden', true], ['Consecutivo', true], ['Documento', true], ['Número de pedido', true], ['Folio', true],
    ['Factura', false], ['No. factura', false], ['Comprobante', false], ['Número de recibo', false], ['Tiquete', false], ['No. venta', false],
  ])('«%s»: puede ser el número de cualquier cosa, %s', (header, generic) => {
    const columns = new SalesHistoryColumns([header, 'SKU', 'Cantidad']);
    expect([columns.hasNumber, columns.genericNumber]).toEqual([true, generic]);
  });

  // «Total…» after the number, the date and the customer; each one with its figure.
  it.each<[string, string | null, boolean]>([
    ['Total costo=600|Total venta=1190|Utilidad=590', '1190.0000', false],
    ['Total bruto=1000|IVA=190|Total=1190', '1190.0000', false],
    ['Total bruto=1000|Total descuentos=0|Total IVA=190|Total neto=1190', '1190.0000', false],
    ['Total gravado=1000|Total exento=0|Total=1190', '1190.0000', false],
    ['Total efectivo=190|Total tarjeta=1000|Total=1190', '1190.0000', false],
    ['Total pagado=500|Total factura=1190', '1190.0000', false],
    ['Total propina=100|Total factura=1190', '1190.0000', false],
    // The one of the invoice, not the one before its tax nor the one of its order.
    ['Total neto=1000|IVA=190|Total=1190', '1190.0000', false],
    ['Total pedido=1500|Total factura=1190', '1190.0000', false],
    // As the index has it.
    ['Total=1190', '1190.0000', false],
    ['Valor=1190', '1190.0000', false],
    ['Total compra=1190', '1190.0000', false],
    ['Total pagado=500|Valor=1190', '1190.0000', false],
    // None is clear: it is said, and none is shown.
    ['Total bruto=1000|Total descuentos=100', null, true],
    ['Total costo=600|Total bruto=1000', null, true],
    ['Total venta=1000|Total a pagar=1190', null, true],
    ['Total venta=1190|Total a pagar=1190', '1190.0000', false],
    ['Total costo=600', null, false],
    ['Total costo=600|Total venta=', null, false],
  ])('hoja con una fila por venta, «%s»: su total es %s', (cells, total, unclear) => {
    const said = cells.split('|').map((cell) => cell.split('='));
    const headers = ['Factura', 'Fecha', 'NIT cliente', ...said.map(([header]) => header)];
    const row = ['FV-1', '2025-03-01', '52123456', ...said.map(([, value]) => value)];
    const columns = new SalesHistoryColumns(headers, [row]);
    const indexed = new ImportArchiveIndexer(headers, [row], false, { secret: 's', store_id: 1 }).read(row).total;
    expect(columns.headTotalOf(row, indexed)).toEqual({ total, unclear });
    // Without the row, what the index has is only taken when it is that one.
    if (columns.indexedTotal) expect(indexed).toBe(total);
  });

  it('qué hoja habla de devoluciones, y cuál trae solo devoluciones', () => {
    const lines = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Total'];
    const both = (name: string, columns = lines, rows: string[][] = []) => [mentionsReturns(name, columns), isOfReturns(name, columns, rows)];
    for (const name of ['Devoluciones', 'ventas.xlsx · Devoluciones', 'Devoluciones de ventas', 'Devoluciones en ventas', 'Notas crédito de facturas', 'Facturas devueltas', 'Garantías', 'Cambios', 'Cambios de producto', 'Notas de crédito', 'Productos devueltos']) expect([name, ...both(name)]).toEqual([name, true, true]);
    for (const name of ['Detalle', 'Ventas', 'devoluciones.xlsx · Detalle']) expect([name, ...both(name)]).toEqual([name, false, false]);
    // What was sold is there too: it is not left out.
    for (const name of ['Ventas y devoluciones', 'Ventas sin devoluciones', 'Ventas 2024 y devoluciones', 'Ventas netas sin devoluciones', 'Ventas / Devoluciones', 'Devoluciones / Ventas', 'Ventas netas de devoluciones', 'Ventas cambio de aceite', 'Cambios de aceite']) expect([name, isOfReturns(name, lines, [])]).toEqual([name, false]);
    // What the cash register gave back, and a currency.
    expect(both('Detalle', [...lines, 'Cambio', 'Tipo de cambio'])).toEqual([false, false]);
  });

  it.each<[string, string[], string[], boolean]>([
    ['Hoja1', ['Factura', 'Total', 'Motivo devolución'], ['', '', ''], false],
    ['Hoja1', ['Factura', 'Total', 'Motivo devolución'], ['', 'Dañado', ''], false],
    ['Hoja1', ['Factura', 'Total', 'Motivo devolución'], ['Dañado', 'Vencido', 'Talla'], true],
    ['Ventas', ['Factura', 'Total', 'Motivo devolución'], ['Dañado', 'Vencido', 'Talla'], false],
    ['Hoja1', ['Factura', 'Total', 'Valor devolución'], ['0', '0.00', '$ 0'], false],
    ['Hoja1', ['Factura', 'Total', 'Valor devolución'], ['500', '900', '100'], true],
    ['Hoja1', ['Factura', 'Total', 'Valor devuelto'], ['500', '900', '100'], false],
    ['Hoja1', ['Factura', 'Fecha', 'Fecha devolución'], ['2025-03-04', '2025-03-05', '2025-03-06'], false],
    ['Hoja1', ['Factura', 'Producto', 'Fecha devolución'], ['2025-03-04', '2025-03-05', '2025-03-06'], true],
    ['Hoja1', ['Factura', 'Producto', 'Cantidad devuelta'], ['1', '2', '1'], true],
    ['Hoja1', ['Factura', 'Cantidad', 'Cantidad devuelta'], ['1', '2', '1'], false],
  ])('«%s» con %j y %j en su última columna: ¿es de devoluciones? %s', (name, columns, values, returns) => {
    const rows = values.map((value, i) => [`FV-${i + 1}`, '2', value]);
    expect(isOfReturns(name, columns, rows)).toBe(returns);
    // The total at the bottom says nothing.
    expect(isOfReturns(name, columns, [...rows, ['', '6', '']])).toBe(returns);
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
    expect(excel.lineOf(['FV-1', 'A-1', 'Café', '2', '1,235.50', '2,471.00'])).toEqual({ sku: 'A-1', name: 'Café', quantity: 2, unit_price: 1235.5, total: 2471, sale_total: null, subtotal: null, tax: null, discount: null });
    const csv = new SalesHistoryColumns(headers, [['FV-1', 'A-1', 'Café', '2', '1.235,50', '2.471,00']]);
    expect(csv.lineOf(['FV-1', 'A-1', 'Café', '2', '1.235,50', '2.471,00'])).toMatchObject({ unit_price: 1235.5, total: 2471 });
    expect(csv.lineOf(['', '', 'Total', '2', '', '2.471,00'])).toBeNull();
    expect(csv.lineOf(['FV-1', '', '', '', '', '10'])).toBeNull();
  });

  it('el número es el de la factura, aunque antes venga el del pedido', () => {
    const order = new SalesHistoryColumns(['Pedido', 'Fecha', 'Factura', 'Total']);
    expect(order.numberOf(['P-5', '2025-03-01', 'FV-1', '1'])).toMatchObject({ text: 'FV-1' });
    expect(order.indexed).toBe(false);
    expect(new SalesHistoryColumns(['Factura', 'Pedido']).indexed).toBe(true);
    expect(new SalesHistoryColumns(['Pedido', 'Total']).numberOf(['P-5', '1'])).toMatchObject({ text: 'P-5' });
  });

  it('reconoce el documento del cliente, y no el del vendedor', () => {
    const columns = new SalesHistoryColumns(['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Cédula vendedor', 'Vendedor']);
    const documents = new Set(['52123456']);
    expect(columns.isOf(['FV-1', '', '52.123.456', 'Laura', '1', '10203040', 'Ana'], documents)).toBe(true);
    expect(columns.isOf(['FV-1', '', '', 'Consumidor final', '1', '52123456', 'Laura'], documents)).toBeNull();
    expect(columns.isOf(['FV-1', '', '99999999', 'Otro', '1', '52123456', 'Laura'], documents)).toBe(false);
    expect([columns.mayBeOfSomebodyElse, new SalesHistoryColumns(['Factura', 'NIT cliente', 'Vendedor']).mayBeOfSomebodyElse]).toEqual([true, false]);
  });

  describe('total de la venta', () => {
    const same = (count: number, values: Partial<SaleLineCells>) => Array.from({ length: count }, () => line({ quantity: 1, unit_price: 1000, ...values }));

    it.each<[string, SaleLineCells[], number]>([
      ['IVA del 19 % en dos productos del mismo precio', same(2, { total: 1190 }), 2380],
      ['lo mismo con su columna «IVA»', same(2, { total: 1190, tax: 190 }), 2380],
      ['lo mismo con «Subtotal» e «IVA»', same(2, { subtotal: 1000, tax: 190, total: 1190 }), 2380],
      ['tres productos del mismo precio', same(3, { total: 1190 }), 3570],
      ['10 % de descuento', same(2, { total: 900 }), 1800],
      ['la mitad de descuento, con su columna', same(2, { discount: 500, total: 500 }), 1000],
      ['el descuento en porcentaje', same(2, { discount: 50, total: 500 }), 1000],
      ['totales distintos con IVA', [...same(1, { total: 1190 }), ...same(1, { quantity: 2, total: 2380 })], 3570],
      ['precios distintos cuyo IVA los iguala', [line({ quantity: 1, unit_price: 1000, tax: 190, total: 1190 }), line({ quantity: 1, unit_price: 1190, tax: 0, total: 1190 })], 2380],
      ['una sola línea', same(1, { total: 1190 }), 1190],
    ])('el total es de cada línea: %s', (_, lines, total) => {
      expect(saleTotalOf(lines)).toEqual({ total, by_line: true });
    });

    it.each<[string, SaleLineCells[], number]>([
      ['con IVA', [line({ quantity: 2, unit_price: 100, total: 297.5 }), line({ quantity: 1, unit_price: 50, total: 297.5 })], 297.5],
      ['con IVA, y los productos cuestan lo mismo', same(2, { total: 2380 }), 2380],
      ['con el «Subtotal» y el «IVA» también de la factura', same(2, { subtotal: 2000, tax: 380, total: 2380 }), 2380],
      ['con el «IVA» de cada línea', same(2, { tax: 190, total: 2380 }), 2380],
      ['con descuento', same(2, { total: 1800 }), 1800],
      ['con el descuento de la factura', same(2, { discount: 1000, total: 1000 }).map((l, i) => ({ ...l, unit_price: i ? 500 : 1500 })), 1000],
      ['con un producto sin precio', [...same(1, { total: 5000 }), line({ total: 5000 })], 5000],
    ])('el total repetido es de la factura: %s', (_, lines, total) => {
      expect(saleTotalOf(lines)).toEqual({ total, by_line: false });
    });

    it.each<[string, SaleLineCells[]]>([
      ['sin cantidad ni precio', [line({ total: 250 }), line({ total: 250 })]],
      ['un producto sin precio, y el total cabe en el otro', [...same(1, { total: 1190 }), line({ total: 1190 })]],
      ['no cuadra ni con cada línea ni con la suma', same(2, { total: 400 })],
      ['cuadra con las dos', same(2, { discount: 50, total: 1000 })],
      ['«Subtotal» e «IVA» repetidos, sin precio', [line({ subtotal: 1000, tax: 190, total: 1190 }), line({ subtotal: 1000, tax: 190, total: 1190 })]],
    ])('si caben las dos lecturas, o ninguna, no hay total: %s', (_, lines) => {
      expect(saleTotalOf(lines)).toEqual({ total: null, by_line: null });
    });

    it.each([
      [['Subtotal', 'IVA', 'Total'], ['1000', '190', '1190']],
      [['Valor unitario', 'IVA', 'Valor total'], ['1000', '19%', '1190']],
      [['Precio unitario', 'Descuento', 'Valor IVA', 'Total línea'], ['1000', '0', '190', '1190']],
    ])('lee esas cifras del archivo: %j', (headers, cells) => {
      const columns = new SalesHistoryColumns(['Factura', 'Producto', 'Cantidad', ...headers]);
      const other = headers[0] === 'Subtotal' ? ['2000', '380', '2380'] : cells;
      const lines = [cells, other].map((row, i) => columns.lineOf(['FV-1', `Producto ${i}`, '1', ...row])!);
      expect(saleTotalOf(lines)).toEqual({ total: headers[0] === 'Subtotal' ? 3570 : 2380, by_line: true });
      expect(lines[0].tax).not.toBeNull();
    });

    it('si el total de cada línea no trae su IVA, el de la compra sí; si ya lo trae, no se suma otra vez', () => {
      const of = (rows: [number, number, number, number][]) => rows.map(([quantity, unit_price, tax, total]) => line({ quantity, unit_price, tax, total }));
      expect(saleTotalOf(of([[1, 1000, 190, 1000], [2, 500, 190, 1000]]))).toEqual({ total: 2380, by_line: true });
      expect(saleTotalOf(of([[1, 1000, 190, 1000], [1, 500, 0, 500]]))).toEqual({ total: 1690, by_line: true });
      expect(saleTotalOf(of([[1, 1000, 190, 1190], [1, 500, 95, 595]]))).toEqual({ total: 1785, by_line: true });
      // The price has it inside, and the file only says how much of it is.
      expect(saleTotalOf(of([[1, 1190, 190, 1190], [1, 500, 79.83, 500]]))).toEqual({ total: 1690, by_line: true });
      expect(saleTotalOf(of([[1, 1000, 19, 1000], [1, 500, 19, 500]]))).toEqual({ total: 1500, by_line: true });
    });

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

    it('con el total que dice la hoja de ventas se sabe de quién es el repetido', () => {
      const twice = [line({ total: 250 }), line({ total: 250 })];
      expect(saleTotalOf(twice, 250)).toEqual({ total: 250, by_line: false });
      expect(saleTotalOf(twice, 500)).toEqual({ total: 500, by_line: true });
      expect(saleTotalOf(twice, 900)).toEqual({ total: 900, by_line: null });
    });

    const read = (total: string, rows: string[][]) => {
      const columns = new SalesHistoryColumns(['Factura', 'Producto', 'Cantidad', 'Precio unitario', ...total.split('+')]);
      return rows.map((row, i) => columns.lineOf(['FV-1', `Producto ${i}`, ...row])!);
    };

    it.each(['Total', 'Total venta', 'Valor total venta', 'Total pedido', 'Total Factura', 'Precio total', 'Importe total', 'Total neto', 'Total con IVA'])(
      '«%s» distinto en cada fila es el de cada producto',
      (header) => {
        const lines = read(header, [['2', '1000', '2000'], ['1', '500', '500']]);
        expect(saleTotalOf(lines)).toEqual({ total: 2500, by_line: true });
        expect(settledLines(lines).map((l) => l.total)).toEqual([2000, 500]);
      },
    );

    it('«Total venta» repetido es de la compra, salvo que sea lo que cuesta cada producto', () => {
      expect(saleTotalOf(read('Total venta', [['2', '1000', '2500'], ['1', '500', '2500']]))).toMatchObject({ total: 2500 });
      expect(saleTotalOf(read('Total venta', [['1', '1000', '1000'], ['1', '1000', '1000']]))).toEqual({ total: 2000, by_line: true });
      expect(saleTotalOf(read('Total venta', [['1', '1000', '2000'], ['1', '1000', '2000']]))).toMatchObject({ total: 2000 });
    });

    it('con «Total» y «Total venta» distintos en cada fila: se suman si dicen lo mismo, y si no, no hay total', () => {
      expect(saleTotalOf(read('Total+Total venta', [['2', '1000', '2000', '2000'], ['1', '500', '500', '500']]))).toEqual({ total: 2500, by_line: true });
      const other = read('Total+Total venta', [['2', '1000', '2000', '9000'], ['1', '500', '500', '7000']]);
      expect(saleTotalOf(other)).toEqual({ total: null, by_line: null });
      // The sheet of sales says it.
      expect(saleTotalOf(other, 2500)).toEqual({ total: 2500, by_line: true });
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

  describe('CustomerSalesHistoryService cursor fail-closed (M2)', () => {
    it('rechaza firmar o validar cursores cuando falta IMPORT_ARCHIVE_SECRET fuera de dev/test', () => {
      const prevEnv = process.env.NODE_ENV;
      const prevSecret = process.env.IMPORT_ARCHIVE_SECRET;
      process.env.NODE_ENV = 'production';
      delete process.env.IMPORT_ARCHIVE_SECRET;
      try {
        const access = { context: () => ({ store_id: 1, user_id: 2 }) };
        const service = new CustomerSalesHistoryService({} as never, access as never, {} as never, {} as never);
        expect(() => (service as any).cursorTo(10, { entry_date: '2025-01-01', archive_id: 1, row_number: 2 })).toThrow();
        const forged = Buffer.from(`2025-01-01:1:2:${'a'.repeat(32)}`, 'utf8').toString('base64url');
        expect(() => (service as any).cursorFrom(10, forged)).toThrow();
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevSecret === undefined) delete process.env.IMPORT_ARCHIVE_SECRET;
        else process.env.IMPORT_ARCHIVE_SECRET = prevSecret;
      }
    });
  });
});

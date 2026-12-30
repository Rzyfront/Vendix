import { computeNitDv } from '@common/utils/nit.util';
import { ImportPersonDocument, ImportPersonRows } from './import-person-matcher';

/**
 * u6-14 · encontrar a una persona por su documento (§18.2; S20).
 *
 * Como dueño de una tienda, quiero que al borrar a una persona se encuentre su
 * documento como sea que lo escribió el otro sistema, y nunca el de otra.
 */
const of = (document: string): ImportPersonDocument => ImportPersonDocument.of(document)!;

describe('El documento en un texto (u6-14)', () => {
  it.each([
    '52123456', '52.123.456', '52,123,456', '52 123 456', '52-123-456', "52'123'456", 'CC 52123456', 'C52123456', '79555666,52123456', '79.555.666,52.123.456', '52123456,79555666', '0052123456', 'pagó Laura (52123456)',
    '5.2123456E+07', '52123456.0', 'cc:52.123.456, tel 300', `52123456${computeNitDv('52123456')}`, `52.123.456-${computeNitDv('52123456')}`,
  ])('52123456 está en «%s»', (text) => expect(of('52.123.456').isIn(text)).toBe(true));

  it.each(['152123456', '521234567', '52.123.456.000', '1.052.123.456', '-74.52123456', '0,52123456', '52123', '52-123.456', '', '5212345'])('no está en «%s»', (text) => {
    // «521234567» only has the check digit stuck when it is that one.
    if (text === '521234567') expect(computeNitDv('52123456')).not.toBe('7');
    expect(of('52123456').isIn(text)).toBe(false);
  });

  it.each(['900123456', '900.123.456-8', 'C900123456', `900123456${computeNitDv('900123456')}`, 'NIT 900 123 456'])('el NIT 900123456 está en «%s»', (text) => {
    expect(of('900.123.456').isIn(text)).toBe(true);
  });

  it('escrito con su dígito de verificación pegado es el mismo NIT', () => {
    expect(of(`900123456${computeNitDv('900123456')}`).canonical).toBe('900123456');
    expect(of('1118860776').canonical).toBe('1118860776');
  });

  it('un pasaporte con letras también, con sus separadores', () => {
    const passport = of('AB-123456');
    expect(passport.isIn('Pasaporte ab 123456')).toBe(true);
    expect(passport.isIn('XAB123456')).toBe(false);
  });

  it.each(['', 'Laura', '123', '1234'])('«%s» no es un documento completo', (text) => expect(ImportPersonDocument.of(text)).toBeNull());

  it('la búsqueda rápida en el texto crudo no deja pasar ninguna', () => {
    expect(of('52123456').maybeIn('{"n":2,"c":["a","52.123.456"]}')).toBe(true);
    expect(of('52123456').maybeIn('{"n":2,"c":["a","5.2123456E+07"]}')).toBe(true);
    expect(of('AB123456').maybeIn('{"n":2,"c":["\\nAB123456"]}')).toBe(true);
    expect(of('52123456').maybeIn('{"n":2,"c":["a","99.123.456"]}')).toBe(false);
  });
});

describe('De quién es cada fila (u6-14)', () => {
  const find = (columns: string[], cells: string[], raw?: Record<string, unknown>) => new ImportPersonRows(columns, of('52123456')).find(cells, raw);
  const SALES = ['Factura', 'NIT cliente', 'Cliente', 'Total', 'Vendedor', 'Cédula vendedor', 'Observaciones'];

  it('del cliente: se va entera', () => {
    expect(find(SALES, ['FV-1', '52.123.456', 'Laura Gómez', '1000', 'Ana', '79111222', ''])).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    ['CardCode', ['CardCode', 'CardName', 'DocTotal'], ['C52123456', 'Laura Gómez', '1000']],
    ['Recibí de', ['Recibo', 'Recibí de', 'Valor'], ['RC-1', 'Laura Gómez CC 52.123.456', '1000']],
    ['una nota que también dice el nombre de la fila', ['Fecha', 'Cliente', 'Observaciones'], ['2024-01-01', 'Laura Gómez', 'Laura Gómez, cédula 52123456']],
    ['el código de una lista de personas', ['Código', 'Nombre', 'Teléfono', 'Dirección'], ['52123456', 'Laura Gómez', '3001112233', 'Calle 1']],
  ])('en una columna que no lo nombra (%s): también', (_where, columns, cells) => {
    expect(find(columns, cells)).toEqual({ role: 'party', cells: [] });
  });

  it('el número cortado por el formato también cuenta', () => {
    expect(find(['Cliente', 'Código cliente'], ['Laura', '5,21E+07'], { 1: 52123456 })).toEqual({ role: 'party', cells: [] });
  });

  it('como vendedora de otro: la fila sigue y solo se van sus dos celdas', () => {
    expect(find(SALES, ['FV-1', '79555666', 'Pedro Ruiz', '1000', 'Laura Gómez', '52123456', ''])).toEqual({ role: 'mention', cells: [4, 5] });
  });

  it('en la nota de la venta de otro: solo la nota', () => {
    expect(find(SALES, ['FV-1', '79555666', 'Pedro Ruiz', '1000', 'Ana', '', 'lo recoge 52123456'])).toEqual({ role: 'mention', cells: [6] });
  });

  it.each([
    ['un total', ['FV-1', '79555666', 'Pedro', '52123456', 'Ana', '', '']],
    ['el número de la factura de otro', ['FV-52123456', '79555666', 'Pedro', '10', 'Ana', '', '']],
  ])('la misma cifra en %s no es esa persona', (_what, cells) => expect(find(SALES, cells)).toBeNull());

  it('otra línea de su factura no es de nadie más; la de otro cliente sí', () => {
    const rows = new ImportPersonRows(SALES, of('52123456'));
    const names = new Set(['gomez laura']);
    expect(rows.isOfNobodyElse(['FV-1', '', '', '10', 'Ana', '', ''], names)).toBe(true);
    expect(rows.isOfNobodyElse(['FV-1', '', 'GOMEZ LAURA', '10', 'Ana', '', ''], names)).toBe(true);
    expect(rows.isOfNobodyElse(['FV-1', '79555666', '', '10', 'Ana', '', ''], names)).toBe(false);
    expect(rows.isOfNobodyElse(['FV-1', '', 'Pedro Ruiz', '10', 'Ana', '', ''], names)).toBe(false);
  });

  // ─── La fila es de su tercero, no de quien lo atendió ───────────────────

  it.each([
    ['Cédula empleado', ['Factura', 'NIT cliente', 'Cliente', 'Total', 'Empleado', 'Cédula empleado'], ['FV-1', '79555666', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], [4, 5]],
    ['Cédula empleado, sin NIT del cliente', ['Factura', 'NIT cliente', 'Cliente', 'Total', 'Empleado', 'Cédula empleado'], ['FV-1', '', 'Marta Díaz', '100', 'Laura Gómez', '52123456'], [4, 5]],
    ['la cédula al lado del empleado', ['Factura', 'Cliente', 'Total', 'Empleado', 'Cédula'], ['FV-1', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], [3, 4]],
    ['la cédula al lado del mensajero', ['Factura', 'Cliente', 'Total', 'Mensajero', 'Cédula'], ['FV-1', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'], [3, 4]],
    ['la cédula antes del empleado', ['Factura', 'Cédula', 'Empleado', 'Cliente'], ['FV-1', '52123456', 'Laura Gómez', 'Pedro Ruiz'], [1, 2]],
    ['la cédula después del cargo', ['Factura', 'Cliente', 'Empleado', 'Cargo', 'Cédula'], ['FV-1', 'Pedro Ruiz', 'Laura Gómez', 'Cajera', '52123456'], [2, 4]],
    ['Empleado, en una factura con NIT', ['Factura', 'NIT', 'Total', 'Empleado'], ['FV-1', '79555666', '100', 'Laura Gómez 52123456'], [3]],
    ['Empleado, en una venta sin cliente', ['Factura', 'Fecha', 'Total', 'Empleado', 'Cédula empleado'], ['FV-1', '2024-01-01', '100', 'Laura Gómez', '52123456'], [3, 4]],
    ['Mensajero, con CardCode', ['DocNum', 'CardCode', 'CardName', 'DocTotal', 'Mensajero'], ['1', 'C79555666', 'Pedro Ruiz', '100', 'Laura Gómez 52123456'], [4]],
    ['una nota y nada más', ['Fecha', 'Observaciones'], ['2024-01-01', 'cédula 52123456'], [1]],
    ['Teléfono y cédula del mensajero', ['Cliente', 'Mensajero', 'Cédula mensajero', 'Teléfono mensajero'], ['Pedro Ruiz', 'Laura', '52123456', '300111'], [1, 2, 3]],
  ] as [string, string[], string[], number[]][])('en la fila de otro (%s): solo se quitan sus celdas', (_where, columns, cells, erased) => {
    expect(find(columns, cells)).toEqual({ role: 'mention', cells: erased });
  });

  it.each([
    'Mensajero', 'Recibido por', 'Entregado a', 'Autoriza', 'Elaborado por', 'Creado por', 'Repartidor', 'Domiciliario', 'Técnico', 'Atendido por', 'Aprobado por',
  ])('«%s» nunca vacía la venta de otro', (header) => {
    expect(find(['Factura', 'Cliente', 'Total', header], ['FV-1', 'Pedro Ruiz', '100', '52123456'])).toEqual({ role: 'mention', cells: [3] });
  });

  it.each([
    ['una nómina', ['Empleado', 'Cédula empleado', 'Cargo', 'Sueldo'], ['Laura Gómez', '52123456', 'Cajera', '1300000']],
    ['una nómina con la cédula suelta', ['Cédula', 'Empleado', 'Sueldo'], ['52123456', 'Laura Gómez', '1300000']],
    ['una nómina de «Nombre»', ['Cédula', 'Nombre', 'Cargo', 'Sueldo'], ['52123456', 'Laura Gómez', 'Cajera', '1300000']],
    ['una compra a un proveedor', ['Factura', 'Proveedor', 'NIT proveedor', 'Total'], ['FC-1', 'Laura Gómez', '52123456', '100']],
    ['un NIT lejos del cliente', ['Factura', 'Cliente', 'Vendedor', 'NIT'], ['FV-1', 'Laura Gómez', 'Ana', '52123456']],
    ['una lista por sucursal', ['Sucursal', 'Cédula', 'Nombre', 'Vendedor'], ['Centro', '52123456', 'Laura Gómez', 'Ana']],
    ['la cédula antes del cliente', ['Factura', 'Vendedor', 'Total', 'Cédula', 'Cliente'], ['FV-1', 'Ana', '10', '52123456', 'Laura Gómez']],
    ['su código no es un documento', ['CardCode', 'CardName', 'LicTradNum'], ['CLI-104500', 'Laura Gómez', '52123456']],
  ])('en %s es la dueña de la fila', (_where, columns, cells) => {
    expect(find(columns, cells)).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    ['la factura de otro', ['Factura', 'Cliente', 'Total'], ['52123456', 'Pedro Ruiz', '100']],
    ['el código de un producto', ['Codigo', 'Nombre', 'Precio'], ['52123456', 'Mesa roble', '100']],
    ['una referencia', ['Referencia', 'Cliente'], ['52123456', 'Pedro Ruiz']],
    ['un número', ['Número', 'Cliente'], ['52123456', 'Pedro Ruiz']],
    ['DocNum', ['DocNum', 'CardCode', 'CardName'], ['52123456', '', 'Pedro Ruiz']],
  ])('la misma cifra en %s no se toca, pero se avisa', (_what, columns, cells) => {
    expect(find(columns, cells)).toBeNull();
    expect(new ImportPersonRows(columns, of('52123456')).isSameFigure(cells)).toBe(true);
  });

  it('el teléfono del cliente no dice que la fila sea de otro', () => {
    expect(new ImportPersonRows(['Cliente', 'Teléfono cliente'], of('52123456')).namesAnother(['Laura Gómez', '3001112233'])).toBe(false);
  });

  it('DocTotal igual al documento no es esa persona', () => {
    expect(find(['DocNum', 'CardCode', 'CardName', 'DocTotal'], ['1', 'C79555666', 'Pedro Ruiz', '52123456'])).toBeNull();
  });

  it('«CardCode» también dice que la fila es de otro', () => {
    const rows = new ImportPersonRows(['DocNum', 'CardCode', 'DocTotal'], of('52123456'));
    expect(rows.namesAnother(['7', 'C79555666', '10'])).toBe(true);
    expect(rows.isOfNobodyElse(['7', 'CLI-9', '10'], new Set())).toBe(false);
    expect(rows.isOfNobodyElse(['7', 'CLI-9', '10'], new Set(), new Set(['CLI-9']))).toBe(true);
  });
});

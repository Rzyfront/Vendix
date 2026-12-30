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
    '5,2123456E+07', "52'123.456", '52123456.000',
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

  it("con apóstrofo en los millones: «1'018.456.789»", () => expect(of('1018456789').isIn("1'018.456.789")).toBe(true));

  it.each(['', 'Laura', '123', '1234'])('«%s» no es un documento completo', (text) => expect(ImportPersonDocument.of(text)).toBeNull());

  it('la búsqueda rápida en el texto crudo no deja pasar ninguna', () => {
    expect(of('52123456').maybeIn('{"n":2,"c":["a","52.123.456"]}')).toBe(true);
    expect(of('52123456').maybeIn('{"n":2,"c":["a","5.2123456E+07"]}')).toBe(true);
    expect(of('52123456').maybeIn('{"n":2,"c":["a","5,2123456E+07"]}')).toBe(true);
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

  // ─── Corrección 2: sin lista cerrada de oficios, y lo dudoso se pregunta ─

  it.each([
    'Estilista', 'Doctor', 'Barbero', 'Manicurista', 'Veterinario', 'Mecánico', 'Promotor', 'Entrenador', 'Remitente', 'Padre', 'Referido por', 'Atendió', 'Zurcidor',
  ])('«Cédula %s» es de esa persona y no del cliente, aunque nadie conozca el oficio', (who) => {
    expect(find(['Factura', 'Cliente', 'Total', who, `Cédula ${who}`], ['FV-1', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'])).toEqual({ role: 'mention', cells: [3, 4] });
    expect(find(['Factura', 'NIT', 'Cliente', 'Total', who, `CC ${who}`], ['FV-1', '', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'])).toEqual({ role: 'mention', cells: [4, 5] });
    expect(find(['Factura', 'NIT', 'Cliente', 'Total', who, `CC ${who}`], ['FV-1', '79555666', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'])).toEqual({ role: 'mention', cells: [4, 5] });
  });

  it('la cédula suelta al lado de un oficio desconocido no vacía la venta del cliente, y queda en duda', () => {
    expect(find(['Factura', 'Cliente', 'Total', 'Comisionista', 'Cédula'], ['FV-1', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'])).toEqual({ role: 'mention', cells: [3, 4], unsure: true });
    // «Ciudad» is nobody.
    expect(find(['Factura', 'Cliente', 'Ciudad', 'Cédula'], ['FV-1', 'Laura Gómez', 'San Gil', '52123456'])).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    ['beneficiaria de otro titular', ['Titular', 'Cédula', 'Beneficiario', 'Cédula beneficiario'], ['Pedro Ruiz', '79555666', 'Laura Gómez', '52123456'], [2, 3]],
    ['titular con otro beneficiario', ['Titular', 'Cédula', 'Beneficiario', 'Cédula beneficiario'], ['Laura Gómez', '52123456', 'Pedro Ruiz', '79555666'], [0, 1]],
    ['beneficiaria, sin la cédula del titular', ['Titular', 'Cédula', 'Beneficiario', 'Cédula beneficiario'], ['Pedro Ruiz', '', 'Laura Gómez', '52123456'], [2, 3]],
    ['paga por otro', ['Pagador', 'Cédula pagador', 'Estudiante', 'Documento estudiante'], ['Laura Gómez', '52123456', 'Pedro Ruiz', '79555666'], [0, 1]],
    ['compra a un proveedor', ['Proveedor', 'NIT proveedor', 'Comprador', 'Cedula comprador'], ['Ferretería Sol', '900123456', 'Laura Gómez', '52123456'], [2, 3]],
    ['titular en la venta de otro cliente', ['Factura', 'Cliente', 'Titular', 'Documento titular'], ['FV-1', 'Pedro Ruiz', 'Laura Gómez', '52123456'], [2, 3]],
    ['clienta de una fila con otro beneficiario', ['Cliente', 'NIT cliente', 'Beneficiario', 'Cédula beneficiario'], ['Laura Gómez', '52123456', 'Pedro Ruiz', '79555666'], [0, 1]],
  ] as [string, string[], string[], number[]][])('con dos personas en la fila (%s) se van su número y su nombre, y nada del otro', (_what, columns, cells, erased) => {
    expect(find(columns, cells)).toEqual({ role: 'mention', cells: erased });
  });

  it('sola en la fila, la beneficiaria sí es la dueña', () => {
    expect(find(['Titular', 'Cédula', 'Beneficiario', 'Cédula beneficiario'], ['', '', 'Laura Gómez', '52123456'])).toEqual({ role: 'party', cells: [] });
    expect(find(['Pagador', 'Cédula pagador', 'Valor'], ['Laura Gómez', '52123456', '100'])).toEqual({ role: 'party', cells: [] });
  });

  it.each(['RUC', 'identification', 'document_number', 'Tax ID', 'id_number', 'Documento', 'Identificación tributaria'])('en una lista de personas, «%s» es el documento de la fila', (header) => {
    expect(find([header, 'Nombre', 'Telefono', 'Correo'], ['52123456', 'Laura Gómez', '3001112233', 'laura@x.co'])).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    ['Tipo y número', ['Tipo', 'Nro documento', 'Cliente'], ['FV', '52123456', 'Pedro Ruiz']],
    ['con total', ['Documento', 'Cliente', 'Total'], ['52123456', 'Pedro Ruiz', '100']],
    ['con teléfono y total', ['Nro documento', 'Cliente', 'Teléfono', 'Total'], ['52123456', 'Pedro Ruiz', '300', '100']],
    ['Documento soporte', ['Documento soporte', 'Cliente', 'Total'], ['52123456', 'Pedro Ruiz', '100']],
  ])('un «Documento» que puede ser el de la factura no se toca (%s): se avisa y se pregunta', (_what, columns, cells) => {
    const rows = new ImportPersonRows(columns, of('52123456'));
    expect(rows.find(cells)).toBeNull();
    expect(rows.isSameFigure(cells)).toBe(true);
  });

  it.each([
    ['la factura tiene su propia columna', ['Factura', 'Documento', 'Cliente'], ['FV-1', '52123456', 'Laura Gómez']],
    ['el tipo dice que es una cédula', ['Tipo documento', 'Documento', 'Nombre', 'Total'], ['CC', '52123456', 'Laura Gómez', '100']],
    ['lo dice la celda', ['Documento', 'Cliente', 'Total'], ['CC 52.123.456', 'Laura Gómez', '100']],
    ['una nómina', ['Documento', 'Nombre', 'Cargo', 'Sueldo'], ['52123456', 'Laura Gómez', 'Cajera', '100']],
  ])('un «Documento» que sí es de la persona (%s): la fila es suya', (_what, columns, cells) => {
    expect(find(columns, cells)).toEqual({ role: 'party', cells: [] });
  });

  it('«Documento» con un «NIT» al lado: tampoco se toca la fila del otro', () => {
    const rows = new ImportPersonRows(['Documento', 'NIT', 'Cliente'], of('52123456'));
    expect(rows.find(['52123456', '', 'Pedro Ruiz'])).toBeNull();
    expect(rows.isSameFigure(['52123456', '', 'Pedro Ruiz'])).toBe(true);
  });

  it.each([
    ['el titular, sin su nombre, en una fila con cliente', ['Cliente', 'Documento titular'], ['Laura Gómez', '52123456'], [1]],
    ['un papel desconocido junto a un nombre suelto', ['Nombre', 'Cédula atleta'], ['Laura Gómez', '52123456'], [1]],
    ['el vendedor justo antes, en una lista de personas', ['Nombre', 'Telefono', 'Vendedor', 'Cedula'], ['Laura Gómez', '300', 'Ana', '52123456'], [3]],
    ['sin encabezados', ['', '', ''], ['1', '52123456', 'Laura Gómez'], [1]],
  ] as [string, string[], string[], number[]][])('en la duda (%s) solo se quita el número, y se dice de quién puede ser', (_what, columns, cells, erased) => {
    const rows = new ImportPersonRows(columns, of('52123456'));
    expect(rows.find(cells)).toEqual({ role: 'mention', cells: erased, unsure: true });
    expect(rows.guessName(cells)).toBe('Laura Gómez');
  });

  it('una línea con el mismo número y el nombre de otro no es «de nadie»', () => {
    const names = new Set(['gomez laura']);
    const items = new ImportPersonRows(['Factura', 'Cedula', 'Nombre', 'Producto', 'Total'], of('52123456'));
    expect(items.nameOf(['CE-7', '52123456', 'Laura Gomez', 'Mesa', '1'])).toBe('Laura Gomez');
    expect(items.isOfNobodyElse(['CE-7', '', 'Pedro Ruiz', 'Silla', '1'], names)).toBe(false);
    expect(items.isOfNobodyElse(['CE-7', '', 'Laura Gomez', 'Silla', '1'], names)).toBe(true);
    expect(items.isOfNobodyElse(['CE-7', '', '', 'Silla roble', '1'], names)).toBe(true);
    const books = new ImportPersonRows(['Comprobante', 'Detalle', 'Tercero'], of('52123456'));
    expect(books.isOfNobodyElse(['CE-7', 'Abono Pedro Ruiz', ''], names)).toBe(false);
    expect(books.isOfNobodyElse(['CE-7', 'Abono Laura Gómez', ''], names)).toBe(true);
    expect(books.isOfNobodyElse(['CE-7', 'Bancos', ''], names)).toBe(true);
    const lines = new ImportPersonRows(['Factura', 'NIT', 'Cliente', 'Descripción', 'Cantidad'], of('52123456'));
    expect(lines.isOfNobodyElse(['FV-1', '', '', 'Silla roble grande', '1'], names)).toBe(true);
  });

  it('su código en la lista de clientes se dice', () => {
    const rows = new ImportPersonRows(['Código', 'Nombre', 'Cédula', 'Teléfono'], of('52123456'));
    expect(rows.knownAs(['CLI-1045', 'Laura Gómez', '52123456', '300'])).toEqual(['CLI-1045']);
    expect(rows.find(['100045', 'Laura Gómez', '52123456', '300'])).toEqual({ role: 'party', cells: [] });
  });
});

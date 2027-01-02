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

  it.each(['Cédula 52123456', 'Cédula de ciudadanía: 52.123.456', 'C.C. 52123456'])('quien escribe «%s» borra a la misma persona (QUI-1471)', (typed) => {
    expect(of(typed).canonical).toBe('52123456');
    expect(of(typed).isIn('52.123.456')).toBe(true);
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
    expect(find(['Factura', 'Cliente', 'Total', 'Comisionista', 'Cédula'], ['FV-1', 'Pedro Ruiz', '100', 'Laura Gómez', '52123456'])).toEqual({ role: 'mention', cells: [4], unsure: true });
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

  // ─── Corrección 3: una cédula suelta junto a quien atendió puede ser de los dos ─

  /** What the screen asks: whose name takes the whole row, and whose only their own cells. */
  const asked = (columns: string[], cells: string[]) => {
    const rows = new ImportPersonRows(columns, of('52123456'));
    return { found: rows.find(cells), ...rows.askedOf(cells, rows.find(cells)) };
  };
  const NEXT_TO = ['Estilista', 'Entregó', 'Barbero', 'Comisionista', 'Doctor', 'Atendió', 'Quien recoge', 'Vendedor', 'Mensajero', 'Usuario', 'Cajero', 'Mesero', 'Asesor', 'Empleado'];

  it.each(NEXT_TO.flatMap((who) => ['Laura Gómez', 'Laura', 'Laura G.', 'LG', ''].map((said) => [who, said])))('«%s» («%s») junto a una «Cédula»: la venta del cliente sigue y se pregunta', (who, said) => {
    for (const client of ['Pedro Ruiz', 'Marta Díaz']) {
      const seen = asked(['Factura', 'Fecha', 'Cliente', who, 'Cédula', 'Total'], ['FV-1', '2025-01-02', client, said, '52123456', '100']);
      expect(seen.found).toEqual({ role: 'mention', cells: [4], unsure: true });
      expect(seen.whole).toBe(client);
      expect(seen.near).toEqual(said === '' ? [] : [{ at: 3, name: said }]);
    }
  });

  it.each([
    ['Cliente · Vendedor · Cédula', ['Factura', 'Fecha', 'Cliente', 'Vendedor', 'Cédula', 'Total'], ['FV-1', '2025-01-02', 'Laura Gomez', 'Ana Paz', '52123456', '100'], 4, 3],
    ['Nombre cliente · Usuario · Número de identificación', ['Factura', 'Fecha', 'Nombre cliente', 'Usuario', 'Número de identificación', 'Total'], ['FV-1', '2025-01-02', 'Laura Gomez', 'Ana Paz', '52123456', '100'], 4, 3],
    ['Cliente · Cajero · Identificación', ['Factura', 'Cliente', 'Cajero', 'Identificación'], ['FV-1', 'Laura Gomez', 'Ana', '52123456'], 3, 2],
    ['Cliente · Asesor · Documento', ['Pedido', 'Cliente', 'Asesor', 'Documento', 'Total'], ['P-1', 'Laura Gomez', 'Ana Paz', '52123456', '100'], 3, 2],
    ['Cédula · Vendedor · Cliente', ['Cédula', 'Vendedor', 'Cliente'], ['52123456', 'Ana Paz', 'Laura Gomez'], 0, 1],
    ['Vendedor · Cédula · Cliente', ['Factura', 'Fecha', 'Vendedor', 'Cédula', 'Cliente', 'Telefono', 'Total'], ['FV-1', '2025-01-02', 'Ana Paz', '52123456', 'Laura Gomez', '300', '100'], 3, 2],
    ['Vendedor · Identificación · Nombre cliente', ['Factura', 'Vendedor', 'Identificación', 'Nombre cliente'], ['FV-1', 'Ana', '52123456', 'Laura Gomez'], 2, 1],
    ['Vendedor · Documento · Cliente', ['Factura', 'Vendedor', 'Documento', 'Cliente'], ['FV-1', 'Ana', '52123456', 'Laura Gomez'], 2, 1],
    ['Estilista · Cédula · Cliente', ['Factura', 'Estilista', 'Cédula', 'Cliente'], ['FV-1', 'Ana', '52123456', 'Laura Gomez'], 2, 1],
    ['Empleado · Cargo · Cédula', ['Factura', 'Cliente', 'Empleado', 'Cargo', 'Cédula'], ['FV-1', 'Laura Gomez', 'Ana Paz', 'Cajera', '52123456'], 4, 2],
  ] as [string, string[], string[], number, number][])('%s: no se toca a quien atendió y se ofrecen los dos nombres', (_order, columns, cells, document, seller) => {
    expect(asked(columns, cells)).toEqual({ found: { role: 'mention', cells: [document], unsure: true }, whole: 'Laura Gomez', near: [{ at: seller, name: cells[seller] }] });
  });

  it('si el cliente trae otro documento, la cédula suelta sí es de quien atendió', () => {
    expect(find(['Factura', 'NIT', 'Cliente', 'Vendedor', 'Cédula'], ['FV-1', '79555666', 'Pedro Ruiz', 'Laura', '52123456'])).toEqual({ role: 'mention', cells: [3, 4] });
    expect(find(['Factura', 'NIT', 'Cliente', 'Vendedor', 'Cédula'], ['FV-1', '', 'Pedro Ruiz', 'Laura', '52123456'])).toEqual({ role: 'mention', cells: [4], unsure: true });
    expect(find(['Factura', 'NIT cliente', 'Cliente', 'Empleado', 'Cédula'], ['FV-1', '79555666', 'Pedro Ruiz', 'Laura', '52123456'])).toEqual({ role: 'mention', cells: [3, 4] });
  });

  it.each([
    ['justo después del cliente', ['Factura', 'Cliente', 'Cédula', 'Vendedor', 'Total'], ['FV-1', 'Laura Gomez', '52123456', 'Ana', '1']],
    ['después de sus datos', ['Factura', 'Cliente', 'Dirección', 'Teléfono', 'Cédula', 'Estilista'], ['FV-1', 'Laura Gomez', 'Calle 1', '300', '52123456', 'Ana']],
    ['con la ciudad en medio', ['Factura', 'Vendedor', 'Ciudad', 'Cédula', 'Cliente'], ['FV-1', 'Ana', 'San Gil', '52123456', 'Laura Gomez']],
    ['junto a algo que no es nadie', ['Factura', 'Cliente', 'Forma de pago', 'Cédula'], ['FV-1', 'Laura Gomez', 'Efectivo', '52123456']],
  ])('una cédula que solo puede ser del cliente (%s) no se pregunta', (_what, columns, cells) => {
    expect(find(columns, cells)).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    ['Usuario', ['Usuario', 'Cédula', 'Dirección', 'Teléfono', 'Correo'], ['Laura Gomez', '52123456', 'Cra 7 1-23', '3001112233', 'laura@x.co']],
    ['Dueño de una mascota', ['Mascota', 'Dueño', 'Cédula dueño', 'Teléfono', 'Correo'], ['Firulais', 'Laura Gomez', '52123456', '3001112233', 'laura@x.co']],
    ['Vendedor', ['Vendedor', 'Cédula vendedor', 'Teléfono'], ['Laura Gomez', '52123456', '300']],
    ['Mensajero', ['Mensajero', 'Cédula', 'Teléfono'], ['Laura Gomez', '52123456', '300']],
    ['Contacto', ['Contacto', 'Identificación', 'Correo'], ['Laura Gomez', '52123456', 'laura@x.co']],
    ['Asociado', ['Asociado', 'Cédula asociado', 'Teléfono'], ['Laura Gomez', '52123456', '300']],
    ['Miembro', ['Miembro', 'CC miembro', 'Teléfono'], ['Laura Gomez', '52123456', '300']],
  ])('en una lista donde nadie más puede ser el dueño de la fila (%s), se va entera con su contacto', (_who, columns, cells) => {
    expect(find(columns, cells)).toEqual({ role: 'party', cells: [] });
    expect(new ImportPersonRows(columns, of('52123456')).nameOf(cells)).toBe('Laura Gomez');
  });

  it.each([
    ['una venta con un teléfono que nadie sabe de quién es', ['Factura', 'Vendedor', 'Cédula vendedor', 'Teléfono', 'Total'], ['FV-1', 'Laura Gomez', '52123456', '300', '100'], [1, 2]],
    ['una lista con el documento de dos', ['Usuario', 'Cédula usuario', 'Asesor', 'Cédula asesor', 'Teléfono'], ['Laura Gomez', '52123456', 'Ana', '', '300'], [0, 1]],
    ['un nombre suelto y la cédula de un vendedor, en una lista', ['Nombre', 'Cédula vendedor', 'Teléfono'], ['Laura Gomez', '52123456', '300'], [1]],
  ] as [string, string[], string[], number[]][])('si queda un dato de contacto que puede ser suyo (%s), se avisa', (_what, columns, cells, erased) => {
    expect(find(columns, cells)).toEqual({ role: 'mention', cells: erased, unsure: true });
  });

  it('una venta sin columna de cliente no pierde a quien atendió: se pregunta', () => {
    expect(asked(['Factura', 'Fecha', 'Vendedor', 'Cédula', 'Total'], ['FV-1', '2025-01-02', 'Ana Paz', '52123456', '100'])).toEqual({
      found: { role: 'mention', cells: [3], unsure: true }, whole: null, near: [{ at: 2, name: 'Ana Paz' }],
    });
    // Whoever it is bought from may own the row.
    expect(find(['Factura', 'Proveedor', 'Cédula', 'Total'], ['FC-1', 'Laura Gomez', '52123456', '100'])).toEqual({ role: 'party', cells: [] });
  });

  it.each([
    [['ID', 'Nombres', 'Apellidos', 'Salario'], ['52123456', 'Laura', 'Gomez', '100']],
    [['ID', 'Empleado', 'Cargo', 'Salario'], ['52123456', 'Laura Gomez', 'Cajera', '100']],
  ])('en una lista de personal, un «ID» igual a su documento se pregunta con el nombre (%j)', (columns, cells) => {
    const rows = new ImportPersonRows(columns, of('52123456'));
    expect(rows.find(cells)).toBeNull();
    expect(rows.isInDoubt(cells)).toBe(true);
    expect(rows.guessName(cells)).toBe('Laura Gomez');
    expect(new ImportPersonRows(['ID', 'Nombre', 'Precio'], of('52123456')).isInDoubt(['52123456', 'Mesa', '1'])).toBe(false);
  });

  it('un «Documento» sin columna de factura sigue en duda aunque esté junto a un vendedor: no se toca', () => {
    const rows = new ImportPersonRows(['Fecha', 'Cliente', 'Vendedor', 'Documento', 'Total'], of('52123456'));
    expect(rows.find(['2025-01-02', 'Pedro Ruiz', 'Ana', '52123456', '100'])).toBeNull();
    expect(rows.isInDoubt(['2025-01-02', 'Pedro Ruiz', 'Ana', '52123456', '100'])).toBe(true);
  });

  it('la serie de un comprobante se lee de su columna, y no de la de un producto', () => {
    const series = (columns: string[], cells: string[]) => new ImportPersonRows(columns, of('52123456')).seriesOf(cells);
    expect(series(['Prefijo', 'Factura', 'Fecha'], [' a ', '1032', ''])).toBe('A');
    expect(series(['Factura', 'Sede', 'Caja'], ['1032', 'Norte', '2'])).toBe('NORTE|2');
    expect(series(['Factura', 'Producto', 'Serie'], ['1032', 'Celular', 'X9'])).toBe('');
  });

  // ─── Lista cerrada, ronda 1 ─────────────────────────────────────────────

  const NIT = ['NIT', 'NIT/CC', 'Nit o cédula'];
  const SUPPLIERS = ['Proveedor', 'Nombre proveedor', 'Acreedor'];
  const each = <A, B>(some: readonly A[], others: readonly B[]): [A, B][] => some.flatMap((one) => others.map((other): [A, B] => [one, other]));

  it.each(each(SUPPLIERS, NIT))('«%s · %s»: la compra a la persona se va entera', (who, nit) => {
    expect(find(['Factura', 'Fecha', who, nit, 'Total'], ['FC-1', '2025-01-02', 'Laura Gómez', '52123456', '100'])).toEqual({ role: 'party', cells: [] });
    expect(find(['Factura', nit, who, 'Total'], ['FC-1', '52123456', 'Laura Gómez', '100'])).toEqual({ role: 'party', cells: [] });
    expect(find([who, nit, 'Teléfono', 'Dirección'], ['Laura Gómez', '52123456', '300', 'Calle 1'])).toEqual({ role: 'party', cells: [] });
    expect(find(['Producto', who, nit, 'Precio'], ['Mesa', 'Laura Gómez', '52123456', '100'])).toEqual({ role: 'mention', cells: [1, 2] });
  });

  it.each(each(NIT, ['Comprador', 'Beneficiario']))('«Proveedor · %s» con «%s»: nunca se borra la celda del otro', (nit, other) => {
    expect(find(['Factura', 'Proveedor', nit, 'Total', other], ['FC-1', 'Laura Gómez', '52123456', '100', 'Ana'])).toEqual({ role: 'mention', cells: [1, 2] });
    expect(find(['Factura', other, 'Proveedor', nit, 'Total'], ['FC-1', 'Ana', 'Laura Gómez', '52123456', '100'])).toEqual({ role: 'mention', cells: [2, 3] });
    // Next to the other one, nobody can tell: it is asked.
    expect(asked(['Factura', 'Proveedor', other, nit, 'Total'], ['FC-1', 'Laura Gómez', 'Ana', '52123456', '100'])).toEqual({
      found: { role: 'mention', cells: [3], unsure: true }, whole: 'Ana', near: [{ at: 1, name: 'Laura Gómez' }],
    });
  });

  const TRADES = ['Estilista', 'Barbero', 'Manicurista', 'Comisionista', 'Promotor', 'Zurcidor', 'Vendedor', 'Mesero'];
  const BETWEEN = ['Total', 'Servicio', 'Valor', 'Fecha', 'Forma de pago', 'Sede', 'Estado', 'Hora', 'Descuento', 'Turno', 'Placa', 'Factura'];

  it.each(each(TRADES, BETWEEN))('«%s · %s · Cédula»: con cliente o sin él, la fila no se borra y se pregunta', (who, between) => {
    const cells = ['X-1', 'Pedro Ruiz', 'Laura Gómez', 'algo', '52123456'];
    expect(asked(['Pedido', 'Cliente', who, between, 'Cédula'], cells)).toEqual({ found: { role: 'mention', cells: [4], unsure: true }, whole: 'Pedro Ruiz', near: [{ at: 2, name: 'Laura Gómez' }] });
    expect(asked(['Pedido', who, between, 'Cédula'], ['X-1', 'Laura Gómez', 'algo', '52123456'])).toEqual({ found: { role: 'mention', cells: [3], unsure: true }, whole: null, near: [{ at: 1, name: 'Laura Gómez' }] });
  });

  it('con otra columna desconocida en medio se ofrece a quien atendió, y no un valor', () => {
    const columns = ['Factura', 'Cliente', 'Estilista', 'Comisión', 'Cédula'];
    expect(asked(columns, ['FV-1', 'Pedro Ruiz', 'Laura', '5000', '52123456']).near).toEqual([{ at: 2, name: 'Laura' }]);
    // The customer has another document: it is of whoever served them, and if two did, it is asked.
    expect(find(['NIT cliente', ...columns], ['79555666', 'FV-1', 'Pedro Ruiz', 'Laura', '5000', '52123456'])).toEqual({ role: 'mention', cells: [3, 5] });
    expect(asked(['NIT cliente', 'Cliente', 'Estilista', 'Lavacabezas', 'Cédula'], ['79555666', 'Pedro Ruiz', 'Ana', 'Laura', '52123456'])).toEqual({
      found: { role: 'mention', cells: [4], unsure: true }, whole: null, near: [{ at: 3, name: 'Laura' }, { at: 2, name: 'Ana' }],
    });
  });

  it.each(each(['Código', 'Cod', 'ID'], ['Cliente', 'Nombre cliente', 'Nombre del cliente', 'Tercero', 'Proveedor', 'Empleado']))('en una lista de personas, «%s» junto a «%s» es su documento', (code, who) => {
    expect(find([code, who, 'Teléfono', 'Dirección'], ['52123456', 'Laura Gomez', '300', 'Calle 1'])).toEqual({ role: 'party', cells: [] });
  });

  it('en esa lista, el código junto a quien atiende se pregunta', () => {
    expect(asked(['Código', 'Vendedor', 'Cliente', 'Teléfono'], ['52123456', 'Ana', 'Laura Gomez', '300'])).toEqual({ found: { role: 'mention', cells: [0], unsure: true }, whole: 'Laura Gomez', near: [{ at: 1, name: 'Ana' }] });
  });

  it.each(each(['Observaciones', 'Notas', 'Descripción', 'Dirección', 'Detalle', 'Lavacabezas', '', 'Correo'], ['cc 52123456', '52123456@x.co']))('el documento en «%s» («%s») y otro nombre en la fila, sin otro documento: se pregunta', (header, said) => {
    expect(asked(['Factura', 'Fecha', 'Cliente', header, 'Total'], ['FV-1', '2025-01-02', 'Laura Gomez', said, '100'])).toEqual({
      found: { role: 'mention', cells: [3], unsure: true }, whole: 'Laura Gomez', near: [],
    });
    expect(find(['Factura', 'NIT', 'Cliente', header, 'Total'], ['FV-1', '79555666', 'Pedro Ruiz', said, '100'])).toEqual({ role: 'mention', cells: [3] });
  });

  it('en una nota, con solo quien atendió en la fila, se pregunta por esa persona', () => {
    expect(asked(['Factura', 'Vendedor', 'Observaciones'], ['FV-1', 'Laura', 'cc 52123456'])).toEqual({ found: { role: 'mention', cells: [2], unsure: true }, whole: null, near: [{ at: 1, name: 'Laura' }] });
  });

  it.each([
    [['Codigo', 'Cliente', 'Saldo'], ['52123456', 'Laura Gomez', '100'], 'Laura Gomez'],
    [['Codigo', 'Nombre', 'Saldo'], ['52123456', 'Laura Gomez', '100'], 'Laura Gomez'],
    [['Codigo', 'Paciente', 'Saldo'], ['52123456', 'Laura Gomez', '100'], 'Laura Gomez'],
    [['Factura', 'Cliente', 'Total'], ['52123456', 'Pedro Ruiz', '100'], 'Pedro Ruiz'],
    [['Fecha', 'Documento', 'Total'], ['2025-01-02', '52123456', '100'], null],
    [['Codigo', 'Nombre', 'Precio'], ['52123456', 'Mesa roble', '100'], null],
    [['Codigo', 'Nombre', 'Cantidad'], ['52123456', 'Mesa roble', '1'], null],
  ])('la misma cifra en %j no se toca, y se ofrece el nombre de la fila si es de alguien', (columns, cells, name) => {
    const seen = asked(columns, cells);
    expect(new ImportPersonRows(columns, of('52123456')).isSameFigure(cells)).toBe(true);
    expect(seen).toEqual({ found: null, whole: name, near: [] });
  });

  it('otro código tan largo como un documento es de otra persona con el mismo nombre', () => {
    const rows = new ImportPersonRows(['Codigo', 'Cliente', 'Saldo'], of('52123456'));
    expect(rows.hasAnotherCode(['79555666', 'Laura Gomez', '1'])).toBe(true);
    expect(rows.hasAnotherCode(['CLI-7', 'Laura Gomez', '1'])).toBe(false);
    expect(rows.hasAnotherCode(['52123456', 'Laura Gomez', '1'])).toBe(false);
  });

  it.each(['Asociado', 'Usuario', 'Dueño', 'Residente'])('la línea de otro «%s» sin cédula no es «de nadie»', (who) => {
    const rows = new ImportPersonRows(['Recibo', 'Fecha', who, 'Cédula', 'Valor'], of('52123456'));
    const names = new Set(['gomez laura']);
    expect(rows.isOfNobodyElse(['R-1', '', 'Pedro Ruiz', '', '1'], names)).toBe(false);
    expect(rows.isOfNobodyElse(['R-1', '', 'Laura Gómez', '', '1'], names)).toBe(true);
    expect(rows.isOfNobodyElse(['R-1', '', '', '', '1'], names)).toBe(true);
  });

  it('su nombre en cualquier columna de la fila se reconoce', () => {
    const rows = new ImportPersonRows(['Factura', 'Cliente', 'Vendedor'], of('52123456'));
    const names = new Set(['gomez laura']);
    expect(rows.saysAny(['FV-1', 'Pedro Ruiz', 'GÓMEZ Laura'], names)).toBe(true);
    expect(rows.saysAny(['FV-1', 'Pedro Ruiz', 'Laura'], names)).toBe(false);
  });
});

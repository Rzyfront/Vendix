import { RequestContextService } from '@common/context/request-context.service';
import { ImportRowOutcomesService } from './import-row-outcomes.service';

/**
 * Como dueño que cargó 200 productos y 3 no entraron, quiero leer en cada una
 * la columna, lo que escribí y qué debo hacer, para corregirla sin abrir el
 * archivo a adivinar (u5-54).
 */
describe('motivo de una fila que no se cargó (u5-54)', () => {
  const FIELDS: Record<string, object[]> = {
    products: [
      { key: 'name', label: 'Nombre', type: 'string', required: true, max_length: 100 },
      { key: 'base_price', label: 'Precio', type: 'money' },
      { key: 'barcode', label: 'Código de barras', type: 'string' },
      { key: 'state', label: 'Estado', type: 'enum', enum_values: ['activo', 'inactivo'] },
    ],
    employees: [{ key: 'base_salary', label: 'Salario', type: 'money' }],
  };
  const registry = { get: (key: string) => ({ fields: FIELDS[key] ?? [] }) };
  const TABLE = {
    id: 5n, source_id: 1, table_key: 's1', target_key: 'products', locator: 'Hoja1', layout_ops: [],
    column_map: [
      { column_index: 0, header: 'Artículo', field: 'name' },
      { column_index: 1, header: 'Vr. venta', field: 'base_price' },
      { column_index: 2, header: 'EAN', field: 'barcode' },
      { column_index: 3, header: 'Est.', field: 'state' },
    ],
  };
  const CELLS = ['Bota', 'doce mil', '7701', 'quizás'];

  async function reasonOf(
    errors: object[] | null,
    code: string,
    { outcome = 'error', permissions = ['store:products:read'], table = {}, raw = { cells: CELLS }, context = true, cards = [], author }: {
      outcome?: string; permissions?: string[]; table?: object; raw?: object; context?: boolean; cards?: object[]; author?: number;
    } = {},
  ) {
    const prisma = {
      import_decisions: { findMany: jest.fn(async () => cards) },
      import_tables: { findMany: jest.fn(async () => [{ ...TABLE, ...table }]) },
      import_sources: { findMany: jest.fn(async () => [{ id: 1, file_name: 'lista.xlsx' }]) },
      import_row_outcomes: {
        findMany: jest.fn(async () => [{ source_id: 1, table_key: 's1', row_number: 7, outcome, failure_code: code, matched_by: null, entity: null, entity_id: null }]),
        count: jest.fn(async () => 1),
      },
      import_staging_rows: { findMany: jest.fn(async (_q: unknown) => (errors ? [{ table_id: 5n, row_number: 7, row_ref: '1:s1:7', raw, data: {}, errors }] : [])) },
    };
    const service = new ImportRowOutcomesService(prisma as any, registry as any);
    const read = () => service.page({ id: 1, user_id: author }, {} as any);
    const page = await (context
      ? RequestContextService.runIsolated({ store_id: 1, organization_id: 1, user_id: 1, permissions, is_super_admin: false } as any, read)
      : read());
    return { reason: page.data[0].reason as string, prisma };
  }
  const failed = (code: string, extra: object = {}) => ({ code, message: 'Texto del módulo', severity: 'error', ...extra });

  it.each([
    ['precio con letras', failed('invalid_type', { field: 'base_price' }), '«Vr. venta» dice «doce mil». No es un valor en dinero. Escribe solo el número, sin letras: 12000.'],
    ['opción que no existe', failed('invalid_enum', { field: 'state' }), '«Est.» dice «quizás». No es una de las opciones permitidas. Escribe una de estas: activo, inactivo.'],
    ['código de barras en uso, dicho por la carga', failed('barcode_in_use', { stage: 'apply' }), '«EAN» dice «7701». El código de barras ya lo usa otro producto de la tienda. Escribe otro o deja la celda vacía.'],
    ['texto propio del módulo', failed('raro', { field: 'base_price', message: 'El precio de lista no puede ser texto' }), '«Vr. venta» dice «doce mil». El precio de lista no puede ser texto. Corrige el dato y vuelve a cargar la fila.'],
  ])('%s: columna del archivo, valor y qué hacer', async (_what, issue, text) => {
    expect((await reasonOf([issue], issue.code)).reason).toBe(text);
  });

  it('QUI-1471 · una hoja de empleados movida a otro módulo pide el permiso de Nómina; quien subió el archivo lee sus cifras', async () => {
    const issue = failed('invalid_type', { field: 'base_price' });
    const cards = [{ table_id: 5n, suggested: { value: 'employees' }, chosen: { value: 'products' } }];
    const asks = async (permissions: string[], author?: number) => (await reasonOf([issue], 'invalid_type', { cards, permissions, author })).reason.includes('doce mil');
    expect([await asks(['store:products:read']), await asks(['store:products:read', 'store:payroll:employees:read']), await asks(['store:products:read'], 1)]).toEqual([false, true, true]);
  });

  it('una celda vacía obligatoria, también sin columna en el archivo', async () => {
    const empty = { cells: ['', '1000', '', ''] };
    expect((await reasonOf([failed('required', { field: 'name' })], 'required', { raw: empty })).reason).toBe('«Artículo»: Es obligatorio y está vacío. Escribe ese dato en la fila.');
    expect((await reasonOf([failed('required', { field: 'name' })], 'required', { raw: empty, table: { column_map: [] } })).reason).toMatch(/^«Nombre»: Es obligatorio/);
  });

  it('muestra lo que la persona corrigió en Revisar, y recorta un texto largo', async () => {
    const issue = failed('invalid_type', { field: 'base_price' });
    expect((await reasonOf([issue], 'invalid_type', { raw: { cells: CELLS, edits: { '1': 'trece' } } })).reason).toContain('dice «trece»');
    const { reason } = await reasonOf([failed('too_long', { field: 'name' })], 'too_long', { raw: { cells: ['x'.repeat(300)] } });
    expect(reason).toContain('Admite máximo 100 caracteres');
    expect(reason.length).toBeLessThan(200);
  });

  it('«tenía datos por corregir» dice cuál dato era', async () => {
    const { reason } = await reasonOf([failed('invalid_type', { field: 'base_price' }), failed('invalid_row', { stage: 'apply' })], 'invalid_row');
    expect(reason).toMatch(/^«Vr\. venta» dice «doce mil»/);
  });

  it('con dos columnas mal, dice las dos de una vez; las advertencias no cuentan', async () => {
    const errors = [failed('invalid_type', { field: 'base_price' }), failed('invalid_enum', { field: 'state' }), failed('raro', { field: 'barcode', severity: 'warning' })];
    const { reason } = await reasonOf(errors, 'invalid_type');
    expect(reason).toBe('«Vr. venta» dice «doce mil». No es un valor en dinero. Escribe solo el número, sin letras: 12000. También hay que corregir «Est.».');
  });

  it('un texto interno de la carga nunca se muestra', async () => {
    const { reason } = await reasonOf([failed('write_failed', { stage: 'apply', message: 'Failed to create row' })], 'write_failed');
    expect(reason).not.toContain('Failed');
    expect(reason).toMatch(/Revisa la fila/);
    for (const message of ['Failed to create row', 'no time left in the page for this stock', 'Invalid `prisma.products.create()` invocation', 'Falta el campo base_price de la fila', 'Error en la fila\n    at Object.<anonymous>', 'connect ECONNREFUSED 10.0.1.5:5432 en la base', 'No se pudo conectar con el servidor 10.0.0.4:5432'])
      for (const code of ['writer_failed', 'writer_rejected', 'IMPORT_ROW_INVALID']) {
        const { reason: shown } = await reasonOf([failed(code, { stage: 'apply', message })], code);
        expect(shown).not.toContain(message.slice(0, 12));
        expect(shown).toMatch(/Revisa (la fila|sus datos)/);
      }
  });

  // Written by the modules for a person: words with «e» are not names of errors.
  it.each([
    'Registro referenciado no encontrado',
    'No se encontró ubicación de inventario para asignar stock',
    'Este producto no puede manejar existencias propias.',
    'Error al procesar el empleado. Verifique los datos',
    'El cliente no se pudo crear porque entra en conflicto con datos existentes',
    'El stock no puede ser menor que el inventario reservado',
    'EMPLEADO SIN CONTRATO: no se puede guardar',
    'El país no existe en la lista',
  ])('«%s» se muestra tal cual', async (message) => {
    for (const code of ['writer_failed', 'writer_rejected', 'IMPORT_ROW_INVALID'])
      expect((await reasonOf([failed(code, { stage: 'apply', message })], code)).reason).toContain(message);
  });

  /** u5-58: what the message quotes from the file is not of a program, whatever its shape. */
  it.each([
    'Ya existe un producto con el SKU A_1',
    'El SKU CAF_01 ya está en uso',
    'El correo ana_p@x.com ya está registrado',
    'El correo ana_prueba@x.co ya existe',
    'Precio inválido: 12,000',
    'Categoría o marca inválida',
    'Código incorrecto.',
    'Ya existe un cliente con el documento 1.090.000.900',
    'Ya existe un cliente con la cédula 1.100.200.150',
    'Cliente duplicado',
    'Sin existencias',
    'Producto no encontrado',
    'SKU repetido: CAF_01',
    'La marca Default no existe',
    'El servicio de Data Center no existe',
    'El SKU de la variante CAF_01 ya existe',
    'El producto Servidor HP ya existe',
    'La marca miMarca no existe',
    'La marca adiDas no existe',
    'La marca adidasKids no existe',
  ])('«%s» dice qué dato falló: se muestra', async (message) => {
    for (const code of ['writer_failed', 'writer_rejected', 'IMPORT_ROW_INVALID'])
      expect((await reasonOf([failed(code, { stage: 'apply', message })], code)).reason).toContain(message);
  });

  it.each([
    'Error interno del servidor',
    'Empty file or no valid data',
    'No default AI provider configured',
    'No record',
    'El campo tax_id ya existe',
    'El SKU product_id no existe',
    'El SKU TAX_ID no existe',
    // Con la misma forma que «TAX_ID», no se distingue de un nombre interno: en la duda, oculto.
    'El SKU CAF_ROJO ya está en uso',
    'El SKU uq_store_1 ya existe',
    'La referencia fk_products_1 no existe',
    'El SKU products_sku_1 ya existe',
    'La marca brandId no existe',
    'El Servidor no responde',
    'JSON inválido',
    'UUID inválido',
    'Payload inválido',
    'Tenant inválido',
    'Token inválido',
    'Enum inválido: active',
    'String inválido',
    'Parámetro inválido: store id',
    'Clave duplicada: 23505',
    'La referencia FK_PRODUCTS no existe',
    'Default provider no existe',
    'Ya existe la columna document_number del cliente',
    'No se pudo guardar: INV_STOCK_001',
    'El código P2002_A no se reconoce',
    'No se pudo conectar con 10.100.200.150',
    'No se pudo conectar con el documento 10.100.200.150:5432',
    'No se pudo abrir postgres://app_user@db.interna.com para la fila',
  ])('«%s» es de un programa: sigue oculto', async (message) => {
    for (const code of ['writer_failed', 'writer_rejected', 'IMPORT_ROW_INVALID']) {
      const { reason } = await reasonOf([failed(code, { stage: 'apply', message })], code);
      expect(reason).not.toContain(message);
      expect(reason).toMatch(/Revisa (la fila|sus datos)/);
    }
  });

  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPIPE', 'EAI_AGAIN'])('«%s» sigue oculto', async (name) => {
    const { reason } = await reasonOf([failed('writer_failed', { stage: 'apply', message: `No se pudo guardar la fila: ${name}` })], 'writer_failed');
    expect(reason).not.toContain(name);
    expect(reason).toMatch(/Revisa (la fila|sus datos)/);
  });

  it.each([
    ['writer_rejected', {}, 'La categoría de gasto «Arriendo» está inactiva. Actívala en Gastos.', 'La categoría de gasto «Arriendo» está inactiva. Actívala en Gastos.'],
    ['writer_rejected', { field: 'name' }, 'La dirección admite máximo 200 caracteres.', '«Artículo» dice «Bota». La dirección admite máximo 200 caracteres. Revisa sus datos y vuelve a cargar la fila.'],
    ['writer_rejected', { field: 'name' }, 'No se guardó el proveedor: la dirección admite máximo 200 caracteres. Corrige esa celda', '«Artículo» dice «Bota». No se guardó el proveedor: la dirección admite máximo 200 caracteres. Corrige esa celda.'],
    ['IMPORT_ROW_INVALID', {}, 'Ningún periodo abierto cubre el 31/12/2026: créalo en Contabilidad → Periodos.', 'Ningún periodo abierto cubre el 31/12/2026: créalo en Contabilidad → Periodos.'],
    ['writer_rejected', {}, 'El SKU "CAF_01" ya está en uso', 'El SKU "CAF_01" ya está en uso. Revisa sus datos y vuelve a cargar la fila.'],
    ['writer_rejected', {}, 'La marca "The North Face" no existe', 'La marca "The North Face" no existe. Revisa sus datos y vuelve a cargar la fila.'],
    ['writer_rejected', {}, 'Precio debe ser mayor a cero', 'Precio debe ser mayor a cero. Revisa sus datos y vuelve a cargar la fila.'],
    ['writer_rejected', {}, 'Stock insuficiente', 'Stock insuficiente. Revisa sus datos y vuelve a cargar la fila.'],
    ['BULK_PROD_VALIDATE_001', {}, 'La categoría «The Office» no existe en la tienda', 'La categoría «The Office» no existe en la tienda. Revisa la fila y vuelve a intentarlo.'],
  ])('%s: lo que escribió para la persona quien guarda sí se muestra (%j)', async (code, extra, message, text) => {
    expect((await reasonOf([failed(code, { stage: 'apply', message, ...extra })], code)).reason).toBe(text);
  });

  it('una línea de un asiento que quedó por fuera también dice la columna y el valor', async () => {
    const issue = { code: 'invalid_amount', field: 'base_price', message: 'El valor no es válido', severity: 'warning' };
    expect((await reasonOf([issue], 'invalid_amount', { outcome: 'excluded' })).reason).toMatch(/^«Vr\. venta» dice «doce mil»\. El valor no es válido\. /);
    // Left out by the person: there is nothing to fix.
    expect((await reasonOf([], 'excluded_by_decision', { outcome: 'excluded' })).reason).toBe('Elegiste no cargarla.');
  });

  it('sin permiso de leer el módulo no se lee la fila: dice qué pasó y qué hacer, sin el valor', async () => {
    const issue = failed('invalid_type', { field: 'base_salary' });
    for (const options of [{ table: { target_key: 'employees' } }, { permissions: [] }, { context: false }]) {
      const { reason, prisma } = await reasonOf([issue], 'invalid_type', options);
      expect(prisma.import_staging_rows.findMany).not.toHaveBeenCalled();
      expect(reason).not.toContain('doce mil');
      expect(reason).toMatch(/Corrige el dato/);
    }
  });

  it('pasados los 7 días, sin las filas, queda qué pasó y qué hacer', async () => {
    const { reason } = await reasonOf(null, 'price_invalid');
    expect(reason).toBe('El precio no es un número válido. Escribe solo el número: 12000.');
  });

  it('lee solo las filas de la página, de esa importación', async () => {
    const { prisma } = await reasonOf([failed('required', { field: 'name' })], 'required');
    expect(prisma.import_staging_rows.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.import_staging_rows.findMany.mock.calls[0][0]).toMatchObject({ where: { run_id: 1, OR: [{ table_id: 5n, row_number: { in: [7] } }] } });
  });
});

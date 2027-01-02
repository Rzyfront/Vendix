import { IMPORT_ARCHIVE_KINDS, IMPORT_DEFERRED_KINDS, type ImportDeferredKind, type ImportDeferredKindEntry, type ImportUnsupportedKind } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { CascadeRunInput, CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { RowsBeyondSample, historyEvidence, isHistoryRecord, mayHoldStaffAdvances } from './signatures';
import {
  RegistryCascadeTargetCatalog,
  StaticCascadeTargetCatalog,
  defaultMovementImpact,
  type CascadeTargetSpec,
} from './target-catalog';

/**
 * u6-03 · lo que no tiene módulo va al archivo histórico (§18.3, D21; S25).
 *
 * Como dueño de una tienda que sube el libro de su otro sistema, quiero que
 * cotizaciones, kardex, compras y lo que Vendix no conoce se guarden solos
 * para consulta, para cargar lo demás sin responder preguntas y sin que una
 * venta vieja aparezca como factura, ajuste u orden de compra.
 */
useImportScope();

/** The modules a look-alike would have gone to, on as they will be in their phase. */
const lookAlike = (key: CascadeTargetSpec['key'], fields: [string, string[]][], required: string[], movement: CascadeTargetSpec['movements'][number]): CascadeTargetSpec => ({
  key,
  fields: fields.map(([name, synonyms]) => ({ key: name, label: synonyms[0], type: 'string', required: required.includes(name), synonyms })),
  required_groups: required.map((name) => [name]),
  movements: [movement],
  impact: defaultMovementImpact,
});
const LOOK_ALIKES: CascadeTargetSpec[] = [
  lookAlike('inventory_adjustments', [['sku', ['sku', 'codigo']], ['quantity', ['cantidad', 'existencias']], ['date', ['fecha']]], ['sku', 'quantity'], 'initial_stock'),
  lookAlike(
    'purchase_orders',
    [['supplier', ['proveedor']], ['product', ['producto', 'sku']], ['quantity', ['cantidad', 'cantidad comprada']], ['cost', ['costo', 'total']], ['date', ['fecha']]],
    ['supplier'],
    'purchase',
  ),
  lookAlike('receivables_opening', [['customer', ['cliente', 'documento', 'nit']], ['invoice', ['factura', 'no factura']], ['balance', ['total', 'valor', 'valor pagado']], ['date', ['fecha']]], ['customer', 'balance'], 'opening_balance'),
];
const KEYS = new Set(LOOK_ALIKES.map((spec) => spec.key));
const catalog = new StaticCascadeTargetCatalog([...new RegistryCascadeTargetCatalog().list().filter((s) => !KEYS.has(s.key)), ...LOOK_ALIKES]);
const normalizer = new TableNormalizer({ today: '2026-12-28' });

type Book = { sheet: string; headers: string; rows: string[] };
const book = (sheet: string, headers: string, ...rows: string[]): Book => ({ sheet, headers, rows });

function input({ sheet, headers, rows }: Book, id = 's1'): CascadeTableInput {
  const cells = [headers.split(', '), ...rows.map((row) => row.split('|'))];
  const [table] = normalizer.normalize({ table_key: id, locator: sheet, rows: cells });
  return { table_id: id, source_id: 1, table_key: id, locator: sheet, format: 'sheet', table, sheet_name: sheet };
}

type Deferred = Partial<Record<ImportDeferredKind, ImportDeferredKindEntry>>;
/** As they are until their units (u6-10, u6-11). */
const NOT_YET: Deferred = {
  layaway_opening: { label_key: 'imports.deferred.layaway_opening', phase: 'O6' },
  bookings_opening: { label_key: 'imports.deferred.bookings_opening', phase: 'O6' },
};
const ask = jest.fn();
/** The AI is on: whatever asks it is seen. */
const service = (deferred: Deferred = {}) =>
  new ImportCascadeService(
    catalog,
    { openBudget: async () => ({}), askPayload: ask } as never,
    { check: async () => ({ allowed: true }), charge: async () => ({ tokens: 0, estimated: false }) } as never,
    undefined,
    undefined,
    deferred,
  );
const RUN = { run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1 };
async function classify(sheet: Book, extra: Partial<CascadeRunInput> = {}, deferred: Deferred = {}): Promise<CascadeTableResult> {
  return (await service(deferred).classify({ ...RUN, tables: [input(sheet)], ...extra })).tables[0];
}
const offered = (table: CascadeTableResult): string[] =>
  table.decisions.find((d) => d.kind === 'target')!.options.map((o) => o.value).filter((value) => !value.includes(':'));

/** The modules as they are today: some on, the rest «aún no se importa aquí». */
const TODAY = { ...IMPORT_DEFERRED_KINDS };
/** Over the scope of the file, which puts everything on. */
const asToday = () => beforeEach(() => void Object.assign(IMPORT_DEFERRED_KINDS, TODAY));
const real = new ImportCascadeService(new RegistryCascadeTargetCatalog(), {} as never, {} as never, undefined, undefined, IMPORT_DEFERRED_KINDS);
const realOf = async (sheet: Book, extra: Partial<CascadeRunInput> = {}): Promise<CascadeTableResult> =>
  (await real.classify({ ...RUN, today: '2026-12-28', ai_disabled: true, tables: [input(sheet)], ...extra })).tables[0];
/** Two rows that fit the headers. */
const filled = (sheet: string, headers: string): Book => {
  const value = (header: string, i: number): string => {
    if (/correo/i.test(header)) return `p${i}@correo.test`;
    if (/tel[eé]fono|celular/i.test(header)) return `300111223${i}`;
    if (/documento|c[eé]dula|nit/i.test(header)) return `5212345${i}`;
    if (/fecha/i.test(header)) return `2025-01-0${i + 1}`;
    if (/^tipo$/i.test(header)) return ['Entrada', 'Salida'][i];
    if (/^estado$/i.test(header)) return 'Entregado';
    return /precio|valor|costo|total|salario|anticipo|pr[eé]stamo|stock|exist|cantidad|descuento|vlr|pvp|publico|mayorista|saldo|entradas|salidas/i.test(header) ? `${i + 1}000` : `${header} ${i}`;
  };
  return book(sheet, headers, ...[0, 1].map((i) => headers.split(', ').map((h) => value(h, i)).join('|')));
};
const today = (sheet: string, headers: string): Promise<CascadeTableResult> => realOf(filled(sheet, headers));
/** Neither loaded nor kept alone: one card asks which module it is of. */
const expectAsked = (table: CascadeTableResult) => {
  expect(table).toMatchObject({ status: 'classified', target: { key: null } });
  expect(table.decisions.filter((d) => d.status === 'open').map((d) => d.kind)).toEqual(['target']);
};

describe('QUI-1471 · el nombre de la hoja dice que no son productos, clientes ni proveedores', () => {
  asToday();

  it.each([
    ['Plan de cuentas', 'Código, Nombre'],
    ['Balance', 'Código, Nombre, Valor'],
    ['Bancos', 'Nombre, Valor'],
    ['Gastos', 'Nombre, Valor'],
    ['Gastos', 'Fecha, Descripción, Valor'],
    ['Gastos 2025', 'Nombre, Valor'],
    ['Categorías', 'Código, Nombre'],
    ['Vendedores', 'Código, Nombre'],
    ['Marcas', 'Nombre'],
    ['Pedidos', 'Pedido, Fecha, Cliente, Correo, Teléfono, Estado'],
    ['Cartera', 'Cliente, NIT, Teléfono, Saldo'],
  ])('«%s»: %s → se pregunta a dónde va', async (sheet, headers) => {
    const table = await today(sheet, headers);
    expect(table).toMatchObject({ status: 'classified', target: { key: null } });
    expect(table.decisions.find((d) => d.kind === 'target')?.status).toBe('open');
  });

  it.each([
    ['Productos', 'Código, Nombre, Valor', 'products'],
    ['Proveedores', 'Código, Nombre', 'suppliers'],
    ['Clientes', 'Cliente, NIT, Teléfono', 'customers'],
    ['Marcas', 'SKU, Nombre, Precio', 'products'],
    ['Balance de inventario', 'SKU, Nombre, Precio', 'products'],
  ])('«%s»: %s → %s, como siempre', async (sheet, headers, key) => {
    expect((await today(sheet, headers)).target?.key).toBe(key);
  });
});

beforeEach(() => ask.mockReset().mockRejectedValue(new Error('no AI for the archive')));

/** One table for each kind of §18.3, with the headers its module would have liked. */
const KINDS: Partial<Record<ImportUnsupportedKind, Book[]>> = {
  historical_sales: [
    book('Facturas', 'CUFE, No. factura, Fecha, Cliente, NIT, Total', 'abc1|FV-1|2025-01-02|Ana|900123456|9000'),
    book('Ventas', 'Fecha, Cliente, Producto, Cantidad, Total', '2025-01-02|Ana|Café|2|9000'),
  ],
  purchases_history: [
    book('Compras anteriores', 'Fecha, Proveedor, Producto, Cantidad, Costo, Total', '2025-01-02|Granos SAS|Café|10|5000|50000'),
    book('Hoja1', 'No. compra, Fecha, Proveedor, NIT, Total', 'C-1|2025-01-02|Granos SAS|900123456|50000'),
  ],
  payments_history: [
    book('Recibos de caja', 'Fecha, No. recibo, Cliente, Documento, Valor', '2025-01-02|RC-1|Ana|52123456|9000'),
    book('Hoja1', 'Fecha, Cliente, NIT, Factura, Valor pagado', '2025-01-02|Ana|900123456|FV-1|9000'),
  ],
  settled_receivables: [book('Hoja1', 'Cliente, Factura, Fecha de pago, Valor pagado', 'Ana|FV-1|2025-01-02|9000')],
  credit_notes: [book('Notas', 'Nota crédito, Fecha, Cliente, Valor', 'NC-1|2025-01-02|Ana|9000')],
  inventory_movements: [
    book('Kardex', 'Fecha, SKU, Producto, Cantidad', '2025-01-02|A1|Café|10'),
    book('Hoja1', 'SKU, Producto, Entradas, Salidas, Saldo', 'A1|Café|10|2|8'),
  ],
  cash_sessions: [book('Cierres de caja', 'Fecha, Caja, Apertura, Cierre, Diferencia', '2025-01-02|1|100|900|0')],
  commissions: [book('Hoja1', 'Vendedor, Mes, Ventas, Comisión', 'Ana|Enero|90000|900')],
  lodging_reservations: [book('Hoja1', 'Huésped, Habitación, Llegada, Salida', 'Ana|101|2025-01-02|2025-01-04')],
  quotes: [
    book('Cotizaciones', 'Número, Fecha, Cliente, Teléfono, Total', '12|2025-01-02|Ana|3001112233|9000'),
    book('Hoja1', 'N° cotización, Fecha, Cliente, Total', '12|2025-01-02|Ana|9000'),
  ],
  fixed_assets: [book('Hoja1', 'Activo, Fecha adquisición, Vida útil, Depreciación', 'Nevera|2025-01-02|10|10000'), book('Activos fijos', 'Activo, Estado, Responsable', 'Nevera|Bueno|Ana')],
  bank_accounts: [book('Cuentas bancarias', 'Banco, Tipo, Número de cuenta', 'Bancolombia|Ahorros|123')],
  cost_centers: [book('Centros de costo', 'Código, Centro, Responsable, Estado', '1|Administración|Ana|Activo')],
  locations: [book('Bodegas', 'Bodega, Dirección, Responsable', 'Norte|Calle 1|Ana'), book('Sucursales', 'Sede, Ciudad, Responsable, Horario', 'Norte|Cali|Ana|8 a 5')],
  coupons: [book('Hoja1', 'Código cupón, Descuento, Vence, Usos', 'HOLA|10|2027-01-01|3')],
  promotions: [book('Hoja1', 'Promoción, Descuento, Fecha inicio, Fecha fin', 'Navidad|10|2026-12-01|2026-12-31'), book('Promociones', 'Promoción, Descuento, Desde, Hasta', 'Navidad|10|2026-12-01|2026-12-31')],
  crm_records: [
    book('Hoja1', 'Oportunidad, Cliente, Etapa, Responsable', 'Dotación|Ana|Propuesta|Luis'),
    book('Tareas', 'Asunto, Responsable, Estado', 'Llamar|Ana|Abierta'),
    book('Notas', 'Asunto, Nota', 'Ana|Prefiere la tarde'),
  ],
  vehicles: [book('Hoja1', 'Placa, Marca, Modelo, Nombre', 'ABC123|Mazda|2020|Camioneta')],
  shipping_rates: [book('Hoja1', 'Ciudad, Tarifa de envío', 'Cali|9000'), book('Domicilios', 'Barrio, Valor', 'Centro|5000')],
  employee_advances: [
    book('Hoja1', 'Empleado, Cédula, Anticipo, Fecha', 'Ana Ruiz|1020304050|200000|2025-01-02'),
    book('Hoja1', 'Trabajador, Vale, Fecha', 'Ana Ruiz|200000|2025-01-02'),
    book('Hoja1', 'Empleado, Cédula, Cargo, Préstamo, Cuotas', 'Ana Ruiz|1020304050|Cajera|200000|4'),
    book('Anticipos a empleados', 'Fecha, Valor', '2025-01-02|200000'),
  ],
  payroll_history: [book('Hoja1', 'Empleado, Cédula, Total devengado, Neto a pagar', 'Ana Ruiz|1020304050|2000000|1800000'), book('Nómina pagada', 'Nombre, Cédula, Valor', 'Ana|1020304050|900000')],
  layaway_history: [
    book('Planes separe', 'Cliente, Artículo, Plazo, Total, Estado', 'Ana|Nevera|30|9000|Entregado', 'Luis|Silla|60|7000|Cancelado'),
    book('Separes entregados', 'Cliente, Artículo, Plazo, Saldo', 'Ana|Nevera|30|0'),
  ],
  bookings_history: [book('Citas', 'Fecha, Hora, Cliente, Teléfono, Servicio', '2025-01-02|10:00|Ana|3001112233|Corte'), book('Reservas', 'Fecha, Hora, Cliente, Servicio, Estado', '2099-01-02|10:00|Ana|Corte|Cancelada')],
  other: [book('Encuesta', 'Pregunta, Respuesta, Puntaje', '¿Volverías?|Sí|5')],
};

describe('un caso por tipo de §18.3: al archivo sin preguntar, y sin IA salvo la hoja que nadie reconoce (ahí va apagada)', () => {
  it('están todos los tipos, menos los adjuntos de un ZIP (u6-14) y las hojas ocultas (u6-21a)', () => {
    expect(IMPORT_ARCHIVE_KINDS.filter((kind) => !KINDS[kind])).toEqual(['attachments', 'hidden_sheet']);
  });

  const ALL = Object.entries(KINDS).flatMap(([kind, books]) => books!.map((b): [string, string, Book] => [kind, `${b.sheet}: ${b.headers}`, b]));
  const closed = (table: CascadeTableResult, kind: string) => {
    expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: kind, target: { key: null }, movement: { kind: null } });
    expect(table.decisions.filter((d) => d.status === 'open')).toEqual([]);
  };

  describe('con los módulos de hoy', () => {
    asToday();
    it.each(ALL)('%s · %s', async (kind, _name, sheet) => closed(await realOf(sheet), kind));
  });

  // With «Cartera», «Compras» and «Ajustes» on, a quote may look like a debt and is asked; what already happened never is.
  const HAPPENED = ALL.slice(0, ALL.findIndex(([kind]) => kind === 'quotes'));
  it.each([...HAPPENED, ...ALL.filter(([kind]) => /payroll|advances|other/.test(kind))])('con todo encendido · %s · %s', async (kind, _name, sheet) => {
    closed(await classify(sheet, kind === 'other' ? { ai_disabled: true } : {}), kind);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('nunca a otro módulo por parecido', () => {
  const [cufe] = KINDS.historical_sales!;
  const [kardex] = KINDS.inventory_movements!;
  const [purchases] = KINDS.purchases_history!;
  const [receipts] = KINDS.payments_history!;

  it('ventas con CUFE nunca caen en facturas ni en cartera, y no se pueden mandar a ningún módulo', async () => {
    expect(offered(await classify(cufe))).toEqual([]);
    for (const target of ['receivables_opening', 'customers'] as const) {
      expect(await classify(cufe, { person_targets: { '1|s1': target } })).toMatchObject({ unsupported_kind: 'historical_sales', target: { key: null } });
    }
  });

  it('el kardex nunca va a ajustes, ni siquiera a mano', async () => {
    expect(offered(await classify(kardex))).toEqual([]);
    expect(await classify(kardex, { person_targets: { '1|s1': 'inventory_adjustments' } })).toMatchObject({ unsupported_kind: 'inventory_movements' });
  });

  it('pagos anteriores no crean abonos: ni cartera ni saldos los reciben', async () => {
    expect(offered(await classify(receipts))).toEqual([]);
    expect(await classify(receipts, { person_targets: { '1|s1': 'receivables_opening' } })).toMatchObject({ unsupported_kind: 'payments_history' });
  });

  it('compras anteriores: no crean órdenes de compra solas; solo si la persona elige «Compras» (D18), y siguen siendo historial', async () => {
    const table = await classify(purchases, { context_hint: 'purchase_orders' });
    expect(table).toMatchObject({ unsupported_kind: 'purchases_history', target: { key: null } });
    expect(offered(table)).toEqual(['purchase_orders']);
    expect(await classify(purchases, { ai_disabled: true, person_targets: { '1|s1': 'purchase_orders' } })).toMatchObject({
      status: 'classified',
      target: { key: 'purchase_orders', decided_by: 'user' },
      stock_history: true,
    });
    expect(await classify(purchases, { person_targets: { '1|s1': 'inventory_adjustments' } })).toMatchObject({ unsupported_kind: 'purchases_history' });
  });

  it('una cotización se puede mandar a un módulo, porque la persona sabe más que el nombre de la hoja', async () => {
    const [quotes] = KINDS.quotes!;
    expect(offered(await classify(quotes, { ai_disabled: true }))).toContain('customers');
    expect(await classify(quotes, { ai_disabled: true, person_targets: { '1|s1': 'customers' } })).toMatchObject({ target: { key: 'customers', decided_by: 'user' }, stock_history: false });
  });
});

describe('una hoja que nadie reconoce', () => {
  const [survey] = KINDS.other!;

  it('se guarda para consulta y ofrece todos los módulos; no se confunde con un comprobante, que no va a ninguno', async () => {
    const table = await classify(survey, { ai_disabled: true });
    expect(table).toMatchObject({ unsupported_kind: 'other', stock_history: false });
    expect(offered(table)).toEqual(expect.arrayContaining(['products', 'customers', 'inventory_adjustments']));
    expect(await classify(survey, { ai_disabled: true, person_targets: { '1|s1': 'products' } })).toMatchObject({ target: { key: 'products' } });
  });

  it.each([
    ['encabezados abreviados', book('Hoja1', 'Desc art, Ref int, Vlr pub', 'Café|A1|9000')],
    ['dice de qué producto es, aunque falte su código', book('Inventario', 'Producto, Sabor, Cantidad', 'Helado|Fresa|10')],
    ['trae un nombre', book('Hoja1', 'Nombre, Alergia, Turno', 'Ana|Maní|Mañana')],
  ])('si puede ser de un módulo se pregunta: %s', async (_why, sheet) => {
    const table = await classify(sheet, { ai_disabled: true });
    expect(table).toMatchObject({ status: 'classified', target: { key: null } });
    expect(table.decisions).toEqual([expect.objectContaining({ kind: 'target', status: 'open' })]);
  });

  it('si la persona entró desde un módulo, se le pregunta', async () => {
    expect((await classify(survey, { ai_disabled: true, context_hint: 'products' })).status).toBe('classified');
  });
});

describe('lo que sí es de un módulo no se pierde en el archivo', () => {
  it.each([
    ['clientes con segmento', 'Clientes', 'Nombres, Apellidos, Documento, Teléfono, Correo'],
    ['empleados con banco y centro de costos', 'Empleados', 'Nombres, Apellidos, Cédula, Cargo, Salario, Banco, Número de cuenta, Centro de costos'],
    ['empleados con préstamos y cargo', 'Personal', 'Empleado, Cédula, Cargo, Salario, Préstamo'],
    ['productos con vida útil', 'Hoja1', 'Nombre, SKU, Precio, Vida útil'],
    ['productos en promoción', 'Productos', 'Nombre, SKU, Precio, Precio promoción, Descuento'],
    ['productos de una hoja «Promociones» con precio', 'Promociones', 'Nombre, SKU, Precio, Descuento'],
    ['productos con costo de envío', 'Hoja1', 'Producto, SKU, Precio, Costo de envío, Peso'],
    ['clientes con placa', 'Hoja1', 'Nombre, Cédula, Teléfono, Placa, Modelo'],
    ['proveedores con cuenta bancaria', 'Proveedores', 'Razón social, NIT, Teléfono, Banco, Número de cuenta'],
    ['servicios que piden reserva', 'Servicios', 'Nombre, Precio, Duración, Requiere reserva'],
    ['existencias por bodega', 'Bodega', 'SKU, Producto, Cantidad'],
  ])('%s', (_what, sheet, headers) => {
    expect(historyEvidence(headers.split(', '), sheet)?.level).not.toBe('strong');
  });

  it('ninguna plantilla de Vendix se lee como archivo', () => {
    for (const spec of catalog.list().filter((s) => s.key !== 'received_documents_xml')) {
      const kind = historyEvidence(spec.fields.map((f) => f.label));
      if (kind?.level === 'strong') expect([spec.key, kind.kind]).toEqual([spec.key, expect.stringMatching(/^(historical_sales|purchases_history|payments_history|inventory_movements)$/)]);
    }
  });

  it.each([
    ['planes separe con saldo', book('Planes separe', 'Cliente, Artículo, Plazo, Total, Saldo', 'Ana|Nevera|30|9000|4000', 'Luis|Silla|60|7000|0'), 'layaway_opening'],
    ['un plan sin estado ni saldo', book('Planes separe', 'Cliente, Artículo, Plazo', 'Ana|Nevera|30'), 'layaway_opening'],
    ['reservas futuras', book('Citas', 'Fecha, Hora, Cliente, Servicio', '2025-01-02|10:00|Ana|Corte', '2099-01-02|10:00|Luis|Corte'), 'bookings_opening'],
  ])('%s: es de su módulo, que llega después, y nunca un cliente', async (_what, sheet, kind) => {
    expect(await classify(sheet, {}, NOT_YET)).toMatchObject({ status: 'deferred', deferred_kind: kind });
  });
});

describe('anticipos de empleados: qué encabezados piden el permiso de nómina (en la duda, sí)', () => {
  it.each([
    ['Empleado, Cédula, Anticipo, Fecha', true],
    ['Empleado, Cédula, Cargo, Anticipo, Fecha', true],
    ['Empleado, Cédula, Cargo, Préstamo, Cuotas', true],
    ['Empleado, Salario, EPS, ARL, Adelanto', true],
    ['Nombre, Cédula, Anticipo, Fecha', true],
    ['Nombre, Cédula, Anticipo de nómina, Fecha', true],
    ['Quien, Adelanto de sueldo', true],
    ['Trabajador, Vale, Fecha', true],
    ['Funcionario, Cédula, Anticipo', true],
    // Review 3: the jobs of a store, and a person without their document
    ['Vendedor, Anticipo, Fecha', true],
    ['Mesero, Cédula, Vale', true],
    ['Asesor, Préstamo, Saldo', true],
    ['Cajera, Adelanto', true],
    ['Conductor, Anticipo, Fecha', true],
    ['Personal, Vale, Fecha', true],
    ['Nombre, Anticipo, Fecha', true],
    ['Persona, Cédula, Préstamo', true],
    ['Vales de personal, Nombre, Valor, Fecha', true],
    ['Cliente, Nombre, Anticipo', false],
    ['Nombre, Precio, Duración, Política de anticipo', false],
    ['Producto, Nombre, Anticipo', false],
    ['Cliente, Documento, Anticipo', false],
    ['Proveedor, NIT, Anticipo', false],
    ['Servicio, Precio, Anticipo', false],
    ['Nombre, Cédula, Teléfono', false],
    // Closed list: whoever it is, unless it says customer, supplier, product or service.
    ...['Domiciliario, Vale, Fecha', 'Barbero, Anticipo, Fecha', 'Técnico, Préstamo, Saldo', 'Auxiliar, Adelanto'].map((h): [string, boolean] => [h, true]),
    ...['Operario, Anticipo', 'Fecha, Obrero, Anticipo', 'Quien, Préstamo', 'Fecha, Anticipos'].map((h): [string, boolean] => [h, true]),
    ...['Empleado, Avance, Fecha', 'Nombre, Cédula, Libranza, Cuota', 'Empleado, Deducción', 'Cuenta por cobrar, Empleado'].map((h): [string, boolean] => [h, true]),
    ...['Clientes, Anticipos', 'Proveedores, Anticipo', 'Productos, Préstamo', 'Obra, Avance, Fecha', 'Cuenta por cobrar, Cliente'].map((h): [string, boolean] => [h, false]),
  ])('%s: %s', (headers, asks) => {
    expect(mayHoldStaffAdvances(headers.split(', '))).toBe(asks);
  });

  it.each([
    ['Avances de sueldo', 'Nombre, Valor', true],
    ['CxC empleados', 'Nombre, Cédula, Saldo', true],
    ['Cuentas por cobrar empleados', 'Nombre, Saldo', true],
    ['Libranzas', 'Nombre, Cuota', true],
    ['Avance de obra', 'Nombre, Valor', false],
    ['Anticipos de clientes', 'Nombre, Valor', false],
    ['Cuentas por cobrar', 'Cliente, Saldo', false],
  ])('el nombre de la hoja también cuenta: %s · %s: %s', (sheet, headers, asks) => {
    expect(mayHoldStaffAdvances([sheet, ...headers.split(', ')])).toBe(asks);
  });
});

describe('un módulo encendido gana a lo que solo se parece a un tipo del archivo', () => {
  asToday();

  it.each([
    // Review 1a
    ['products', 'Repuestos vehiculos', 'SKU, Nombre, Marca, Modelo, Precio detal, Stock'],
    ['products', 'repuestos vehiculos', 'SKU, Nombre, Marca, Precio detal, Stock'],
    ['products', 'Repuestos vehiculos', 'Codigo, Nombre, Marca, Precio 1, Precio 2, Cantidad'],
    ['products', 'Promociones', 'SKU, Nombre, Precio detal, Descuento, Stock'],
    ['products', 'Activos fijos', 'Codigo, Nombre, Precio, Stock'],
    ['customers', 'Hoja1', 'Cliente, Cedula, Placa, Vehiculo'],
    // Review 1b
    ['products', 'Productos', 'SKU, Nombre, Precio base, Promoción, Descuento'],
    ['products', 'Hoja1', 'SKU, Nombre, Precio unitario, Costo, Promoción, Descuento'],
    ['products', 'Vehículos', 'SKU, Nombre, Marca, Modelo, Precio base'],
    ['customers', 'Clientes', 'Nombres, Apellidos, Documento, Teléfono, Correo, Promoción, Descuento'],
    ['customers', 'Clientes', 'Nombres, Apellidos, Documento, Teléfono, Correo, Cupón, Descuento'],
    ['customers', 'Notas', 'Nombres, Apellidos, Documento, Teléfono, Correo, Notas'],
    // Review 1c
    ['products', 'Productos', 'SKU, Nombre, Precio 1, Promoción, Descuento'],
    ['products', 'Hoja1', 'Código, Nombre, Precio de lista, Promoción, Descuento, Existencias'],
    ['products', 'Hoja1', 'SKU, Nombre, Valor, Descuento, Promoción'],
    ['products', 'Hoja1', 'SKU, Producto, Precio venta 1, Cupón, Descuento'],
    ['customers', 'Clientes', 'Nombres, Apellidos, Documento, Dirección, Placa, Modelo'],
    ['suppliers', 'Proveedores', 'Nombre, Banco, Número de cuenta'],
    // Review 2a and 2b: «Valor» is the price of the module that explains them
    ['products', 'Repuestos vehículos', 'Referencia, Nombre, Marca, Valor'],
    ['products', 'Promociones', 'Código, Producto, Valor, Descuento'],
    ['products', 'Repuestos vehiculos', 'Código, Descripción, Marca, Valor, Cantidad'],
    ['products', 'repuestos vehiculos', 'Referencia, Producto, Marca, Modelo, Valor'],
    ['products', 'Repuestos vehiculos', 'Código, Nombre, Marca, Costo, Valor venta, Cantidad'],
    ['products', 'Promociones', 'Código, Nombre, Valor, Descuento'],
    ['products', 'Hoja1', 'Código, Nombre, Valor, Descuento, Promoción'],
    ['products', 'Hoja1', 'Código, Descripción, Categoría, Valor, IVA, Cupón, Descuento'],
    ['products', 'Bodega', 'Código, Descripción, Valor'],
    ['products', 'bodega', 'Código, Nombre, Categoría, Marca, Valor'],
    ['products', 'Hoja1', 'SKU, Nombre, Precio, Cotización'],
    ['customers', 'Tareas', 'Tarea, Cliente, Teléfono, Fecha límite'],
    ['customers', 'Notas', 'Cliente, Teléfono, Nota'],
    // Review 2c: a column or a sheet of plans or bookings is not enough
    ['products', 'Hoja1', 'SKU, Nombre, Precio 1, Stock, Separe'],
    ['products', 'Hoja1', 'Código, Nombre, Precio base, Stock, Separe'],
    ['products', 'Hoja1', 'Código, Nombre, Precio mayorista, Precio detal, Separe'],
    ['products', 'Hoja1', 'Código, Nombre, Valor, Separe'],
    ['products', 'Separes', 'SKU, Nombre, Precio detal, Stock'],
    ['customers', 'Hoja1', 'Cliente, Cédula, Teléfono, Correo, Dirección, Separe'],
    ['customers', 'Hoja1', 'Cliente, Cédula, Teléfono, Correo, Dirección, Plan separe, Estado'],
    ['customers', 'Hoja1', 'Cliente, Cédula, Celular, Correo, Fecha, Reservas'],
    ['customers', 'Hoja1', 'Cliente, Cédula, Celular, Correo, Fecha, Canal de reserva'],
    ['customers', 'agenda clientes', 'Fecha, Cliente, Cédula, Teléfono, Correo, Dirección'],
    ['customers', 'Base clientes', 'Nombre, Documento, Celular, Correo, Notas, Promoción, Plan separe'],
    ['customers', 'Planes separe', 'Cliente, Documento, Teléfono'],
  ])('%s · «%s»: %s', async (target, sheet, headers) => {
    expect(await today(sheet, headers)).toMatchObject({ status: 'classified', target: { key: target } });
  });

  it('una lista de empleados con préstamos sigue siendo de Empleados', async () => {
    expect(await today('Empleados', 'Nombre, Empleado, Cédula, Salario, Préstamo')).toMatchObject({ status: 'classified', target: { key: 'employees' } });
  });

  it.each([
    ['productos sin un módulo que los explique', 'Promociones', 'Promoción, Precio detal, Desde, Hasta'],
    ['personas con su documento', 'Vehículos', 'Placa, Marca, Conductor, Cédula, Correo, Color, SOAT, Chasis'],
    ['una cotización con todos los datos del cliente', 'Hoja1', 'N° cotización, Cliente, Documento, Teléfono, Correo'],
    ['cotizaciones con el documento del cliente', 'Cotizaciones', 'Número, Fecha, Cliente, Documento, Teléfono, Total'],
    ['anticipos con el nombre y la cédula', 'Anticipos a empleados', 'Nombre, Cédula, Valor'],
    ['precio y existencias con otro nombre', 'Hoja1', 'Mercancía, PVP, Existencias'],
    ['precio y cantidad', 'Hoja1', 'Medicamento, Laboratorio, Precio, Cantidad'],
    ['abreviados', 'Hoja1', 'Mercancia, Vlr, Exist'],
    ['dos precios', 'Hoja1', 'Detalle, Publico, Mayorista'],
    ['celular y correo', 'Hoja1', 'Titular, Celular, Correo'],
    ['celular y dirección', 'Hoja1', 'Persona, Celular, Dirección'],
    // Review 2: a price or a phone alone
    ['un precio', 'Hoja1', 'Mercancía, Precio'],
    ['un PVP', 'Hoja1', 'Mercancía, PVP'],
    ['precio de venta', 'Hoja1', 'Libro, Autor, Editorial, Precio de venta, ISBN'],
    ['talla y precio', 'Hoja1', 'Zapato, Talla, Color, Precio'],
    ['detal y mayor', 'Hoja1', 'Juguete, Precio detal, Precio mayor'],
    ['un valor', 'Hoja1', 'Libro, Autor, Valor'],
    ['una venta', 'Hoja1', 'Barras, Prenda, Talla, Color, Venta'],
    ['un teléfono', 'Hoja1', 'Titular, Teléfono'],
    ['un celular', 'Hoja1', 'Paciente, Celular, Fecha de nacimiento'],
    ['cantidad y costo', 'Repuestos vehículos', 'Referencia, Descripción, Marca, Cantidad, Costo'],
    // A quote says so, with its customer or without
    ['cotización con su número y productos', 'Cotizaciones', 'No. cotización, Fecha, SKU, Producto, Cantidad, Precio'],
    ['cotización de productos sin hoja', 'Hoja1', 'Cotización, Fecha, SKU, Producto, Cantidad, Precio unitario'],
    ['cotización de productos sin fecha', 'Hoja1', 'No. cotización, SKU, Producto, Cantidad, Precio'],
    ['solo la hoja dice que es una cotización', 'Cotizaciones', 'SKU, Producto, Cantidad, Precio'],
    // A module explains them, but nothing in them is of a product or a person
    ['un choque de verdad: centros de costo', 'Centros de costo', 'Código, Nombre'],
    ['un choque de verdad: centros de costo por encabezados', 'Hoja1', 'Código centro de costo, Nombre centro de costo'],
    ['un choque de verdad: bodegas', 'Bodegas', 'Código, Nombre, Dirección, Ciudad'],
    ['un choque de verdad: sucursales con teléfono', 'Sucursales', 'Nombre, Dirección, Ciudad, Teléfono'],
    ['un choque de verdad: activos fijos, que también tienen valor', 'Activos fijos', 'Código, Nombre, Valor'],
    ['un choque de verdad: activos por encabezados', 'Hoja1', 'Código, Nombre, Valor, Depreciación'],
    ['un choque de verdad: cupones', 'Hoja1', 'Código cupón, Nombre, Descuento, Vence'],
    ['un choque de verdad: promociones', 'Promociones', 'Nombre, Código, Descuento'],
    ['un choque de verdad: tareas', 'Tareas', 'Nombre, Cliente, Estado'],
    // A real plan or booking that also explains a customer
    ['un plan con precio', 'Planes separe', 'Cliente, Documento, Teléfono, SKU, Producto, Precio, Total, Estado'],
    ['un plan con saldo y los datos del cliente', 'Planes separe', 'Cliente, Documento, Teléfono, Total, Saldo'],
    ['un plan terminado con los datos del cliente', 'Planes separe', 'Cliente, Documento, Teléfono, Total, Estado'],
    ['una agenda con los datos del cliente', 'Citas', 'Fecha, Hora, Cliente, Documento, Teléfono, Correo, Servicio'],
    ['existencias con lo separado, sin precio', 'Hoja1', 'SKU, Nombre, Stock, Separe'],
    ['clientes con muchas columnas y una suelta de reserva', 'Base clientes', 'Cliente, Documento, Celular, Correo, Vehículo, Notas, Anticipo, Número de cuenta, Reserva, Fecha'],
    ['clientes con muchas columnas y su placa', 'Base clientes', 'Cliente, Documento, Ciudad, Placa, Vehículo, Número de cuenta, Fecha de nacimiento'],
    ['costo y existencias con lo separado', 'Hoja1', 'SKU, Nombre, Costo, Stock, Separe'],
    // Review 3: any sign of a product or a person, or a sheet that says it lists them
    ['existencias en «Productos»', 'Productos', 'Mercancía, Existencias'],
    ['stock por bodega', 'Inventario', 'Prenda, Bodega, Stock'],
    ['la hoja dice que es el inventario', 'Inventario', 'Prenda, Talla, Color, Cantidad'],
    ['costo y existencias', 'Hoja1', 'Mercancía, Costo, Existencias'],
    ['existencias con lote', 'Hoja1', 'Medicamento, Laboratorio, Existencias, Lote, Vence'],
    ['la hoja dice que son productos', 'Productos', 'Prenda, Talla, Color'],
    ['la hoja dice que son clientes', 'Clientes', 'Titular, Dirección'],
    ['un e-mail', 'Hoja1', 'Persona, Dirección, E-mail'],
    ['Vr. Venta', 'Hoja1', 'Prenda, Vr. Venta'],
    ['P. Venta', 'Hoja1', 'Prenda, P. Venta'],
    ['EAN', 'Hoja1', 'EAN, Prenda'],
    ['talla y color', 'Hoja1', 'Prenda, Talla, Color'],
    ['marca y color en «Productos»', 'Productos', 'Description, Brand, Color'],
    ['el nombre lo dice al final', 'Lista de precios', 'Prenda, Marca'],
    ['terceros', 'Listado de terceros', 'Titular, Dirección'],
    ['los gastos de un vehículo', 'Gastos', 'Fecha, Concepto, Placa, Vehículo, Valor'],
    ['envíos ya hechos', 'Envios', 'Guía, Fecha, Destino, Peso, Valor'],
  ])('en la duda se pregunta: %s («%s»: %s)', async (_what, sheet, headers) => {
    expectAsked(await today(sheet, headers));
  });

  it.each([
    ['coupons', 'Hoja1', 'Código cupón, Descuento, Vence, Usos'],
    ['promotions', 'Promociones', 'Promoción, Descuento, Desde, Hasta'],
    ['vehicles', 'Hoja1', 'Placa, Marca, Modelo, Nombre'],
    ['bank_accounts', 'Cuentas bancarias', 'Banco, Tipo, Número de cuenta'],
    ['cost_centers', 'Centros de costo', 'Código, Centro, Responsable, Estado'],
    ['locations', 'Sucursales', 'Sede, Ciudad, Responsable, Horario'],
    ['shipping_rates', 'Domicilios', 'Barrio, Valor'],
    ['payroll_history', 'Nómina pagada', 'Nombre, Cédula, Valor'],
    ['shipping_rates', 'Tarifas de envío', 'Zona, Tarifa, Fecha de vigencia'],
    ['other', 'Lista de asistencia', 'Asistente, Hora, Firma'],
    ['other', 'Hoja1', 'Evento, Cantidad'],
    ['other', 'Hoja1', 'Evento, Conteo'],
    ['other', 'Hoja1', 'Description, Brand, Color'],
    ['other', 'Notas', 'Estudiante, Nota, Materia'],
  ])('si ningún módulo encendido la explica sigue en el archivo, sin preguntar: %s · «%s»: %s', async (kind, sheet, headers) => {
    const table = await today(sheet, headers);
    expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: kind });
    expect(table.decisions.filter((d) => d.status === 'open')).toEqual([]);
  });
});

describe('planes separe y reservas: solo lo terminado va al archivo', () => {
  const STATE = 'Cliente, Artículo, Plazo, Total, Estado';
  const AGENDA = 'Fecha, Hora, Cliente, Servicio';
  const one = async (sheet: Book, extra: Partial<CascadeTableInput> = {}, day = '2026-12-28') =>
    (await service(NOT_YET).classify({ ...RUN, today: day, tables: [{ ...input(sheet), ...extra }] })).tables[0];

  it.each([
    ['pagado', book('Planes separe', STATE, 'Ana|Nevera|30|9000|Pagado')],
    ['con saldo 0 y sin estado', book('Planes separe', 'Cliente, Artículo, Plazo, Saldo', 'Ana|Nevera|30|0')],
    ['uno entregado y otro sin estado', book('Planes separe', STATE, 'Ana|Nevera|30|9000|Entregado', 'Luis|Silla|60|7000|')],
  ])('un separe %s aún se debe entregar', async (_what, sheet) => {
    expect(await one(sheet)).toMatchObject({ status: 'deferred', deferred_kind: 'layaway_opening' });
  });

  it('una cita de hoy, en la tienda, sigue vigente; la de ayer ya pasó', async () => {
    const today = book('Citas', AGENDA, '2026-12-28|23:30|Ana|Corte');
    expect(await one(today)).toMatchObject({ deferred_kind: 'bookings_opening' });
    expect(await one(today, {}, '2026-12-29')).toMatchObject({ unsupported_kind: 'bookings_history' });
  });

  it('una hoja «Citas anteriores» con una para la otra semana aún tiene una por atender', async () => {
    expect(await one(book('Citas anteriores', AGENDA, '2025-01-02|10:00|Ana|Corte', '2027-01-04|10:00|Luis|Corte'))).toMatchObject({ deferred_kind: 'bookings_opening' });
  });

  // Today is 2026-12-28.
  it.each([
    ['Citas', '02/01/25', 'bookings_history'],
    ['Citas', '1/27/25', 'bookings_history'],
    ['Citas', '2 ene 2025', 'bookings_history'],
    // January the 2nd or February the 1st: both are to come.
    ['Citas pasadas', '02/01/27', 'bookings_opening'],
    // The 11th of December is over; the 12th of November of 2027 is not. The latest reading counts.
    ['Citas', '01/12/26', 'bookings_history'],
    ['Citas', '12/01/26', 'bookings_history'],
    ['Citas pasadas', 'el otro martes', 'bookings_opening'],
    ['Citas pasadas', '', 'bookings_history'],
    ['Citas', '', 'bookings_opening'],
  ])('en «%s», una cita con fecha «%s» es %s', async (sheet, date, kind) => {
    const table = await one(book(sheet, AGENDA, `${date}|10:00|Ana|Corte`));
    expect(table.unsupported_kind ?? table.deferred_kind).toBe(kind);
  });

  it('la muestra dice que todo terminó, pero otra fila del archivo no', async () => {
    const ended = book('Planes separe', STATE, 'Ana|Nevera|30|9000|Entregado');
    expect(await one(ended, { beyond_sample: 'current' })).toMatchObject({ deferred_kind: 'layaway_opening' });
    expect(await one(ended, { beyond_sample: 'ended' })).toMatchObject({ unsupported_kind: 'layaway_history' });
  });

  it.each([
    ['separes', 'Planes separe', STATE, ['Ana', 'Nevera', '30', '9', 'Entregado'], ['Luis', 'Silla', '60', '9', 'Vigente']],
    ['citas', 'Citas', AGENDA, ['2025-01-02', '10:00', 'Ana', 'Corte'], ['2026-12-28', '10:00', 'Luis', 'Corte']],
  ])('%s: cada fila después de la muestra cuenta', (_what, sheet, headers, over, live) => {
    const columns = headers.split(', ').map((header) => ({ header }));
    const read = (...rows: string[][]) => {
      const beyond = new RowsBeyondSample(sheet, '2026-12-28');
      for (const row of rows) beyond.add(columns, row.map((raw) => ({ raw })));
      return beyond.beyond;
    };
    expect(read()).toBeUndefined();
    expect(read(over, over)).toBe('ended');
    expect(read(over, live, over)).toBe('current');
  });
});

describe('lo que ya pasó sigue cerrado aunque se parezca a un tipo del archivo (revisión 2)', () => {
  asToday();

  it.each([
    ['inventory_movements', 'Movimientos activos fijos', 'Fecha, Código, Nombre, Entradas, Salidas, Saldo'],
    ['inventory_movements', 'Vehículos', 'Fecha, SKU, Producto, Marca, Tipo, Cantidad'],
    ['inventory_movements', 'Repuestos vehículos', 'Código, Producto, Marca, Entradas, Salidas, Saldo'],
    ['inventory_movements', 'Hoja1', 'Código, Producto, Promoción, Descuento, Entradas, Salidas'],
    ['inventory_movements', 'Movimientos', 'Fecha, Producto, Entradas, Salidas, Empleado, Vale'],
    ['inventory_movements', 'Movimientos', 'Fecha, SKU, Producto, Tipo, Cantidad, Cotización'],
    ['inventory_movements', 'Hoja1', 'Fecha, SKU, Producto, Entradas, Salidas, Saldo, Cotización'],
    ['historical_sales', 'Ventas promociones', 'Fecha, Código, Producto, Cantidad, Descuento'],
    ['historical_sales', 'Ventas y cotizaciones', 'Fecha, Cliente, Producto, Cantidad, Total'],
    ['historical_sales', 'Ventas con cupones', 'Fecha, Cliente, Producto, Cantidad, Descuento, Total'],
    ['historical_sales', 'Ventas vehículos', 'Fecha, Cliente, Marca, Modelo, Total'],
    ['historical_sales', 'Hoja1', 'Código, Producto, Promoción, Descuento, Cantidad vendida'],
    ['historical_sales', 'Ventas', 'Fecha, No. cotización, Cliente, Total'],
    ['historical_sales', 'Ventas', 'Fecha, Cliente, Producto, Cantidad, Valor, Cotización'],
    ['historical_sales', 'Ventas', 'Fecha, SKU, Producto, Cantidad, Valor, Cotización'],
    ['historical_sales', 'Ventas', 'Fecha, Cliente, Servicio, Valor, Reserva'],
    ['historical_sales', 'Ventas', 'Fecha, Cliente, Producto, Valor, Placa, Vehículo'],
    ['payments_history', 'Recibos de caja', 'Fecha, No. recibo, Cliente, Valor, Cotización'],
    ['payments_history', 'Pagos', 'Fecha, Cliente, Valor pagado, Reserva'],
    ['payments_history', 'Pagos vehículos', 'Fecha, Cliente, Placa, Valor'],
    ['purchases_history', 'Compras', 'Fecha, Proveedor, Producto, Cantidad, Costo, Cotización'],
    ['purchases_history', 'Compras activos fijos', 'Fecha, Proveedor, Código, Nombre, Total'],
    // A payroll already paid keeps its name, and the lock of the payment it is.
    ['payroll_history', 'Nómina pagada', 'Nombre, Cédula, Valor pagado'],
  ])('%s · «%s»: %s: ningún módulo se ofrece ni se acepta a mano', async (kind, sheet, headers) => {
    const file = filled(sheet, headers);
    const table = await realOf(file);
    expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: kind });
    expect(offered(table)).toEqual([]);
    for (const target of ['products', 'customers', 'suppliers'] as const) {
      expect(await realOf(file, { person_targets: { '1|s1': target } })).toMatchObject({ status: 'unsupported', unsupported_kind: kind, target: { key: null } });
    }
    // Revisar reads the same: it neither takes its quantity as stock nor confirms it.
    expect(isHistoryRecord(historyEvidence(headers.split(', '), sheet, file.rows.map((row) => row.split('|'))))).toBe(true);
  });

  it('un kardex con lo que se le dio a un empleado sigue pidiendo el permiso de nómina', async () => {
    expect(await today('Movimientos', 'Fecha, Producto, Entradas, Salidas, Empleado, Vale')).toMatchObject({ is_payroll: true });
    expect(await today('Pagos', 'Fecha, Empleado, Cédula, Anticipo, Valor pagado')).toMatchObject({ is_payroll: true });
  });
});

describe('una venta que solo dicen sus encabezados sigue cerrada (revisión 3)', () => {
  asToday();

  /** Closed: no module is offered, nothing is asked, and none takes it by hand. */
  const expectClosed = async (kind: string, file: Book) => {
    const table = await realOf(file);
    expect([file.sheet, file.headers, table.status, table.unsupported_kind, offered(table), table.decisions.filter((d) => d.status === 'open')]).toEqual([file.sheet, file.headers, 'unsupported', kind, [], []]);
  };

  it.each([
    ['Hoja1', 'No. factura, Fecha, Cliente, Total, Cotización'],
    ['Hoja1', 'No. factura, Fecha, Cliente, Total, No. cotización'],
    ['Reporte', 'Prefijo, No. factura, Fecha, Cliente, Total, Cotización'],
    ['Hoja1', 'No. factura, Fecha, Cliente, NIT, Subtotal, IVA, Total, Cotización'],
    ['Hoja1', 'Factura, Fecha, Cliente, Documento, Teléfono, Total, Cotización'],
    ['Hoja1', 'Comprobante, Fecha, Total, IVA, Cotización'],
    ['Ventas', 'CUFE, Fecha, Cliente, Total, Saldo, Reserva'],
    ['Ventas', 'CUFE, Fecha, Cliente, Total, Saldo, Plan separe'],
    ['Citas', 'CUFE, Fecha, Cliente, Total, Saldo, Hora'],
    ['Hoja1', 'No. factura, Fecha, Total, Empleado, Vale'],
    ['Activos fijos', 'No. factura, Fecha, Cliente, Total'],
    ['Tareas', 'No. factura, Fecha, Cliente, Total'],
    ['Facturación', 'No. factura, Fecha, Cliente, NIT, Subtotal, IVA, Total, No. cotización'],
    ['Hoja1', 'Factura, Fecha, Cliente, NIT, Correo, Total, Pedido, Cotización'],
    ['Reporte', 'Factura, Fecha, Cliente, Total, Cotización'],
    ['Servicio vehículos', 'Factura, Fecha, Cliente, NIT, Teléfono, Placa, Subtotal, IVA, Total'],
    ['Taller vehículos', 'Factura, Fecha, Cliente, Placa, Marca, Total'],
    ['Notas clientes', 'Factura, Fecha, Cliente, NIT, Subtotal, IVA, Total'],
    ['Promociones diciembre', 'Factura, Fecha, Cliente, Descuento, Total'],
    ['Vehículos', 'Factura, Fecha, Placa, Marca, Total'],
    ['Flota', 'Factura, Fecha, Cliente, Placa, Total'],
    ['Hoja1', 'No. cotización, Factura, Fecha, Cliente, Total'],
    ['Activos fijos', 'Factura, Fecha, Cliente, Total'],
    ['Vales', 'Empleado, Cédula, Factura, Fecha, Vale, Total'],
    ['Cotizaciones', 'Factura, Fecha, Cliente, NIT, Subtotal, IVA, Total'],
  ])('«%s»: %s', async (sheet, headers) => {
    const file = filled(sheet, headers);
    await expectClosed('historical_sales', file);
    for (const target of ['products', 'customers', 'suppliers'] as const) {
      expect(await realOf(file, { person_targets: { '1|s1': target } })).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales', target: { key: null } });
    }
  });

  it('una factura con saldo es cartera, que aún no se importa, aunque traiga una cotización', async () => {
    expect(await today('Hoja1', 'CUFE, No. factura, Fecha, Cliente, Total, Saldo, Cotización')).toMatchObject({ status: 'deferred', deferred_kind: 'receivables_opening' });
  });

  it('unas ventas con los vales de un empleado piden el permiso de nómina', async () => {
    expect(await today('Hoja1', 'No. factura, Fecha, Total, Empleado, Vale')).toMatchObject({ unsupported_kind: 'historical_sales', is_payroll: true });
  });

  // Every shape of history with the columns and the sheet of every kind that is not one.
  const HISTORY: [string, string][] = [
    ['historical_sales', 'No. factura, Fecha, Cliente, Total'],
    ['historical_sales', 'Prefijo, Factura, Fecha, NIT, Subtotal, IVA, Total'],
    ['historical_sales', 'Comprobante, Fecha, Total, IVA'],
    ['historical_sales', 'CUFE, Fecha, Cliente, Total'],
    ['historical_sales', 'CUFE, Fecha, Total, Saldo'],
    ['purchases_history', 'No. compra, Fecha, Proveedor, Total'],
    ['payments_history', 'Fecha, No. recibo, Cliente, Valor'],
    ['inventory_movements', 'SKU, Producto, Entradas, Salidas, Saldo'],
  ];
  const COLUMNS = [
    ...['', 'Cotización', 'No. cotización', 'Placa, Modelo', 'Reserva', 'Hora, Servicio', 'Plan separe', 'Empleado, Vale', 'Promoción, Descuento'],
    ...['Cupón, Descuento', 'Oportunidad, Etapa', 'Tarea, Responsable', 'Costo de envío, Ciudad', 'Depreciación', 'Centro de costo', 'Banco, Número de cuenta', 'Nombre bodega, Ciudad'],
  ];
  const SHEETS = [
    ...['Hoja1', 'Cotizaciones', 'Vehículos', 'Activos fijos', 'Promociones', 'Cupones', 'Tareas', 'Notas', 'Oportunidades', 'Citas', 'Planes separe'],
    ...['Anticipos a empleados', 'Centros de costo', 'Cuentas bancarias', 'Bodegas', 'Tarifas de envío'],
  ];
  /** Never closed, before the archive either: with these columns a module or nobody explains the table, and it is asked. */
  const ALWAYS_ASKED: Partial<Record<string, string[]>> = {
    purchases_history: ['Banco, Número de cuenta'],
    payments_history: ['Banco, Número de cuenta'],
    inventory_movements: ['Costo de envío, Ciudad', 'Centro de costo'],
  };
  it.each(HISTORY)('%s · %s: ninguna columna ni hoja de otro tipo le quita el nombre ni el cierre', async (kind, headers) => {
    for (const more of COLUMNS.filter((columns) => !ALWAYS_ASKED[kind]?.includes(columns))) {
      for (const sheet of SHEETS) await expectClosed(kind, filled(sheet, more ? `${headers}, ${more}` : headers));
    }
  });

  it('única excepción: la nómina pagada conserva su nombre, y también queda cerrada', async () => {
    for (const [, headers] of HISTORY) await expectClosed('payroll_history', filled('Nómina pagada', `${headers}, Nombre`));
  });
});

describe('una hoja sin tipo ni módulo se pregunta con una sola seña de productos o de personas', () => {
  asToday();
  const SIGNS = [
    ...['Existencias', 'Stock', 'Exist', 'SKU', 'EAN', 'PLU', 'Código de barras', 'Precio', 'PVP', 'Vlr. venta', 'Vr. Venta', 'P. Venta', 'Valor unitario'],
    ...['Teléfono', 'Celular', 'Cel', 'WhatsApp', 'Correo', 'E-mail', 'Mail', 'Talla, Color'],
  ];
  const LISTS = ['Productos', 'Inventario', 'Clientes', 'Proveedores', 'Terceros', 'Lista de productos', 'Base clientes'];

  it.each(['Prenda', 'Mercancía, Vitrina', 'Evento, Conteo, Turno'])('%s', async (headers) => {
    const plain = await today('Hoja1', headers);
    expect(plain).toMatchObject({ status: 'unsupported', unsupported_kind: 'other' });
    for (const sign of SIGNS) expectAsked(await today('Hoja1', `${headers}, ${sign}`));
    for (const sheet of LISTS) expectAsked(await today(sheet, headers));
  });
});

describe('lo que parece de productos o de personas se pregunta, se parezca o no a un tipo del archivo (lista cerrada)', () => {
  asToday();

  // The same sheet was asked with «Precio» and kept with «Vr. Venta».
  const SHORT = ['Vr. Venta', 'P. Venta', 'Vlr', 'Exist', 'Stk', 'Inventario', 'EAN', 'PLU', 'Código de barras', 'Talla, Color', 'Precio', 'PVP', 'Stock', 'Existencias', 'SKU'];
  it.each([
    ['Repuestos vehículos', 'Repuesto, Marca, Modelo'],
    ['Promociones', 'Prenda, Descuento'],
    ['Hoja1', 'Prenda, Promoción, Descuento'],
    ['Hoja1', 'Mercancía, Cupón, Descuento'],
    ['Activos fijos', 'Equipo, Marca'],
  ])('4a · %s · %s, con cada seña', async (sheet, headers) => {
    // The value of an asset, a coupon or a promotion is its own.
    const own = sheet.startsWith('Repuestos') ? [] : ['Vlr'];
    for (const sign of SHORT.filter((s) => !own.includes(s))) expectAsked(await today(sheet, `${headers}, ${sign}`));
    for (const sign of own) expect(await today(sheet, `${headers}, ${sign}`)).toMatchObject({ status: 'unsupported' });
  });

  it.each([
    ...['Productos, Cantidad', 'Productos, Costo, Cantidad', 'Productos, Marca, Cantidad', 'Artículos, Bodega, Cantidad', 'Referencias, Color, Cantidad'],
    ...['Clientes, Dirección, Barrio', 'Proveedores, Dirección', 'Nombres y apellidos, Dirección, Ciudad', 'Producto, Cantidad'],
  ])('4b · %s, en cualquier hoja', async (headers) => {
    for (const sheet of ['Hoja1', 'Conteo', 'Lista', 'Bodega principal', 'Sede norte']) expectAsked(await today(sheet, headers));
  });

  it.each(['Mercancía, Costo unitario, Cantidad', 'Material, Unidad de medida, Costo', 'Repuesto, Marca, Costo unitario', 'Repuesto, Marca, Und, Costo', 'Material, Valor'])(
    'el costo de cada uno o de tantos: %s',
    async (headers) => expectAsked(await today('Hoja1', headers)),
  );

  it('el contacto de alguien se pregunta; el del dueño de un vehículo con su placa, no', async () => {
    expectAsked(await today('Notas clientes', 'Titular, Celular, Correo, Nota'));
    expect(await today('Vehículos', 'Propietario, Celular, Placa')).toMatchObject({ status: 'unsupported', unsupported_kind: 'vehicles' });
    expect(await today('Vehículos', 'Placa, Marca, Modelo, Color, Cliente, Teléfono')).toMatchObject({ status: 'unsupported', unsupported_kind: 'vehicles' });
  });

  it.each([
    ['Lista de asistencia', 'Nombres y apellidos, Firma'],
    ['Hoja1', 'Prenda, Costo'],
    ['Hoja1', 'Mercancía, Disponible'],
    ['Hoja1', 'Parámetro, Valor'],
  ])('sin ninguna seña se guarda sola: %s · %s', async (sheet, headers) => {
    expect(await today(sheet, headers)).toMatchObject({ status: 'unsupported', unsupported_kind: 'other' });
  });

  /** Every kind that only resembles something, and a sheet nobody knows. What already happened has its own tests. */
  const PLAIN: [ImportUnsupportedKind, string, string][] = [
    ['fixed_assets', 'Activos fijos', 'Activo, Estado, Responsable'],
    ['bank_accounts', 'Cuentas bancarias', 'Banco, Tipo, Número de cuenta'],
    ['cost_centers', 'Centros de costo', 'Código, Centro, Responsable, Estado'],
    ['locations', 'Bodegas', 'Bodega, Dirección, Responsable'],
    ['coupons', 'Hoja1', 'Código cupón, Descuento, Vence, Usos'],
    ['promotions', 'Promociones', 'Promoción, Descuento, Desde, Hasta'],
    ['crm_records', 'Tareas', 'Asunto, Responsable, Estado'],
    ['vehicles', 'Hoja1', 'Placa, Marca, Modelo'],
    ['shipping_rates', 'Hoja1', 'Ciudad, Tarifa de envío'],
    ['quotes', 'Cotizaciones', 'Número, Fecha, Total'],
    ['other', 'Encuesta', 'Pregunta, Respuesta, Puntaje'],
  ];
  /** Each sign, in singular and plural. */
  const SIGNS: Record<string, string[]> = {
    producto: ['Producto', 'Productos', 'Artículo', 'Artículos', 'Referencia', 'Referencias', 'SKU', 'EAN', 'PLU', 'Código de barras', 'Códigos de barras'],
    precio: ['Precio', 'Precios', 'PVP', 'Vr. Venta', 'P. Venta', 'Precio de venta', 'Precios de venta'],
    existencias: ['Existencia', 'Existencias', 'Exist', 'Stock', 'Stk', 'Inventario', 'Inventarios'],
    variante: ['Talla, Color', 'Tallas, Colores'],
    costo: ['Costo unitario', 'Costos unitarios', 'Costo, Cantidad', 'Costos, Cantidades'],
    valor: ['Valor', 'Valores', 'Vlr'],
    persona: ['Cliente', 'Clientes', 'Proveedor', 'Proveedores', 'Tercero', 'Terceros'],
    contacto: ['Teléfono', 'Teléfonos', 'Celular', 'Celulares', 'Correo', 'Correos', 'WhatsApp'],
    documento: ['Cédula', 'Cédulas', 'NIT'],
  };
  /** By name: what is of the kind itself is not a sign (§5.6). */
  const OWN: Partial<Record<ImportUnsupportedKind, string[]>> = {
    fixed_assets: ['valor'],
    coupons: ['valor'],
    promotions: ['valor'],
    shipping_rates: ['valor'],
    quotes: ['valor', 'persona', 'contacto'],
    crm_records: ['valor', 'persona'],
    vehicles: ['persona', 'contacto'],
  };
  it.each(PLAIN)('%s · %s · %s: se guarda sola, y con cada seña que no es suya se pregunta', async (kind, sheet, headers) => {
    expect(await today(sheet, headers)).toMatchObject({ status: 'unsupported', unsupported_kind: kind });
    const kept: string[] = [];
    for (const [sign, columns] of Object.entries(SIGNS)) {
      if (OWN[kind]?.includes(sign)) continue;
      for (const column of columns) {
        const table = await today(sheet, `${headers}, ${column}`);
        if (table.status === 'unsupported') kept.push(column);
      }
    }
    expect(kept).toEqual([]);
  });

  it.each([
    ['fixed_assets', 'Activos fijos', 'Activo, Estado, Responsable, Valor'],
    ['coupons', 'Hoja1', 'Código cupón, Descuento, Vence, Usos, Valor'],
    ['promotions', 'Promociones', 'Promoción, Descuento, Desde, Hasta, Valor'],
    ['shipping_rates', 'Domicilios', 'Barrio, Zona, Valor'],
    ['shipping_rates', 'Hoja1', 'Ciudad, Tarifa de envío, Valor'],
    ['quotes', 'Cotizaciones', 'Número, Fecha, Clientes, Teléfonos, Valor'],
    ['crm_records', 'Hoja1', 'Oportunidad, Clientes, Etapa, Valor'],
    ['vehicles', 'Vehículos', 'Placa, Marca, Modelo, Propietario, Teléfono, Correo'],
  ])('%s · %s · %s: lo suyo no la lleva a preguntar', async (kind, sheet, headers) => {
    expect(await today(sheet, headers)).toMatchObject({ status: 'unsupported', unsupported_kind: kind });
  });
});

describe('un módulo que aún no se importa conserva su tabla (lista cerrada)', () => {
  asToday();
  it.each([
    ['expenses', 'Gastos', 'Fecha, Gasto, Empleado, Anticipo, Valor'],
    ['serial_numbers', 'Vehículos', 'Serial, Referencia, Marca, Modelo, Placa'],
    ['bank_statement', 'Movimientos banco', 'Fecha, Descripción, Débito, Crédito, Saldo, Placa, Modelo'],
  ])('%s · %s · %s', async (kind, sheet, headers) => {
    expect(await today(sheet, headers)).toMatchObject({ deferred_kind: kind });
  });

  it('conservar el nombre no quita el permiso de nómina', async () => {
    expect(await today('Gastos', 'Fecha, Gasto, Empleado, Anticipo, Valor')).toMatchObject({ is_payroll: true });
  });

  it('una hoja llamada como un tipo del archivo, sin lo que ese módulo necesita, va al archivo', async () => {
    expect(await today('Centros de costo', 'Código, Centro, Responsable, Estado')).toMatchObject({ status: 'unsupported', unsupported_kind: 'cost_centers' });
  });
});

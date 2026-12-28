import { IMPORT_ARCHIVE_KINDS, type ImportDeferredKind, type ImportDeferredKindEntry, type ImportUnsupportedKind } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { CascadeRunInput, CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { historyEvidence, isEmployeeAdvanceTable } from './signatures';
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
    book('Cotizaciones', 'Número, Fecha, Cliente, Documento, Teléfono, Total', '12|2025-01-02|Ana|52123456|3001112233|9000'),
    book('Hoja1', 'N° cotización, Cliente, Documento, Teléfono, Correo', '12|Ana|52123456|3001112233|ana@correo.test'),
  ],
  fixed_assets: [book('Hoja1', 'Código, Nombre, Descripción, Depreciación', 'A1|Nevera|Grande|10000'), book('Activos fijos', 'Código, Nombre, Marca', 'A1|Nevera|LG')],
  bank_accounts: [book('Cuentas bancarias', 'Banco, Tipo, Número de cuenta', 'Bancolombia|Ahorros|123')],
  cost_centers: [book('Centros de costo', 'Código, Nombre', '1|Administración'), book('Hoja1', 'Código centro de costo, Nombre centro de costo', '1|Ventas')],
  locations: [book('Bodegas', 'Código, Nombre, Dirección, Ciudad', '1|Norte|Calle 1|Cali')],
  coupons: [book('Hoja1', 'Código cupón, Nombre, Descuento, Vence', 'HOLA|Bienvenida|10|2027-01-01')],
  promotions: [book('Hoja1', 'Promoción, Descuento, Fecha inicio, Fecha fin', 'Navidad|10|2026-12-01|2026-12-31'), book('Promociones', 'Nombre, Código, Descuento', 'Navidad|N1|10')],
  crm_records: [
    book('Hoja1', 'Oportunidad, Cliente, Correo, Etapa, Responsable', 'Dotación|Ana|ana@correo.test|Propuesta|Luis'),
    book('Tareas', 'Nombre, Cliente, Estado', 'Llamar|Ana|Abierta'),
    book('Notas', 'Cliente, Nota', 'Ana|Prefiere la tarde'),
  ],
  vehicles: [book('Hoja1', 'Placa, Marca, Modelo, Nombre', 'ABC123|Mazda|2020|Camioneta')],
  shipping_rates: [book('Hoja1', 'Ciudad, Tarifa de envío', 'Cali|9000'), book('Domicilios', 'Barrio, Valor', 'Centro|5000')],
  employee_advances: [
    book('Hoja1', 'Empleado, Cédula, Anticipo, Fecha', 'Ana Ruiz|1020304050|200000|2025-01-02'),
    book('Anticipos a empleados', 'Nombre, Cédula, Valor', 'Ana Ruiz|1020304050|200000'),
  ],
  payroll_history: [book('Hoja1', 'Empleado, Cédula, Total devengado, Neto a pagar', 'Ana Ruiz|1020304050|2000000|1800000'), book('Nómina pagada', 'Nombre, Cédula, Valor', 'Ana|1020304050|900000')],
  layaway_history: [
    book('Planes separe', 'Cliente, Documento, Teléfono, Total, Estado', 'Ana|52123456|3001112233|9000|Entregado', 'Luis|79123456|3004445566|7000|Cancelado'),
    book('Separes', 'Cliente, Documento, Saldo', 'Ana|52123456|0'),
  ],
  bookings_history: [book('Citas', 'Fecha, Hora, Cliente, Teléfono, Servicio', '2025-01-02|10:00|Ana|3001112233|Corte'), book('Reservas', 'Fecha, Cliente, Servicio, Estado', '2099-01-02|Ana|Corte|Cancelada')],
  other: [book('Encuesta', 'Pregunta, Respuesta, Puntaje', '¿Volverías?|Sí|5')],
};

describe('un caso por tipo de §18.3: al archivo, sin preguntar y sin IA', () => {
  it('están todos los tipos, menos los adjuntos de un ZIP (u6-14) y las hojas ocultas (u6-21a)', () => {
    expect(IMPORT_ARCHIVE_KINDS.filter((kind) => !KINDS[kind])).toEqual(['attachments', 'hidden_sheet']);
  });

  it.each(Object.entries(KINDS).flatMap(([kind, books]) => books!.map((b): [string, string, Book] => [kind, `${b.sheet}: ${b.headers}`, b])))(
    '%s · %s',
    async (kind, _name, sheet) => {
      const table = await classify(sheet, kind === 'other' ? { ai_disabled: true } : {});
      expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: kind, target: { key: null }, movement: { kind: null } });
      expect(table.decisions.filter((d) => d.status === 'open')).toEqual([]);
      expect(ask).not.toHaveBeenCalled();
    },
  );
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
    expect(offered(await classify(quotes))).toContain('customers');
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
    ['planes separe con saldo', book('Planes separe', 'Cliente, Documento, Teléfono, Total, Saldo', 'Ana|52123456|3001112233|9000|4000', 'Luis|79123456|3004445566|7000|0'), 'layaway_opening'],
    ['un plan sin estado ni saldo', book('Planes separe', 'Cliente, Documento, Teléfono', 'Ana|52123456|3001112233'), 'layaway_opening'],
    ['reservas futuras', book('Citas', 'Fecha, Hora, Cliente, Servicio', '2025-01-02|10:00|Ana|Corte', '2099-01-02|10:00|Luis|Corte'), 'bookings_opening'],
  ])('%s: es de su módulo, que llega después, y nunca un cliente', async (_what, sheet, kind) => {
    expect(await classify(sheet, {}, NOT_YET)).toMatchObject({ status: 'deferred', deferred_kind: kind });
  });
});

it('anticipos de empleados: se reconocen por sus encabezados, para pedir el permiso de nómina', () => {
  expect(isEmployeeAdvanceTable(['Empleado', 'Cédula', 'Anticipo'])).toBe(true);
  expect(isEmployeeAdvanceTable(['Cliente', 'Documento', 'Anticipo'])).toBe(false);
});

import { createReceivablesVexTools } from '../../../../ai-engine/tools/domains/receivables-vex.tools';
import { MCP_MAX_CHARS } from '../mcp.constants';
import { MCP_DIRECT_ACTIONS } from './mcp-catalog';
import {
  cleanMcpData,
  HIDDEN,
  renderMcpData,
  UnknownMcpListError,
} from './mcp-output';

const hide = (value: unknown) => cleanMcpData(value, false);
const show = (value: unknown) => cleanMcpData(value, true);

describe('lo que recibe una IA externa', () => {
  it.each([
    'document_number', 'customer_tax_id', 'nit', 'phone', 'telefono', 'customer_phone',
    'email', 'customer_email', 'correo', 'address_line1', 'direccion', 'lat', 'longitud',
    'base_salary', 'net_pay', 'bank_account_number', 'account_holder', 'birthDate',
    'prepaid_medicine_monthly', 'payment_instructions', 'whatsapp_number', 'fiscal_address',
    'bre_b_key', 'breBKey', 'health_plan',
  ])('oculta %s salvo que la llave lo permita', (key) => {
    expect(hide({ [key]: 'dato' })).toEqual({ [key]: HIDDEN });
    expect(show({ [key]: 'dato' })).toEqual({ [key]: 'dato' });
  });

  it.each([
    'total', 'ingresos', 'stock_available', 'order_number', 'invoice_number', 'name', 'sku',
    'document_type', 'has_email', 'payment_method', 'platform', 'unit', 'units', 'created_at',
    'category', 'latest_order', 'average', 'percentage', 'planned_total', 'items_count',
    'average_age', 'by_age', 'open_by_age', 'age_range', 'whatsapp_sales', 'phone_orders',
    'minimum_wage', 'health_employee_rate', 'health_employer_rate', 'nombre_bodega',
  ])('deja ver %s', (key) => {
    expect(hide({ [key]: 'dato' })).toEqual({ [key]: 'dato' });
  });

  it.each([
    'password', 'api_key', 'technicalKey', 'clave_tecnica', 'software_pin', 'certificate',
    'access_token', 'public_token', 'webhook_secret', 'qr_data_url', 'public_url', 's3_key',
  ])('%s no sale nunca, ni con datos personales', (key) => {
    expect(show({ a: 1, [key]: 'x' })).toEqual({ a: 1 });
  });

  it('un certificado de retención es un documento, no una credencial', () => {
    expect(show({ withholding_certificate: { total: 1 } })).toEqual({
      withholding_certificate: { total: 1 },
    });
  });

  it('los filtros de un disparador de WhatsApp no son un celular', () => {
    const trigger = { kind: 'event', event: 'whatsapp.message_received', whatsapp: { keywords: ['precio'] } };
    expect(cleanMcpData(trigger, false)).toEqual(trigger);
    expect(cleanMcpData({ whatsapp: '3001234567' }, false)).toEqual({ whatsapp: HIDDEN });
  });

  it('el mensaje de un cliente solo sale con permiso de datos personales', () => {
    const message = { message_id: 1, conversation_id: 2, excerpt: 'Soy Ana Pérez, barrio Centro' };
    expect(hide(message)).toEqual({ ...message, excerpt: HIDDEN });
    expect(show(message)).toEqual(message);
    expect(hide({ excerpt: 'Columna A' })).toEqual({ excerpt: 'Columna A' });
  });

  it('limpia contacto y documentos dentro de textos', () => {
    expect(
      hide('Ana · CC 1.020.345.678, cel 300 123 4567, ana@x.co, NIT 900123456-7'),
    ).toBe(`Ana · CC ${HIDDEN}, cel ${HIDDEN}, ${HIDDEN}, NIT ${HIDDEN}`);
  });

  it.each([
    ['Llamar al 6014567890', `Llamar al ${HIDDEN}`],
    ['fijo (601) 456 7890', `fijo ${HIDDEN}`],
    ['cédula de Ana 1032456789', `cédula de Ana ${HIDDEN}`],
    ['cedula de Ana Ruiz: 1.032.456.789', `cedula de Ana Ruiz: ${HIDDEN}`],
    ['Entregar en Cra 7 # 12-34', `Entregar en ${HIDDEN}`],
    ['Calle 45A sur No. 12B-34, apto 2', `${HIDDEN}, apto 2`],
    ['Entregar en Cra 7 12-34', `Entregar en ${HIDDEN}`],
    ['cel (300) 123 4567', `cel ${HIDDEN}`],
    ['+57 (300) 123-4567', HIDDEN],
    ['(+57) 300 123 4567', HIDDEN],
    ['(3001234567)', `(${HIDDEN})`],
    ['TI 1002345678', `TI ${HIDDEN}`],
    ['T.I. 1.002.345.678', `T.I. ${HIDDEN}`],
    ['C.C 1032456789', `C.C ${HIDDEN}`],
    ['CC. 1.032.456.789', `CC. ${HIDDEN}`],
    ['Documento de identidad 1032456789', `Documento de identidad ${HIDDEN}`],
    ['documento de identidad de Ana: 1032456789', `documento de identidad de Ana: ${HIDDEN}`],
    ['identificación 1032456789', `identificación ${HIDDEN}`],
    ['pasaporte AB123456', `pasaporte ${HIDDEN}`],
    ['Pasaporte No. 123456789', `Pasaporte No. ${HIDDEN}`],
    ['cel 300 123 45 67', `cel ${HIDDEN}`],
    ['cel 300 12 34 567', `cel ${HIDDEN}`],
    ['cel 300-12-345-67', `cel ${HIDDEN}`],
    ['fijo 601 456 78 90', `fijo ${HIDDEN}`],
    ['Entregar en KR 7 # 12 34', `Entregar en ${HIDDEN}`],
    ['Cl 45A No. 12B 34, apto 2', `${HIDDEN}, apto 2`],
  ])('limpia «%s»', (text, clean) => {
    expect(hide({ nota: text })).toEqual({ nota: clean });
    expect(show({ nota: text })).toEqual({ nota: text });
  });

  it.each([
    'Para ti 1.200.000 de descuento',
    'Calle 80, talla 12-34',
    'Entrega en calle 80 2026-12-25',
    'Factura FV-120 por (300) unidades',
    'Vendió 350 por 1.200.000',
    'Salida 300 2026-12-25',
    'Calle 80 12 34 unidades',
  ])('no toca «%s»', (nota) => {
    expect(hide({ nota })).toEqual({ nota });
  });

  it('el número de una factura se ve; el documento de una persona, no', () => {
    const invoice = { document: 'FV-120', original_amount: 100, balance: 50 };
    const payable = {
      document_number: '3104567890',
      original_amount: 100,
      supplier: { name: 'Acme' },
    };
    const entry = { origin: { display: 'Factura FV-120', document: 'Factura' } };
    const failure = { failure_ref: 4, document: 'FV-9' };
    for (const value of [invoice, payable, entry, failure]) {
      expect(hide(value)).toEqual(value);
    }

    // Persona adentro de la cuenta, o cualquier registro que no sea una cuenta.
    expect(
      hide({ ...payable, customer: { name: 'Ana', document_number: '1032456789' } }),
    ).toMatchObject({ customer: { name: 'Ana', document_number: HIDDEN } });
    for (const person of [
      { name: 'Ana', document: 'CC 1032456789' },
      { name: 'Ana', document_number: '1032456789', balance: 100 },
      { display: 'Ana', document_number: '1032456789' },
      { document: '1032456789', document_type: 'CC', original_amount: 1 },
      { document: '1032456789', phone: null, original_amount: 1 },
    ]) {
      expect(JSON.stringify(hide(person))).not.toContain('1032456789');
    }
  });

  it('si hay varios documentos, se ve cuál escoger', () => {
    const options = [
      { document: 'Factura FV-120', date: '2026-12-01' },
      { document: 'Factura FV-1201', date: null },
    ];
    expect(hide({ options })).toEqual({ options });
    for (const person of [
      { document: '1032456789', date: '2026-12-01' },
      { document: 'CC 1032456789', date: '2026-12-01' },
      { document: 'CC 1032456789', date: '2026-12-01', name: 'Ana' },
    ]) {
      expect(JSON.stringify(hide(person))).not.toContain('1032456789');
    }
  });

  it('la retención de un empleado no deja ver la base, que es su salario', () => {
    const row = { counterparty_type: 'employee', base_amount: 5000000, withholding_amount: 90000 };
    expect(hide(row)).toEqual({
      counterparty_type: 'employee',
      base_amount: HIDDEN,
      withholding_amount: HIDDEN,
    });
    expect(show(row)).toEqual(row);
    const supplier = { ...row, counterparty_type: 'persona_juridica' };
    expect(hide(supplier)).toEqual(supplier);
  });

  it('la suscripción de Vendix no sale, ni con datos personales', () => {
    expect(show({ subscription_state: 'Plan: pro', total: 1 })).toEqual({ total: 1 });
  });

  it('deja ver montos enteros y códigos que parecen un celular', () => {
    const value = {
      total: '3500000000',
      total_amount: '3120000000',
      sku: '3104567890',
      order_number: '6014567890',
      nota: 'Copia de la cédula del 2026-12-25, calle 80, talla 12-34',
    };
    expect(hide(value)).toEqual(value);
    // Solo el número suelto: un texto en esos campos se limpia igual.
    expect(hide({ total: 'cel 3104567890', nota: '3104567890' })).toEqual({
      total: `cel ${HIDDEN}`,
      nota: HIDDEN,
    });
  });

  it('no confunde dinero, fechas ni códigos de barras con un celular', () => {
    const value = {
      total: '3120000000.00',
      monto: 3001234567,
      fecha: '2026-12-25T10:00:00.000Z',
      barcode: '7701234567890',
    };
    expect(hide(value)).toEqual(value);
  });

  it('quita llaves, sesiones y enlaces firmados de cualquier texto', () => {
    const text = `vdx_live_ab12cd_${'x'.repeat(43)} eyJhbGciOi.eyJzdWIiOi.abc https://b.s3.amazonaws.com/f.pdf?X-Amz-Signature=abc`;
    expect(show(text)).toBe('[retirado] [retirado] [retirado]');
  });

  it('respeta fechas y decimales', () => {
    const decimal = { toJSON: () => '10.50' };
    expect(hide({ a: new Date('2026-01-01T00:00:00Z'), b: decimal })).toEqual({
      a: '2026-01-01T00:00:00.000Z',
      b: '10.50',
    });
  });

  it('entrega máximo 100 filas y dice desde dónde seguir', () => {
    const rows = Array.from({ length: 250 }, (_, id) => ({ id }));
    const first = JSON.parse(renderMcpData({ total: 250, rows }, { personalData: false })!);
    expect(first.datos).toMatchObject({ total: 250 });
    expect(first.datos.rows).toHaveLength(100);
    expect(first.filas).toEqual({ desde: 0, mostradas: 100, total: 250, siguiente: 100 });
    const last = JSON.parse(
      renderMcpData({ total: 250, rows }, { personalData: false, desde: 200 })!,
    );
    expect(last.datos.rows).toHaveLength(50);
    expect(last.filas.siguiente).toBeUndefined();
  });

  describe('una lista recortada nunca pasa por completa', () => {
    const list = (length: number) => Array.from({ length }, (_, n) => ({ n }));
    const page = (raw: unknown, extra: { desde?: number; lista?: string } = {}) =>
      JSON.parse(renderMcpData(raw, { personalData: false, ...extra })!);
    const ledger = {
      movements_total: 180,
      accounts: [
        { account: '1305 Clientes', movements: list(180) },
        { account: '1310 Otras', movements: list(3) },
      ],
    };

    it('el auxiliar avisa cuántos movimientos faltan y se puede seguir hasta el último', () => {
      const first = page(ledger);
      expect(first.datos.accounts[0].movements).toHaveLength(100);
      expect(first.datos.accounts[1].movements).toHaveLength(3);
      expect(first.listas_recortadas).toEqual([
        { lista: '/accounts/0/movements', mostradas: 100, total: 180, siguiente: 100 },
      ]);
      expect(first.aviso).toContain('no presentes esto como completo');

      const [{ lista, siguiente }] = first.listas_recortadas;
      const rest = page(ledger, { lista, desde: siguiente });
      expect(rest.datos).toHaveLength(80);
      expect(rest.datos[79]).toEqual({ n: 179 });
      expect(rest.filas).toEqual({ desde: 100, mostradas: 80, total: 180 });
      expect(rest.aviso).toBeUndefined();
    });

    it('la segunda lista larga de una respuesta también avisa', () => {
      const first = page({ ventas: list(300), pagos: list(150) });
      expect(first.filas).toMatchObject({ total: 300, siguiente: 100 });
      expect(first.listas_recortadas).toEqual([
        { lista: '/pagos', mostradas: 100, total: 150, siguiente: 100 },
      ]);
    });

    it('en la segunda página, la ruta sigue siendo la de la respuesta completa', () => {
      const raw = { filas_del_dia: [...list(120), { detalle: list(110) }] };
      const [cut] = page(raw, { desde: 100 }).listas_recortadas;
      expect(cut.lista).toBe('/filas_del_dia/120/detalle');
      expect(page(raw, { lista: cut.lista, desde: 100 }).datos).toHaveLength(10);
    });

    it('si una sola fila no cabe, trae menos de adentro en vez de fallar', () => {
      const long = Array.from({ length: 90 }, (_, n) => ({ n, nota: 'x'.repeat(1500) }));
      const text = renderMcpData({ accounts: [{ movements: long }] }, { personalData: false })!;
      expect(text.length).toBeLessThanOrEqual(MCP_MAX_CHARS);
      const [cut] = JSON.parse(text).listas_recortadas;
      expect(cut).toMatchObject({ lista: '/accounts/0/movements', total: 90 });
      expect(cut.mostradas).toBeLessThan(90);
    });

    it('una respuesta completa no lleva avisos', () => {
      const whole = page({ rows: list(100) });
      expect(Object.keys(whole)).toEqual(['nota', 'datos']);
    });

    it.each(['/no/existe', '/accounts', 'x', '/__proto__', '/accounts/0/account'])(
      '«%s» solo se acepta si es una lista de la respuesta',
      (lista) => {
        const read = () => page(ledger, { lista });
        if (lista === '/accounts') expect(read().datos).toHaveLength(2);
        else expect(read).toThrow(UnknownMcpListError);
      },
    );
  });

  it('nunca pasa del tope de tamaño', () => {
    const rows = Array.from({ length: 100 }, (_, id) => ({ id, nota: 'x'.repeat(2000) }));
    const text = renderMcpData({ rows }, { personalData: false })!;
    expect(text.length).toBeLessThanOrEqual(MCP_MAX_CHARS);
    expect(JSON.parse(text).filas.siguiente).toBeGreaterThan(0);
    expect(
      renderMcpData({ texto: 'x'.repeat(MCP_MAX_CHARS) }, { personalData: false }),
    ).toBeNull();
  });
});

/**
 * Lo que devuelve de verdad cada consulta directa, con la llave por defecto
 * (sin datos personales). La cartera corre su código real; las demás copian
 * la respuesta de su consulta en `ai-engine/tools`.
 */
describe('las consultas directas, con los datos personales ocultos', () => {
  /* eslint-disable @typescript-eslint/no-explicit-any -- respuestas JSON sueltas */
  const DAY = new Date('2026-12-01T00:00:00.000Z');
  const account = {
    id: 11,
    document_number: 'FV-120',
    status: 'overdue',
    original_amount: 300000,
    paid_amount: 50000,
    balance: 250000,
    issue_date: DAY,
    due_date: DAY,
    customer: { name: 'Ana Ruiz', phone: '3001112233', email: 'ana@x.co' },
  };
  const tools = createReceivablesVexTools({
    storeTimezone: async () => 'America/Bogota',
    agingService: {
      getAgingReport: async () => ({
        buckets: { days_1_30: 250000 },
        total: 250000,
        record_count: 1,
      }),
      getAgingDetail: async () => [
        { customer_id: 5, customer_name: 'Ana Ruiz', bucket: 'days_1_30', balance: 250000 },
      ],
    },
    accountsReceivableService: {
      findAll: async () => ({ data: [account], meta: { total: 1 } }),
    },
  } as never);
  const run = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(
      (await tools
        .find((tool) => tool.name === name)!
        .handler!(args, { store_id: 1 } as never)) as string,
    );
  const answer = (raw: unknown) =>
    JSON.parse(renderMcpData(raw, { personalData: false })!).datos;

  /** Rutas que cambiaron al pasar por el filtro: ocultas o retiradas. */
  const changed = (before: any, after: any, path = ''): string[] =>
    before && typeof before === 'object'
      ? Object.keys(before).flatMap((key) =>
          changed(before[key], after?.[key], path ? `${path}.${key}` : key),
        )
      : before === after
        ? []
        : [path];

  const order = {
    order_id: 1,
    numero: 'ORD-1',
    cliente: 'Ana Ruiz',
    customer_id: 5,
    estado: 'finished',
    canal: 'pos',
    tipo_entrega: 'home_delivery',
    total: 119000,
    pagado: 100000,
    saldo_pendiente: 19000,
    cumplimiento_despacho: 'pending',
    items: 2,
    creada: '2026-12-25T10:00:00.000Z',
  };
  const DIRECT: Record<
    (typeof MCP_DIRECT_ACTIONS)[number],
    { data: () => unknown; hidden: string[] }
  > = {
    get_business_snapshot: {
      data: () => ({
        store_profile: '- Comercio: **Tienda**\n- Zona horaria: America/Bogota',
        business_metrics: '- Ingresos de la semana: 1500000\n- Mejor día: 2026-12-20 (12 órdenes)',
        active_modules: 'Módulos habilitados en el panel: orders, products.',
        subscription_state: '- Estado: active\n- Plan: pro',
        current_datetime: 'jueves, 25 de diciembre de 2026, 10:00',
      }),
      hidden: ['subscription_state'],
    },
    get_sales_report: {
      data: () => ({
        periodo: { desde: '2026-12-01', hasta: '2026-12-25' },
        canal: 'todos',
        totales: {
          ingresos: 3120000000,
          ordenes: 3,
          ticket_promedio: 50000,
          unidades_vendidas: 5,
          clientes_distintos: 2,
        },
        variacion_vs_periodo_anterior: { ingresos_pct: 4.5, ordenes_pct: null },
      }),
      hidden: [],
    },
    get_top_products: {
      data: () => ({
        ordenado_por: 'facturación',
        mostrando: 1,
        data: [
          {
            product_id: 1,
            producto: 'Café 500 g',
            sku: '3104567890',
            unidades_vendidas: 4,
            ingresos: 80000,
            precio_promedio: 20000,
            margen_pct: 30,
          },
        ],
      }),
      hidden: [],
    },
    find_products: {
      data: () => ({
        summary: '1 de 1 encontrados',
        columns: ['product_id', 'nombre', 'precio_base', 'existencias'],
        rows: [[1, 'Café 500 g', 20000, 8]],
        locations: { 3: 'Principal' },
        stock_by_location: { 1: { 3: 8 } },
      }),
      hidden: [],
    },
    get_product: {
      data: () => ({
        product: { product_id: 1, name: 'Café', sku: 'CAF', barcode: '7701234567890' },
        pricing: { cost_price: 9000, base_price: 20000, tax_rate_pct: 19, unit_price: 23800 },
        inventory: {
          available: 8,
          reorder_point: 2,
          by_location: [{ location_id: 3, location: 'Principal', available: 8, reserved: 0 }],
        },
        variants: { count: 1, items: [{ product_variant_id: 2, label: 'Talla M', sku: 'CAF-M' }] },
      }),
      hidden: [],
    },
    get_stock_levels: {
      data: () => ({
        summary: '1 registro(s) de existencias',
        data: [
          {
            product_id: 1,
            product: 'Café',
            sku: 'CAF',
            manages_inventory: true,
            location: 'Principal',
            location_type: 'warehouse',
            on_hand: 8,
            reserved: 0,
            available: 8,
            reorder_point: 2,
          },
        ],
      }),
      hidden: [],
    },
    list_orders: {
      data: () => ({ paginacion: { total_ordenes: 1, pagina: 1 }, mostrando: 1, data: [order] }),
      hidden: [],
    },
    get_order: {
      data: () => ({
        orden: { order_id: 1, numero: 'ORD-1', estado: 'finished', creada: order.creada },
        cliente: { customer_id: 5, nombre: 'Ana Ruiz', telefono: '3001112233' },
        totales: { subtotal: 100000, impuestos: 19000, total: 119000, saldo_pendiente: 19000 },
        items: [{ product_id: 1, producto: 'Café', sku: 'CAF', cantidad: 2, total_linea: 40000 }],
        pagos: [{ payment_id: 1, metodo: 'Efectivo', monto: 100000, estado: 'succeeded' }],
        envio: { metodo: 'Domicilio', zona: 'Norte', direccion: { linea: 'Cra 7 # 12-34' } },
        factura_electronica: { numero: 'FV-120', nota: 'Factura ACEPTADA por la DIAN.' },
      }),
      hidden: ['cliente.telefono', 'envio.direccion.linea'],
    },
    find_customer: {
      data: () => ({
        matched_by: 'nombre',
        match_count: 1,
        customers: [
          {
            customer_id: 5,
            name: 'Ana Ruiz',
            document: 'CC 1032456789',
            phone: '3001112233',
            city: 'Bogotá',
            finished_orders: 3,
            total_spent: 150000,
            last_purchase_at: '2026-12-20',
          },
        ],
      }),
      hidden: ['customers.0.document', 'customers.0.phone'],
    },
    list_purchase_orders: {
      data: () => ({
        resumen: '1 orden(es) de 1 en total',
        ordenes: [
          {
            purchase_order_id: 1,
            order_number: 'OC-1',
            supplier_id: 2,
            supplier: 'Acme',
            location: 'Principal',
            status: 'approved',
            payment_status: 'pending',
            total: 90000,
            order_date: '2026-12-20',
          },
        ],
      }),
      hidden: [],
    },
    list_expenses: {
      data: () => ({
        data: [
          {
            id: 1,
            description: 'Arriendo',
            amount: '1500000',
            currency: 'COP',
            state: 'paid',
            expense_date: '2026-12-01',
            expense_categories: { id: 1, name: 'Local' },
            created_by_user: { id: 3, first_name: 'Laura', last_name: 'Díaz' },
          },
        ],
        meta: { total: 1 },
      }),
      hidden: [],
    },
    get_receivables_aging: { data: () => run('get_receivables_aging'), hidden: [] },
  };

  it('están todas', () => {
    expect(Object.keys(DIRECT).sort()).toEqual([...MCP_DIRECT_ACTIONS].sort());
  });

  it.each(MCP_DIRECT_ACTIONS)('%s: solo se tapa lo personal', async (name) => {
    const raw = JSON.parse(JSON.stringify(await DIRECT[name].data()));
    expect(changed(raw, answer(raw))).toEqual(DIRECT[name].hidden);
  });

  it('«¿cuánto me deben y hace cuánto?» trae la cartera por edades', async () => {
    const aging = answer(await run('get_receivables_aging'));
    const range = { range: '1 a 30 días', amount: 250000 };
    expect(aging.by_age).toContainEqual(range);
    expect(aging.top_customers[0]).toMatchObject({ customer: 'Ana Ruiz', total: 250000 });
    expect(aging.top_customers[0].by_age).toContainEqual(range);
  });
  it('«¿de qué facturas?» trae el número y las edades, sin el teléfono', async () => {
    const statement = answer(await run('get_customer_statement', { customer_id: 5 }));
    expect(statement.accounts[0]).toMatchObject({ document: 'FV-120', balance: 250000 });
    expect(JSON.stringify(statement.accounts)).not.toContain(HIDDEN);
    expect(statement.open_by_age).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: 250000 }),
    ]));
    expect(statement.collection_profile).toEqual({ phone: HIDDEN });
  });
});

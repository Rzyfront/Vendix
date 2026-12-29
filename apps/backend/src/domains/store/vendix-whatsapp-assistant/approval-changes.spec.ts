import type { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import type { RegisteredTool, ToolPreview } from '../../../ai-engine/tools/interfaces/tool.interface';
import { collectToolCatalog } from '../../../ai-engine/tools/tool-catalog.test-helper';
import { parseWebhook } from '../../../vendix-whatsapp/inbound/vendix-whatsapp-inbound.parser';
import {
  APPROVABLE_CHANGES,
  APPROVAL_READ_TOOL_NAMES,
  AmountReader,
  approvableTools,
  changeAmount,
  describeChange,
  isApprovable,
  readAmount,
} from './approval-changes';
import {
  type ArgRule,
  changeDetails,
  DETAIL,
  type DetailReader,
  mask,
  type OrderQuoter,
  SHOWN_ARGS,
  TOLD,
  type WithholdingQuoter,
  withKnownMethod,
  withScreenMethod,
} from './approval-details';
import { looksLikeAmount } from './assistant-commands';
import { CONSULT_TOOL_NAMES, consultTools } from './consult-tools';
import { isHidden, safeReply } from './safe-reply';

const preview = (extra: Partial<ToolPreview> = {}): ToolPreview => ({
  status: 'ok',
  target: 'Café 500 g',
  changes: [],
  ...extra,
});
const pesos = (value: number) => `$${value.toLocaleString('es-CO')}`;
const writing = { isTool: () => false, money: pesos };
const nothing = { hides: [], lines: [] };
const change = (field: string, to: unknown, from: unknown = null) => ({ field, label: field, from, to });

/** Todo lo que puede recibir una herramienta, con la misma forma que `SHOWN_ARGS`. */
function argPaths(schema: any, prefix = ''): string[] {
  return Object.entries<any>(schema?.properties ?? {}).flatMap(([key, value]) => {
    const path = `${prefix}${key}`;
    if (value.items?.properties) return argPaths(value.items, `${path}[].`);
    return value.properties ? argPaths(value, `${path}.`) : [path];
  });
}

describe('qué se aprueba por WhatsApp (T3.3)', () => {
  let catalog: Pick<AIToolRegistry, 'get'>;

  beforeAll(() => {
    const tools = new Map(collectToolCatalog().map(({ tool }): [string, RegisteredTool] => [tool.name, tool]));
    catalog = { get: (name) => tools.get(name) };
  });

  it('cada cambio de la lista existe en Vex, muestra su resumen y pide confirmar', () => {
    expect(approvableTools(catalog)).toEqual(Object.keys(APPROVABLE_CHANGES));
  });

  it('cada dato que reciben tiene dónde mostrarse: uno nuevo hace fallar esto', () => {
    for (const action of Object.keys(APPROVABLE_CHANGES)) {
      const paths = argPaths(catalog.get(action)?.parameters);
      expect({ action, paths: Object.keys(SHOWN_ARGS[action] ?? {}).sort() }).toEqual({ action, paths: paths.sort() });
    }
    expect(Object.keys(SHOWN_ARGS).sort()).toEqual(Object.keys(APPROVABLE_CHANGES).sort());
  });

  it('no ofrece vender y cobrar en un paso: esa venta queda sin impuestos ni asiento', () => {
    expect(isApprovable(catalog, 'create_pos_payment')).toBe(false);
    expect(['create_order', 'pay_order'].every((name) => isApprovable(catalog, name))).toBe(true);
  });

  it('cada lectura de la lista existe y solo lee', () => {
    const names = [...CONSULT_TOOL_NAMES, ...APPROVAL_READ_TOOL_NAMES];
    expect(consultTools(catalog, APPROVAL_READ_TOOL_NAMES)).toEqual(names);
    expect(new Set(names).size).toBe(names.length);
  });

  it('deja fuera nómina, clientes, usuarios, contabilidad y llamadas abiertas', () => {
    expect(Object.keys(APPROVABLE_CHANGES).join()).not.toMatch(
      /payroll|employee|customer|crm|user|role|permission|certificate|resolution|journal|account|subscription|workflow|bulk|import|endpoint|delete/,
    );
  });
});

describe('de cuánto es el cambio', () => {
  const db = {
    orders: { findFirst: async () => ({ grand_total: '59500.00' }) },
    invoices: { findFirst: async () => null },
  } as unknown as AmountReader;

  it('sale de Vendix, no de lo que diga la IA', async () => {
    expect(await changeAmount('create_invoice_from_order', { order_id: 1, amount: 1 }, preview(), db)).toEqual({
      needed: true,
      value: 59500,
      label: 'Valor',
    });
    expect(await changeAmount('create_expense', { amount: 45000 }, preview(), db)).toEqual({
      needed: true,
      value: 45000,
      label: 'Valor',
    });
    expect(await changeAmount('update_product', {}, preview(), db)).toEqual({ needed: false });
  });

  it('una devolución pide lo que recibe el cliente, con los intereses que se le devuelven (QUI-1398)', async () => {
    const amount = { field: 'monto', label: 'Monto a devolver', from: null, to: 1000000 };
    const total = { field: 'total_al_cliente', label: 'Total que recibe el cliente', from: null, to: 1040000 };
    expect(await changeAmount('refund_order', {}, preview({ changes: [amount] }), db)).toMatchObject({ value: 1000000 });
    expect(await changeAmount('refund_order', {}, preview({ changes: [amount, total] }), db)).toEqual({
      needed: true,
      value: 1040000,
      label: 'Total que recibe el cliente',
    });
  });

  it('si es dinero y no se sabe cuánto, lo dice', async () => {
    for (const [action, args] of [
      ['validate_invoice', { invoice_id: 9 }],
      ['create_expense', {}],
      ['create_expense', { amount: -5 }],
      ['refund_order', {}],
    ] as const) {
      expect(await changeAmount(action, args, preview(), db)).toMatchObject({ needed: true, value: null });
    }
  });

  describe('cancelar una orden', () => {
    const sale = (order: object, abonos: object[] = []) =>
      ({
        orders: { findFirst: async () => ({ total_paid: '0', payments: [], refunds: [], ...order }) },
        accounts_receivable: { findMany: async () => [{ ar_payments: abonos }] },
      }) as unknown as AmountReader;
    const payment = (over: object = {}) => ({ id: 1, state: 'succeeded', amount: '100000.00', withheld_amount: null, gateway_response: null, ...over });
    const refund = (over: object = {}) => ({ state: 'completed', amount: '40000', payment_id: 1, ar_payment_id: null, notes: null, ...over });
    const abono = (over: object = {}) => ({ payment_id: null, amount: '30000', refunds: null, ...over });
    const toCancel = (db: AmountReader) => changeAmount('cancel_order', { order_id: 1 }, preview(), db);

    it.each<[string, AmountReader, number]>([
      ['los pagos recibidos, aunque el saldo guardado diga 0', sale({ payments: [payment()] }), 100000],
      ['lo pagado sin lo que ya se devolvió', sale({ payments: [payment({ state: 'partially_refunded' })], refunds: [refund()] }), 60000],
      ['los abonos de cartera', sale({ payment_form: '2' }, [abono()]), 30000],
      ['un abono hecho con un pago, una sola vez', sale({ payments: [payment()] }, [abono({ payment_id: 1 })]), 100000],
      [
        'solo el abono que no se ha devuelto',
        sale({ refunds: [refund({ payment_id: null, ar_payment_id: 9 })] }, [abono({ refunds: { state: 'completed' } }), abono({ amount: '5000' })]),
        5000,
      ],
    ])('pide escribir %s', async (_case, db, value) => {
      expect(await toCancel(db)).toEqual({ needed: true, value, label: 'Pagado en la orden' });
    });

    it('sin dinero recibido no pide nada', async () => {
      expect(await toCancel(sale({}))).toEqual({ needed: false });
      expect(await toCancel(sale({ total_paid: '100000', payments: [payment({ state: 'pending' }), payment({ state: 'cancelled' })] }))).toEqual({ needed: false });
    });

    it('si la orden no es de la tienda, no se sabe cuánto', async () => {
      const missing = { orders: { findFirst: async () => null } } as unknown as AmountReader;
      expect(await toCancel(missing)).toMatchObject({ value: null });
    });
  });

  it('recibir una compra pide lo que llega con impuestos; solo aprobarla, su total', async () => {
    const purchase = {
      purchase_orders: {
        findFirst: async () => ({
          total_amount: '5950000.00',
          purchase_order_items: [
            { id: 7, quantity_ordered: 100, unit_cost: '50000', tax_amount: '950000', tax_rate: '19' },
          ],
        }),
      },
    } as unknown as AmountReader;
    const args = { purchase_order_id: 1, action: 'receive', items: [{ id: 7, quantity_received: 1 }] };
    const receiving = preview({ changes: [change('reception', 'Café: 1u')] });
    expect(await changeAmount('approve_receive_purchase_order', args, receiving, purchase)).toEqual({
      needed: true,
      value: 59500,
      label: 'Valor de lo que recibes, con impuestos',
    });
    expect(await changeAmount('approve_receive_purchase_order', args, preview(), purchase)).toEqual({
      needed: true,
      value: 5950000,
      label: 'Total de la orden',
    });
    const other_line = { ...args, items: [{ id: 8, quantity_received: 1 }] };
    expect(await changeAmount('approve_receive_purchase_order', other_line, receiving, purchase)).toMatchObject({
      value: null,
    });
  });
});

describe('el valor que escribe la persona', () => {
  it.each<[string, number]>([
    ['150000', 150000],
    ['$150.000', 150000],
    ['$ 1.250.000 pesos', 1250000],
    ['150,000.50', 150000.5],
    ['150.000,50', 150000.5],
    ['99,9', 99.9],
    ['0', 0],
  ])('«%s»', (text, value) => expect(readAmount(text)).toBe(value));

  it.each(['sí', '150 mil', '1.50.000', '150.000 y ya', '-5', '1.000.00', '1.000,000', ''])(
    '«%s» no es un valor',
    (text) => expect(readAmount(text)).toBeNull(),
  );
});

describe('el resumen', () => {
  it('muestra cada dato antes y después, en palabras de la persona', () => {
    const text = describeChange(
      preview({
        changes: [
          { field: 'price', label: 'Precio', from: 12000, to: 13500 },
          { field: 'state', label: 'Estado', from: 'draft', to: 'approved' },
          { field: 'on', label: 'En línea', from: null, to: true },
        ],
        message: 'Revisa el margen.',
        fiscalResponsibility: 'fiscal' as never,
      }),
      nothing,
      writing,
    );
    expect(text).toBe(
      'Café 500 g\n• Precio: 12.000 → 13.500\n• Estado: borrador → aprobado\n• En línea: sí\nRevisa el margen.\n' +
        'Es un cambio fiscal o contable: quien lo aprueba responde por él.',
    );
  });

  it('si algún dato no se puede mostrar, no hay resumen', () => {
    const hidden = preview({ changes: [{ field: 'x', label: 'Datos', from: null, to: { a: 1 } }] });
    expect(describeChange(hidden, nothing, writing)).toBeNull();
  });
});

describe('lo que se ejecuta y la herramienta no dice (S21)', () => {
  const named = (name: string) => ({ findMany: async ({ where }: any) => where.id.in.map((id: number) => ({ id, name })) });
  const db = {
    products: named('Café'),
    product_variants: named('Talla M'),
    brands: named('Marca'),
    categories: named('Bebidas'),
    inventory_locations: named('Bodega'),
    shipping_methods: named('Moto'),
    orders: {
      findFirst: async () => ({
        order_number: 'ORD-9',
        grand_total: '100000',
        total_paid: '0',
        payments: [{ id: 1, state: 'succeeded', amount: '30000', withheld_amount: null, gateway_response: null }],
        refunds: [],
        order_items: [{ id: 4, product_name: 'Café' }],
      }),
    },
    accounts_receivable: { findMany: async () => [] },
    accounts_payable: {
      findFirst: async ({ where }: any) => ({
        organization_id: 1,
        supplier_id: 7,
        source_type: where.id === 1 ? 'purchase_order' : 'expense',
        source_id: 100,
      }),
    },
    quotations: { findFirst: async () => ({ grand_total: '107100' }) },
    store_payment_methods: {
      findFirst: async ({ where }: any) =>
        where.id === 3
          ? { display_name: 'Contado', system_payment_method: { display_name: 'Efectivo', type: 'cash' } }
          : null,
    },
    purchase_orders: {
      findFirst: async () => ({
        id: 1,
        organization_id: 1,
        supplier_id: 7,
        total_amount: '5000000',
        purchase_order_items: [
          { id: 7, quantity_ordered: 100, products: { name: 'Café', base_price: '9000' }, product_variants: null },
        ],
      }),
    },
  } as unknown as DetailReader;
  // Como el servicio de órdenes: 19 % a lo del catálogo y nada a lo demás. La cuenta real se prueba en Postgres.
  const orders: OrderQuoter = {
    quoteLines: async (items, order_id) => {
      const quoted = items.map(({ product_id, total_price }) => {
        const tax = product_id === null ? 0 : total_price * 0.19;
        return { total: total_price + tax, tax, price_unit_quantity: product_id === 5 ? 1000 : 1 };
      });
      const shipping = order_id ? 8000 : 0;
      return { lines: quoted, shipping, total: quoted.reduce((sum, { total }) => sum + total, shipping) };
    },
  };
  const withholding: WithholdingQuoter = { previewOnPayment: async () => 25_000 };
  const lines = async (action: string, args: Record<string, unknown>, shown = preview()) =>
    (await changeDetails(action, args, shown, db, pesos, orders, withholding))?.lines ?? null;

  // Los que llevan texto propio se prueban uno por uno más abajo.
  const simple = Object.entries(SHOWN_ARGS).flatMap(([action, rules]) =>
    Object.entries(rules)
      .filter((entry): entry is [string, Exclude<ArgRule, string>] => typeof entry[1] !== 'string' && !entry[0].includes('.'))
      .map(([path, rule]) => ({ action, path, rule })),
  );
  it.each(simple)('$action muestra «$path» aunque la herramienta lo calle', async ({ action, path, rule }) => {
    const [value, expected] =
      rule.as === 'money'
        ? [87654, '$87.654']
        : rule.as === 'percent'
          ? [37, '37 %']
          : rule.as === 'masked'
            ? ['3001234567', 'termina en 4567']
            : rule.as === 'text'
              ? ['valor-visible', 'valor-visible']
              : [[1], await db[rule.as].findMany({ where: { id: { in: [1] } } } as never).then(([row]: any) => row.name)];
    // Lo mínimo para el detalle propio de esa herramienta.
    const base = { order_id: 1, purchase_order_id: 1, promotion_id: 1, quotation_id: 1, payable_id: 1, amount: 1, store_payment_method_id: 3, mode: 'x' };
    const known = Object.fromEntries(Object.entries(base).filter(([key]) => key in SHOWN_ARGS[action] && key !== path));
    expect((await lines(action, { ...known, [path]: value }))?.join('\n')).toContain(`${rule.label}: ${expected}`);
  });

  it('la plata que solo confiamos al resumen de la herramienta es esta y ninguna más', () => {
    const trusted = Object.entries(SHOWN_ARGS).flatMap(([action, rules]) =>
      Object.entries(rules)
        .filter(([path, rule]) => rule === TOLD && /price|cost|amount|value|total|rate|margin|method|percent/.test(path))
        .map(([path]) => `${action}.${path}`),
    );
    expect(trusted).toEqual([
      'set_prices.items[].new_price',
      'set_prices.percent_change',
      'set_prices.amount_change',
      'create_purchase_orders.items[].unit_price',
      'create_purchase_orders.items[].tax_rate',
      'create_purchase_orders.tax_rate',
    ]);
  });

  it('las listas que solo confiamos al resumen de la herramienta, porque nombra cada elemento, son estas', () => {
    const trusted = Object.entries(SHOWN_ARGS).flatMap(([action, rules]) =>
      Object.entries(rules)
        .filter(([path, rule]) => rule === TOLD && /_ids$/.test(path))
        .map(([path]) => `${action}.${path}`),
    );
    expect(trusted).toEqual([
      'create_promotion.product_ids',
      'create_promotion.category_ids',
      'approve_stock_adjustment.adjustment_ids',
      // Cada serial sale con su número en la fila de su producto.
      'resolve_return.items[].returned_serial_ids',
      'resolve_return.items[].replacement_serial_ids',
      'resolve_return.replacement_serial_ids',
    ]);
  });

  describe('marca y categoría: se ve cada producto pedido, no solo cuántos', () => {
    const catalog = [
      { id: 1, name: 'Colombiana 1,5 L', brands: { name: 'Coca-Cola' } },
      { id: 2, name: 'Manzana 400 ml', brands: null },
    ];
    const store = {
      products: { findMany: async ({ where }: any) => catalog.filter(({ id }) => where.id.in.includes(id)) },
    } as unknown as DetailReader;
    const told = async (action: string, product_ids: number[]) =>
      (await changeDetails(action, { mode: 'add', product_ids }, preview(), store, pesos, orders, withholding))?.lines ?? null;

    it('categoría', async () => {
      expect(await told('assign_products_to_category', [2, 1])).toEqual([
        'Producto: Manzana 400 ml',
        'Producto: Colombiana 1,5 L',
      ]);
    });

    it('marca, con la que pierde cada uno', async () => {
      expect(await told('assign_products_to_brand', [2, 1])).toEqual([
        'Producto: Manzana 400 ml, hoy sin marca',
        'Producto: Colombiana 1,5 L, hoy de la marca Coca-Cola',
      ]);
    });

    it.each(['assign_products_to_category', 'assign_products_to_brand'])(
      '%s: si falta uno, no se pide aprobar',
      async (action) => expect(await told(action, [1, 9])).toBeNull(),
    );
  });

  it('un dato que no conocemos impide pedir la aprobación', async () => {
    expect(await lines('create_expense', { amount: 1, tip: 5000 })).toBeNull();
    expect(await lines('create_order', { items: [{ product_name: 'x', quantity: 1, unit_price: 1, discount: 9 }] })).toBeNull();
    expect(await lines('otra_herramienta', {})).toBeNull();
    // Lo vacío y lo que Vendix firma no son datos por mostrar.
    expect(await lines('create_expense', { tip: null, notes: ' ', _approved_state: { a: 1 } })).toEqual([]);
  });

  it('abono: el medio, con su nombre', async () => {
    const shown = preview({ changes: [change('balance', 0, 50000), change('amount', 50000)] });
    expect(await lines('collect_receivable', { receivable_id: 1, amount: 50000, payment_method: 'cash' }, shown)).toEqual([
      'Medio de pago: efectivo',
    ]);
  });

  it('cobro: el nombre del medio y si es efectivo, no su número', async () => {
    const shown = preview({ changes: [change('metodo', 'Método #3 (direct)')] });
    const args = { order_id: 1, store_payment_method_id: 3, amount_received: 60000 };
    expect(await changeDetails('pay_order', args, shown, db, pesos, orders, withholding)).toEqual({
      hides: ['metodo'],
      lines: ['Medio de pago: Contado (efectivo), presencial', 'Efectivo recibido: $60.000'],
    });
    // Un medio que no es de la tienda no se aprueba.
    expect(await lines('pay_order', { ...args, store_payment_method_id: 8 }, shown)).toBeNull();
  });

  it('renglones: el valor y los impuestos que quedarán en la orden, con el nombre del catálogo', async () => {
    const shown = preview({ changes: [change('items', '2× Otro', '2× Café')] });
    const items = [
      { product_id: 1, product_variant_id: 2, product_name: 'Otro', quantity: 2, unit_price: 5000, tax_rate: 0.19 },
      { product_name: 'Empaque', quantity: 1, unit_price: 500, tax_rate: 0, notes: 'de regalo' },
    ];
    expect(await lines('manage_order_items', { order_id: 1, items }, shown)).toEqual([
      'Hoy tiene: 2× Café',
      'Total de la orden ORD-9: $100.000',
      'Ya pagado: $30.000',
      'Queda así:',
      '2 × Café (Talla M) a $5.000: $11.900, con $1.900 de impuestos',
      '1 × Empaque (sin producto del catálogo) a $500: $500, sin impuestos · de regalo',
      'Total nuevo: $20.400, con $8.000 de envío',
    ]);
    const cable = [{ product_id: 5, product_name: 'x', quantity: 2000, unit_price: 5000, total_price: 10000 }];
    expect(await lines('create_order', { items: cable })).toEqual([
      'Cliente: mostrador, sin cliente',
      '2.000 × Café a $5.000 por cada 1.000: $11.900, con $1.900 de impuestos',
      'Total de la orden: $11.900',
    ]);
  });

  const orderIs = (order: object, shown = preview()) => (action: string, args: object) =>
    changeDetails(
      action,
      { order_id: 1, ...args },
      shown,
      { ...db, orders: { findFirst: async () => ({ order_number: 'ORD-9', grand_total: '100000', payments: [], refunds: [], order_items: [], ...order }) } } as never,
      pesos,
      orders,
      withholding,
    );

  it.each([
    ['descuento', { discount_amount: '10000' }],
    ['descuento', { order_items: [{ discount_amount: '10000' }] }],
    ['propina', { tip_amount: '5000' }],
    ['productos por peso', { order_items: [{ weight: '2.500' }] }],
    ['productos con tarifa', { order_items: [{ applied_price_tier_id: 3 }] }],
    // Le borraron la tarifa: el renglón todavía es por caja.
    ['productos con tarifa', { order_items: [{ applied_price_tier_id: null, applied_price_tier_name_snapshot: 'Caja' }] }],
  ])('una orden con %s no cambia sus renglones por aquí: %j', async (what, order) => {
    const items = [{ product_id: 1, product_name: 'Gaseosa', quantity: 1, unit_price: 5000 }];
    await expect(orderIs(order)('manage_order_items', { items })).rejects.toThrow(`Esa orden tiene ${what}`);
    // Con esos mismos datos en cero, sí.
    const plain = { discount_amount: '0', tip_amount: null, order_items: [{ discount_amount: '0', weight: null }] };
    expect((await orderIs(plain)('manage_order_items', { items }))?.lines).toContain('Total nuevo: $13.950, con $8.000 de envío');
  });

  describe('despachar no mueve el total ni promete un envío que no se aplica', () => {
    const wanted = { shipping_method_id: 2 };
    it.each<[string, object, object]>([
      ['una tarifa en una orden sin cobrar', {}, { ...wanted, shipping_rate_id: 5 }],
      ['un método que borra el envío ya sumado', { shipping_cost: '8000' }, wanted],
      ['otro cobro fallido no cuenta', { payments: [{ state: 'failed' }] }, { ...wanted, shipping_rate_id: 5 }],
    ])('%s', async (_case, order, args) => {
      await expect(orderIs(order)('ship_order', args)).rejects.toThrow('cambiaría el total de la orden');
    });
    it.each<[string, object, object]>([
      ['cambiar el método que ya tiene', { shipping_method_id: 1 }, wanted],
      ['una tarifa sin su método', {}, { shipping_rate_id: 5 }],
    ])('%s', async (_case, order, args) => {
      await expect(orderIs(order)('ship_order', args)).rejects.toThrow('no se puede cambiar el envío');
    });
    it('sin costo de envío, o ya cobrada, sí', async () => {
      expect((await orderIs({})('ship_order', wanted))?.lines).toEqual(['Método de envío: Moto']);
      const charged = { shipping_cost: '8000', payments: [{ state: 'succeeded' }] };
      expect((await orderIs(charged)('ship_order', wanted))?.lines).toEqual(['Método de envío: Moto']);
      expect((await orderIs({ shipping_cost: '8000' })('ship_order', {}))?.lines).toEqual([]);
    });
  });

  it('pagar a un proveedor dice la retención y cuánto sale de verdad', async () => {
    const shown = preview({ changes: [change('amount', 1_000_000), change('balance', 0, 1_000_000)] });
    const note = 'Retención: $25.000. Sale de caja o banco: $975.000';
    expect(await lines('pay_payable', { payable_id: 1, amount: 1_000_000 }, shown)).toEqual([note]);
    expect(await lines('record_po_payment', { purchase_order_id: 1, amount: 1_000_000 }, shown)).toContain(note);
    // Una cuenta que no viene de una compra no la tiene; y pedir una aprobación todavía no paga.
    expect(await lines('pay_payable', { payable_id: 2, amount: 1_000_000 }, shown)).toEqual([]);
    expect((await lines('record_po_payment', { purchase_order_id: 1, amount: 1_000_000 }))?.join()).not.toContain('Retención');
  });

  it('un renglón sin producto y con impuesto no se aprueba: la orden quedaría sin él', async () => {
    const items = [{ product_name: 'Instalación', quantity: 1, unit_price: 100000, tax_rate: 0.19 }];
    for (const [action, args] of [['create_order', { items }], ['manage_order_items', { order_id: 1, items }]] as const) {
      await expect(lines(action, args)).rejects.toThrow('«Instalación» no es un producto del catálogo');
    }
  });

  it('códigos de barras y seriales se muestran enteros; un celular no', () => {
    const code = describeChange(
      preview({ changes: [{ field: 'barcode', label: 'Código de barras', from: '7701234567890', to: '7709876543210' }] }),
      nothing,
      writing,
    )!;
    const serials = `• Seriales de Nevera: ${Array.from({ length: 12 }, (_, i) => `35123456789${i}012`).join(', ')}`;
    for (const body of [code, serials]) expect(isHidden(safeReply(body))).toBe(false);
    for (const body of ['Código 7701234567890, 3001234567', 'Llama → 3001234567', '• Nota: 3001234567, 3017654321']) {
      expect(isHidden(safeReply(body))).toBe(true);
    }
  });

  it('aprobar y recibir no deja palabras en inglés', () => {
    const shown = preview({ changes: [change('status', 'approved → recepción', 'draft')] });
    expect(describeChange(shown, nothing, writing)).toContain('borrador → aprobado → recepción');
  });

  it('cancelar: lo pagado sale de los pagos y reemplaza el aviso de la herramienta', async () => {
    const shown = preview({ target: 'Cancelar orden ORD-9', message: 'La orden ya tiene 10 pagados.' });
    const details = await changeDetails('cancel_order', { order_id: 1 }, shown, db, pesos, orders, withholding);
    expect(describeChange(shown, details!, writing)).toBe(
      'Cancelar orden ORD-9\n• Total de la orden ORD-9: $100.000\n• Ya pagado: $30.000\n• Al cancelar se devuelve lo pagado',
    );
  });

  it('recepción: precio de venta nuevo, margen y factura del proveedor', async () => {
    const args = {
      purchase_order_id: 1,
      action: 'receive',
      items: [{ id: 7, quantity_received: 1, new_base_price: 12000, new_profit_margin: 30 }],
      supplier_invoice_number: '900123456',
      supplier_invoice_date: '2026-12-20',
    };
    const receiving = preview({ changes: [change('reception', 'Café: 1u')] });
    const told = await lines('approve_receive_purchase_order', args, receiving);
    expect(told).toEqual([
      'Total de la orden: $5.000.000',
      '⚠ Precio de venta de Café: $9.000 → $12.000',
      '⚠ Margen de Café: 30 %',
      'Factura del proveedor: 900123456',
      'Fecha de la factura: 2026-12-20',
    ]);
    // El número de la factura no se confunde con un dato personal.
    expect(isHidden(safeReply(told!.join('\n')))).toBe(false);
  });

  it('devolución: qué pasa con la mercancía', async () => {
    const items = [{ order_item_id: 4, quantity: 1, inventory_action: 'write_off', location_id: 2 }];
    expect(await lines('refund_order', { order_id: 1, items })).toEqual(['1 × Café: se da de baja, en Bodega']);
  });

  it('una devolución de $10.000.000 o más se muestra con su formato y no se rechaza', () => {
    const body = describeChange(
      preview({
        target: 'Reembolsar 12000000 de la orden ORD-9 de Ana vía cash',
        changes: [
          change('cobertura', 'techo 12000000, ya reembolsado 0'),
          change('renglones', '1× Nevera (12000000) + 1× Cable (500)'),
        ],
      }),
      nothing,
      writing,
    )!;
    expect(body).toBe(
      'Reembolsar $12.000.000 de la orden ORD-9 de Ana vía efectivo\n' +
        '• cobertura: techo $12.000.000, ya reembolsado 0\n• renglones: 1× Nevera ($12.000.000) + 1× Cable ($500)',
    );
    expect(isHidden(safeReply(body))).toBe(false);
  });

  it('un celular escrito en un nombre sigue oculto', () => {
    const body = describeChange(preview({ target: 'Abonar $50000 a Juan 3001234567' }), nothing, writing)!;
    expect(isHidden(safeReply(body))).toBe(true);
  });

  it('recorta correos, celulares e identificaciones', () => {
    expect(mask('900.123.456-7')).toBe('termina en 4567');
    expect(mask('a@b.co')).toBe('a…@b.co');
    expect(SHOWN_ARGS.create_order.customer_id).toBe(DETAIL);
  });
});

describe('el medio de pago de un abono', () => {
  const method = (payment_method?: string, action = 'collect_receivable') =>
    withKnownMethod(action, { amount: 1, payment_method })?.payment_method ?? null;

  it('queda con el nombre que entra a la caja', () => {
    for (const said of ['efectivo', 'Efectivo ', 'en efectivo', 'cash', 'de contado']) expect(method(said)).toBe('cash');
    expect(method('Transferencia bancaria')).toBe('bank_transfer');
    expect(method('cheque', 'pay_payable')).toBe('check');
    expect(method('efectivo', 'record_po_payment')).toBe('cash');
    for (const said of ['Nequi', 'tarjeta débito', 'Banco Caja Social', 'QR de Bancolombia']) expect(method(said)).toBe(said);
  });

  it('en Cartera, lo que no es efectivo ni cheque va como transferencia', () => {
    const screen = (payment_method: string) => withScreenMethod({ payment_method }).payment_method;
    for (const said of ['cash', 'bank_transfer', 'check']) expect(screen(said)).toBe(said);
    for (const said of ['Nequi', 'tarjeta débito', 'QR de Bancolombia']) expect(screen(said)).toBe('bank_transfer');
    expect(screen('Cheque de Davivienda')).toBe('check');
  });

  it('si falta, no se reconoce o puede ser efectivo, hay que preguntarlo', () => {
    for (const said of [undefined, '', ' ', 'efectivo y Nequi', 'caja', 'plata', 'de la caja', 'plata por Nequi', 'como siempre']) expect(method(said)).toBeNull();
  });

  it('no toca otros cambios', () => {
    const args = { amount: 1 };
    expect(withKnownMethod('create_expense', args)).toBe(args);
  });
});

it('reconoce cuándo un texto es solo un valor', () => {
  for (const said of ['150.000', '$ 150.000 pesos', '99,5']) expect(looksLikeAmount(said)).toBe(true);
  for (const said of ['', '$', 'sí', 'vendí 150.000', '¿150.000 de qué?']) expect(looksLikeAmount(said)).toBe(false);
});

describe('el botón «Cancelar»', () => {
  const read = (message: object) =>
    parseWebhook(
      {
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: '333' },
                  messages: [{ id: 'wamid.1', from: '573000000001', ...message }],
                },
              },
            ],
          },
        ],
      },
      { phone_number_id: '333', waba_id: null, assistant: true },
    )[0];

  it('no es la palabra CANCELAR, que desconecta el celular', () => {
    expect(read({ interactive: { button_reply: { id: 'wa:discard:5', title: 'Cancelar' } } })).toMatchObject({
      intent: { kind: 'other' },
      input: { type: 'choice', id: 'wa:discard:5' },
    });
    expect(read({ text: { body: 'CANCELAR' } })).toMatchObject({ intent: { kind: 'cancel' } });
  });
});

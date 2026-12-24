import { BadRequestException } from '@nestjs/common';
import { RequestContextService } from '../../../common/context/request-context.service';
import { APPROVED_STATE_ARG } from '../interfaces/tool.interface';
import { createBulkPurchaseOrderTools } from './bulk-purchase-orders.tools';

/**
 * Como dueño de una tienda, quiero pedir a cada proveedor lo que está por
 * agotarse con una sola aprobación, y que nada quede pedido dos veces.
 */
describe('create_purchase_orders', () => {
  const ctx = { store_id: 1, organization_id: 1, user_id: 9 } as any;
  let context: any;
  let orders: any[];
  let service: any;
  let tool: any;

  const product = (id: number, over: Record<string, any> = {}) => ({
    id,
    name: `Producto ${id}`,
    sku: null,
    state: 'active',
    cost_price: 1000,
    purchase_uom: null,
    purchase_factor: 1,
    uom_block: null,
    product_variants: [],
    ...over,
  });
  const link = (product_id: number, supplier_id: number, over = {}) => ({
    product_id,
    supplier_id,
    cost_per_unit: null,
    min_order_qty: null,
    ...over,
  });
  const low = (product_id: number, available: number, needed: number) => ({
    product_id,
    product_variant_id: null,
    available,
    needed,
  });
  /** Última compra a ese proveedor; por defecto, sin impuesto y sin costo. */
  const bought = (product_id: number, supplier_id: number, over = {}) => ({
    product_id,
    supplier_id,
    product_variant_id: null,
    unit_price: null,
    taxes: [],
    ...over,
  });
  const iva19 = [{ tax_type: 'iva', calc_mode: 'percent', tax_rate: 19 }];
  const asRole = (permissions: string[]) =>
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ permissions } as any);

  beforeEach(() => {
    asRole(['store:inventory:stock_levels:read']);
    orders = [];
    context = {
      products: [product(1), product(2), product(3)],
      low_stock: [low(1, 0, 20), low(2, 3, 7), low(3, 5, 5)],
      locations: [
        { id: 5, name: 'Principal', is_default: true },
        { id: 6, name: 'Bodega 2', is_default: false },
      ],
      suppliers: [
        { id: 10, name: 'Aseo SAS', state: 'active' },
        { id: 11, name: 'Bebidas SAS', state: 'active' },
      ],
      supplier_links: [link(1, 10), link(2, 11), link(3, 10)],
      last_costs: [bought(1, 10), bought(2, 11), bought(3, 10)],
      on_order: [],
    };
    service = {
      loadBulkPurchaseContextForAgent: jest.fn(async () =>
        structuredClone(context),
      ),
      create: jest.fn(async (dto: any) => {
        const order = {
          id: 100 + orders.length,
          order_number: `PO-${100 + orders.length}`,
          status: 'draft',
          payment_status: 'unpaid',
          total_amount: dto.items.reduce(
            (sum: number, row: any) => sum + row.quantity * row.unit_price,
            0,
          ),
          supplier_id: dto.supplier_id,
          location_id: dto.location_id,
          purchase_order_items: dto.items.map((row: any) => ({
            ...row,
            quantity_ordered: row.quantity,
            unit_price_net: row.unit_price,
          })),
          dto,
        };
        orders.push(order);
        for (const row of dto.items) {
          context.on_order.push({
            purchase_order_id: order.id,
            order_number: order.order_number,
            product_id: row.product_id,
            product_variant_id: row.product_variant_id ?? null,
          });
        }
        return order;
      }),
      findOne: jest.fn(async (id: number) => orders.find((o) => o.id === id)),
      cancel: jest.fn(async (id: number) => {
        orders.find((o) => o.id === id).status = 'cancelled';
      }),
    };
    [tool] = createBulkPurchaseOrderTools({ purchaseOrdersService: service });
  });
  afterEach(() => jest.restoreAllMocks());

  async function propose(args: any) {
    const preview = await tool.preview(args, ctx);
    return {
      preview,
      signed: { ...args, [APPROVED_STATE_ARG]: preview.approvedState },
    };
  }
  const run = async (args: any) => JSON.parse(await tool.handler(args, ctx));

  it('arma un borrador por proveedor con lo que está por agotarse', async () => {
    const { preview, signed } = await propose({ from_low_stock: true });
    expect(preview.status).toBe('ok');
    expect(preview.changes.map((c: any) => c.label)).toEqual([
      'Orden para Aseo SAS',
      'Producto 1',
      'Producto 3',
      'Orden para Bebidas SAS',
      'Producto 2',
    ]);
    expect(preview.changes[1]).toMatchObject({
      from: 'Quedan 0',
      to: 'Pedir 20 × $1.000 = $20.000 (sin impuesto)',
    });
    expect(preview.message).toContain('Se reciben en Principal. Subtotal $32.000, impuestos $0, total $32.000.');

    const answer = await run(signed);
    expect(answer.purchase_order_ids).toEqual([100, 101]);
    expect(answer.summary).toContain('2 de 2 órdenes');
    expect(orders.map((o) => o.dto.supplier_id)).toEqual([10, 11]);
    expect(orders[0].dto).toMatchObject({
      location_id: 5,
      items: [
        { product_id: 1, quantity: 20, unit_price: 1000 },
        { product_id: 3, quantity: 5, unit_price: 1000 },
      ],
    });
    expect(answer.ordenes[0].quedo).toMatchObject({
      numero: 'PO-100',
      estado: 'draft',
    });
  });

  it('pide cajas, no unidades sueltas, y respeta el pedido mínimo', async () => {
    context.products[0] = product(1, {
      purchase_factor: 12,
      purchase_uom: { code: 'caja' },
    });
    context.supplier_links = [
      link(1, 10, { cost_per_unit: 500 }),
      link(2, 11, { min_order_qty: 24 }),
      link(3, 10),
    ];
    const { preview } = await propose({ from_low_stock: true });
    const to = Object.fromEntries(
      preview.changes.map((c: any) => [c.label, c.to]),
    );
    expect(to['Producto 1']).toContain('Pedir 2 caja × $6.000 = $12.000');
    expect(to['Producto 2']).toContain('Pedir 24 ×');
  });

  it('usa el último costo que cobró ese proveedor', async () => {
    context.last_costs = [
      bought(1, 11, { unit_price: 9 }),
      bought(1, 10, { unit_price: 1300 }),
      bought(1, 10, { unit_price: 900 }),
    ];
    const { preview } = await propose({
      items: [{ product_id: 1, quantity: 2 }],
    });
    expect(preview.changes[1].to).toContain('Pedir 2 × $1.300 = $2.600');
  });

  it('sin compra a ese proveedor usa el neto de otro, no el costo con IVA', async () => {
    context.products[0] = product(1, { cost_price: 1190 });
    context.last_costs = [bought(1, 11, { unit_price: 1000, taxes: iva19 })];
    const args = { items: [{ product_id: 1, quantity: 1, tax_rate: 19 }] };
    const { preview } = await propose(args);
    expect(preview.changes[1].to).toBe(
      'Pedir 1 × $1.000 = $1.000 + IVA 19 % = $1.190',
    );
    expect(preview.status).toBe('ok');

    // Sin ninguna compra solo queda el costo del inventario: se advierte.
    context.last_costs = [];
    const blind = await propose(args);
    expect(blind.preview.status).toBe('warning');
    expect(blind.preview.message).toContain(
      'Costo de referencia (1): Producto 1',
    );
    const told = await propose({ items: [{ ...args.items[0], unit_price: 1000 }] });
    expect(told.preview.status).toBe('ok');
  });

  it('si cambió la unidad de compra, avisa que el costo no cuadra', async () => {
    // Se compró por bulto a $200.000; hoy se compra por kilo y vale $4 el gramo.
    context.products[0] = product(1, {
      cost_price: 4,
      purchase_factor: 1000,
      purchase_uom: { code: 'kg' },
    });
    context.last_costs = [bought(1, 10, { unit_price: 200000 })];
    const { preview } = await propose({
      items: [{ product_id: 1, quantity: 10 }],
    });
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain(
      'Costo por confirmar (1): Producto 1 (última compra $200.000, inventario $4.000 por kg)',
    );
    // El costo que dice la persona no se discute.
    const told = await propose({
      items: [{ product_id: 1, quantity: 10, unit_price: 200000 }],
    });
    expect(told.preview.status).toBe('ok');
  });

  it.each([
    ['de otro proveedor', 11, 5000, 'warning'],
    ['mucho más bajo', 10, 400, 'warning'],
    ['una subida normal', 10, 1300, 'ok'],
    ['neto frente a un inventario con IVA', 10, 840, 'ok'],
  ])('costo de la última compra %s', async (_n, supplier, unit_price, status) => {
    context.last_costs = [bought(1, supplier, { unit_price, taxes: [] })];
    const { preview } = await propose({
      items: [{ product_id: 1, quantity: 1, tax_rate: 0 }],
    });
    expect(preview.status).toBe(status);
  });

  it('conserva los cuatro decimales del costo', async () => {
    context.products[0] = product(1, { cost_price: 4 });
    context.last_costs = [bought(1, 10, { unit_price: 4.1234 })];
    const { preview, signed } = await propose({
      items: [{ product_id: 1, quantity: 10000 }],
    });
    expect(preview.changes[1].to).toContain('× $4,1234 = $41.234');
    await run(signed);
    expect(orders[0].dto.items[0].unit_price).toBe(4.1234);
  });

  it('hereda el IVA de la última compra y muestra neto, impuesto y total', async () => {
    context.last_costs = [
      bought(1, 10, { unit_price: 1000, taxes: iva19 }),
      bought(2, 11),
      bought(3, 10, {
        unit_price: 1000,
        taxes: [
          { tax_type: 'ibua', calc_mode: 'fixed_per_unit', fixed_amount_per_unit: 50 },
          ...iva19,
        ],
      }),
    ];
    const { preview, signed } = await propose({ from_low_stock: true });
    expect(preview.status).toBe('ok');
    const to = Object.fromEntries(
      preview.changes.map((c: any) => [c.label, c.to]),
    );
    expect(to['Producto 1']).toBe(
      'Pedir 20 × $1.000 = $20.000 + IVA 19 % = $23.800',
    );
    expect(to['Producto 3']).toBe(
      'Pedir 5 × $1.000 = $5.000 + IBUA $50 por unidad + IVA 19 % = $6.200',
    );
    expect(to['Orden para Aseo SAS']).toBe(
      '2 productos, $25.000 + $5.000 de impuestos = $30.000',
    );
    expect(preview.message).toContain(
      'Subtotal $32.000, impuestos $5.000, total $37.000.',
    );

    // Se aplica el impuesto que se aprobó, aunque el histórico cambie.
    context.last_costs = [];
    const answer = await run(signed);
    expect(orders[0].dto.items[0]).toMatchObject({
      unit_price: 1000,
      prices_include_tax: false,
      taxes: iva19,
    });
    expect(orders[0].dto.items[1].taxes).toHaveLength(2);
    // Comprado sin impuesto: queda confirmado en cero.
    expect(orders[1].dto.items[0].tax_rate).toBe(0);
    expect(answer.sin_impuesto_confirmado).toBeUndefined();
  });

  it('sin compra anterior avisa cuáles van sin impuesto, en la tarjeta y al crear', async () => {
    context.last_costs = [bought(1, 10, { taxes: null }), bought(2, 11)];
    const { preview, signed } = await propose({ from_low_stock: true });
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain(
      'Sin impuesto confirmado (2): Producto 1, Producto 3',
    );
    const answer = await run(signed);
    expect(answer.sin_impuesto_confirmado).toBe('Producto 1, Producto 3');
    expect(answer.next_step).toContain('ANTES de aprobar');
    expect(orders[0].dto.items[0]).not.toHaveProperty('tax_rate');
  });

  it('el IVA que dice la persona manda; el general solo llena los vacíos', async () => {
    context.last_costs = [
      bought(1, 10, { taxes: iva19 }),
      bought(2, 11, { taxes: iva19 }),
    ];
    const { signed } = await propose({
      tax_rate: 5,
      items: [
        { product_id: 1, quantity: 1, tax_rate: 0 },
        { product_id: 2, quantity: 1 },
        { product_id: 3, quantity: 1 },
      ],
    });
    await run(signed);
    const [aseo, bebidas] = orders.map((o) => o.dto.items);
    expect(aseo[0]).toMatchObject({ product_id: 1, tax_rate: 0 });
    expect(aseo[1].taxes[0]).toMatchObject({ tax_type: 'iva', tax_rate: 5 });
    expect(bebidas[0].taxes).toEqual(iva19);

    const odd = await propose({ from_low_stock: true, tax_rate: 0.19 });
    expect(odd.preview.message).toContain('19 es 19 %');
  });

  it('si el número de la orden ya existe, la crea con otro', async () => {
    const { signed } = await propose({ from_low_stock: true });
    service.create.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: {
          driverAdapterError: {
            cause: { constraint: { fields: ['organization_id', 'order_number'] } },
          },
        },
      }),
    );
    expect((await run(signed)).summary).toContain('2 de 2');
    expect(service.create).toHaveBeenCalledTimes(3);
  });

  it('miles sin proveedor caben en un mensaje corto con el total', async () => {
    const ids = Array.from({ length: 3000 }, (_, i) => i + 1);
    context.products = ids.map((id) => product(id));
    context.low_stock = ids.map((id) => low(id, 0, 1));
    context.supplier_links = [link(1, 10)];
    const { preview, signed } = await propose({ from_low_stock: true });
    expect(preview.message).toContain('No se incluyen (2999)');
    expect(preview.message).toContain('y 2979 más: no tiene proveedor');
    expect(preview.message.length).toBeLessThan(2000);
    expect((await run(signed)).summary).toContain('2999 se apartaron');
  });

  it('aparta lo que no se puede pedir y deja aprobar el resto', async () => {
    context.products = [
      product(1),
      product(2, { name: 'Sin proveedor' }),
      product(3, { name: 'Sin costo', cost_price: null }),
      product(4, { name: 'Carne', uom_block: 'missing_purchase_uom' }),
      product(5, {
        name: 'Camisa',
        product_variants: [{ id: 51, name: 'M', cost_price: 10 }],
      }),
      product(6, { name: 'Viejo', state: 'archived' }),
    ];
    context.supplier_links = [link(1, 10), link(3, 10), link(4, 10), link(5, 10)];
    const { preview, signed } = await propose({
      items: [1, 2, 3, 4, 5, 6, 77].map((product_id) => ({
        product_id,
        quantity: 1,
      })),
    });
    expect(preview.changes).toHaveLength(2);
    for (const text of [
      'No se incluyen (6)',
      'Sin proveedor: no tiene proveedor',
      'Sin costo: no tiene costo registrado',
      'Carne: no tiene bien configurada su unidad de compra',
      'Camisa: falta decir cuál variante (M, id 51)',
      'Viejo: está archivado',
      'Producto 77: no se encontró en esta tienda',
    ]) {
      expect(preview.message).toContain(text);
    }
    expect((await run(signed)).apartados).toContain('Sin proveedor');
  });

  it('no sugiere lo que ya viene en camino; si lo dictan, avisa', async () => {
    context.on_order = [
      {
        purchase_order_id: 7,
        order_number: 'PO-7',
        product_id: 1,
        product_variant_id: null,
      },
    ];
    const suggested = await propose({ from_low_stock: true });
    expect(suggested.preview.message).toContain('Producto 1: ya viene en PO-7');

    const dictated = await propose({ items: [{ product_id: 1, quantity: 4 }] });
    expect(dictated.preview.message).toContain('Producto 1 (PO-7)');
    expect((await run(dictated.signed)).purchase_order_ids).toHaveLength(1);
  });

  it('repetir la misma aprobación no pide dos veces', async () => {
    const { signed } = await propose({ from_low_stock: true });
    await run(signed);
    const again = await run(signed);
    expect(again.error).toContain('ya viene en PO-100');
    expect(orders).toHaveLength(2);
  });

  it('aplica las cantidades aprobadas aunque el stock cambie después', async () => {
    const { signed } = await propose({ from_low_stock: true });
    context.low_stock = [low(1, 0, 999)];
    await run(signed);
    expect(orders[0].dto.items[0].quantity).toBe(20);
    expect(orders).toHaveLength(2);
  });

  it.each([
    ['de unidad', { purchase_uom: { code: 'bulto' }, purchase_factor: 25000 }],
    ['cuánto trae la misma unidad', { purchase_uom: { code: 'kg' }, purchase_factor: 500 }],
    ['a comprarse sin unidad', { purchase_uom: null, purchase_factor: 1 }],
  ])('si el producto cambió %s tras la tarjeta, se aparta y no se pide', async (_n, change) => {
    const kilo = { purchase_uom: { code: 'kg' }, purchase_factor: 1000 };
    context.products[0] = product(1, { ...kilo, cost_price: 4 });
    const { preview, signed } = await propose({
      items: [
        { product_id: 1, quantity: 5, unit_price: 4000 },
        { product_id: 3, quantity: 2 },
      ],
    });
    expect(preview.changes[1].to).toContain('Pedir 5 kg × $4.000');
    Object.assign(context.products[0], change);
    const answer = await run(signed);
    expect(orders).toHaveLength(1);
    expect(orders[0].dto.items.map((row: any) => row.product_id)).toEqual([3]);
    expect(answer.apartados).toContain('Producto 1: cambió su unidad de compra');
  });

  it('una tarjeta firmada antes de este cambio, sin la unidad, sigue sirviendo', async () => {
    const { signed } = await propose({ items: [{ product_id: 1, quantity: 5 }] });
    const state = signed[APPROVED_STATE_ARG];
    state.lines = state.lines.map((row: any[]) => row.slice(0, 6));
    expect((await run(signed)).purchase_order_ids).toEqual([100]);
  });

  it('un rechazo se cuenta como «no se creó»', async () => {
    const { signed } = await propose({ from_low_stock: true });
    const save = service.create.getMockImplementation();
    service.create.mockImplementation(async (dto: any) => {
      if (dto.supplier_id === 10) throw new BadRequestException('Bodega cerrada');
      return save(dto);
    });
    const answer = await run(signed);
    expect(answer.fallaron).toMatch(/^Orden para Aseo SAS: .*Bodega cerrada$/);
    expect(answer.summary).toContain('1 no se crearon');
    expect(answer.sin_confirmar).toBeUndefined();
  });

  it('si se cayó después de guardar, la encuentra al releer y no la da por perdida', async () => {
    const { signed } = await propose({ from_low_stock: true });
    const save = service.create.getMockImplementation();
    service.create.mockImplementation(async (dto: any) => {
      const order = await save(dto);
      if (dto.supplier_id === 10) throw new Error('connection lost');
      return order;
    });
    const answer = await run(signed);
    expect(answer.purchase_order_ids.sort()).toEqual([100, 101]);
    expect(answer.summary).toContain('2 de 2');
    expect(answer.sin_confirmar).toBeUndefined();
  });

  it('no toma por propia la orden que otra persona hizo al tiempo', async () => {
    const { signed } = await propose({ from_low_stock: true });
    const save = service.create.getMockImplementation();
    service.create.mockImplementation(async (dto: any) => {
      if (dto.supplier_id !== 10) return save(dto);
      await save({
        ...dto,
        items: dto.items.map((row: any) => ({ ...row, quantity: 1 })),
      });
      throw new Error('connection lost');
    });
    const answer = await run(signed);
    expect(answer.purchase_order_ids).toEqual([101]);
    expect(answer.sin_confirmar).toContain('Orden para Aseo SAS');
  });

  it('si un proveedor falla, las demás órdenes quedan', async () => {
    const { signed } = await propose({ from_low_stock: true });
    const save = service.create.getMockImplementation();
    service.create.mockImplementation(async (dto: any) => {
      if (dto.supplier_id === 10) throw new Error('sin conexión');
      return save(dto);
    });
    const answer = await run(signed);
    expect(answer.summary).toContain('1 de 2');
    // Una caída no es un rechazo: no se afirma que no se creó ni se pide repetir.
    expect(answer.fallaron).toBeUndefined();
    expect(answer.sin_confirmar).toBe('Orden para Aseo SAS: sin conexión');
    expect(answer.summary).not.toContain('no se crearon');
    expect(answer.next_step).toContain('list_purchase_orders');
  });

  it('deshacer cancela solo las que siguen en borrador', async () => {
    const { signed } = await propose({ from_low_stock: true });
    const snapshot = await tool.compensate.capture(signed, ctx);
    const handlerOutput = await tool.handler(signed, ctx);
    orders[1].status = 'approved';
    const undo = () =>
      tool.compensate.undo({ args: signed, snapshot, handlerOutput, context: ctx });
    expect(await undo()).toContain('1 orden cancelada. Siguen igual: PO-101');
    expect(service.cancel).toHaveBeenCalledTimes(1);
    await expect(undo()).rejects.toThrow();
  });

  it.each([
    ['agregó un producto', (o: any) => o.purchase_order_items.push({ product_id: 9 })],
    ['cambió una cantidad', (o: any) => (o.purchase_order_items[0].quantity_ordered = 99)],
    ['escribió una nota', (o: any) => (o.notes = 'Llamar antes')],
  ])('deshacer conserva el borrador si alguien %s', async (_name, edit) => {
    const { signed } = await propose({ from_low_stock: true });
    const handlerOutput = await tool.handler(signed, ctx);
    edit(orders[0]);
    const said = await tool.compensate.undo({
      args: signed,
      snapshot: {},
      handlerOutput,
      context: ctx,
    });
    expect(said).toBe(
      '1 orden cancelada. Siguen igual: PO-100 (la editaron después).',
    );
    expect(orders.map((o) => o.status)).toEqual(['draft', 'cancelled']);
  });

  it('si no se pudo releer la orden al crearla, deshacer no la cancela a ciegas', async () => {
    const { signed } = await propose({ from_low_stock: true });
    service.findOne.mockRejectedValueOnce(new Error('sin conexión'));
    const handlerOutput = await tool.handler(signed, ctx);
    const said = await tool.compensate.undo({
      args: signed,
      snapshot: {},
      handlerOutput,
      context: ctx,
    });
    expect(said).toContain('PO-100 (no pude comprobar si la editaron)');
  });

  it('pregunta la bodega cuando no hay una principal', async () => {
    context.locations[0].is_default = false;
    const { preview } = await propose({ from_low_stock: true });
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('Principal (id 5); Bodega 2 (id 6)');
    const other = await propose({ from_low_stock: true, location_id: 99 });
    expect(other.preview.message).toContain('La bodega 99 no existe');
  });

  it('caben 100 por aprobación y dice cuántos quedan', async () => {
    const ids = Array.from({ length: 103 }, (_, i) => i + 1);
    context.products = ids.map((id) => product(id));
    context.low_stock = ids.map((id) => low(id, 0, 1));
    context.supplier_links = ids.map((id) => link(id, 10));
    const { preview } = await propose({ from_low_stock: true });
    expect(preview.changes).toHaveLength(101);
    expect(preview.message).toContain('Quedan 3 por agotarse');
    const list = await propose({
      items: ids.map((product_id) => ({ product_id, quantity: 1 })),
    });
    expect(list.preview.message).toContain('llegaron 103');
  });

  it('sin permiso para ver existencias no las revela', async () => {
    asRole([]);
    const { preview } = await propose({ from_low_stock: true });
    expect(preview.message).toContain('no permite ver las existencias');
    expect(service.loadBulkPurchaseContextForAgent).not.toHaveBeenCalled();
  });

  it('filtra por proveedor y rechaza el de otra tienda', async () => {
    const { preview } = await propose({ from_low_stock: true, supplier_id: 11 });
    expect(preview.changes.map((c: any) => c.label)).toEqual([
      'Orden para Bebidas SAS',
      'Producto 2',
    ]);
    const alien = await propose({ from_low_stock: true, supplier_id: 55 });
    expect(alien.preview.message).toContain('El proveedor 55 no existe');
  });
});

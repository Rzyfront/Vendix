import { createInventoryTools } from './inventory.tools';
import { createInventoryTransferTools } from './inventory-transfers.tools';
import { createProductionTools } from './menus.tools';
import { createOrdersTools } from './orders.tools';
import { createPurchasingTools } from './purchasing.tools';
import { createReturnTools } from './returns.tools';
import { createVariantTools } from './variants.tools';

/**
 * Como persona dueña de una tienda, quiero que Vex me diga si lo que compro,
 * traslado o consulto maneja inventario antes de aprobar, y que una compra o un
 * traslado que falle no me deje un producto agotado.
 */
const ctx = { store_id: 7, organization_id: 3, user_id: 11, roles: [] } as any;
const state = (over: object = {}) => ({
  product_id: 9,
  product_variant_id: null,
  name: 'Café 500g',
  manages_inventory: false,
  can_enable: true,
  reason: null,
  ...over,
});
const control = (...states: any[]) => ({
  loadStockControlForAgent: jest.fn(async () => states),
  enableInventoryControl: jest.fn(async () => true),
});
const pick = (tools: any[], name: string) => tools.find((t) => t.name === name);

describe('approve_receive_purchase_order', () => {
  const order = {
    id: 501,
    order_number: 'OC-1',
    status: 'approved',
    purchase_order_items: [
      {
        id: 1,
        product_id: 9,
        products: { name: 'Café 500g' },
        quantity_ordered: 5,
      },
      { id: 2, product_id: 10, products: { name: 'Té' }, quantity_ordered: 5 },
    ],
  };
  const setup = (adjustmentsService: any) => {
    const purchaseOrdersService = {
      findOne: jest.fn(async () => order),
      receive: jest.fn(async () => ({ ...order, status: 'received' })),
    };
    const tools = createPurchasingTools({
      purchaseOrdersService,
      suppliersService: {},
      adjustmentsService,
    } as any);
    return {
      purchaseOrdersService,
      tool: pick(tools, 'approve_receive_purchase_order'),
    };
  };
  const args = {
    purchase_order_id: 501,
    action: 'receive',
    items: [{ id: 1, quantity_received: 5 }],
  };

  it('avisa antes de recibir, dice cómo lograr que cuente y nunca enciende', async () => {
    const service = control(state());
    const { tool, purchaseOrdersService } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('NO cambian: Café 500g');
    expect(preview.message).toContain('adjust_stock');
    expect(preview.message).toContain('sin contar lo que llega');
    expect(service.loadStockControlForAgent).toHaveBeenCalledWith([
      { product_id: 9, product_variant_id: null },
    ]);

    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(purchaseOrdersService.receive).toHaveBeenCalledTimes(1);
    expect(answer.manages_inventory).toBe(false);
    expect(answer.resumen).toContain('NO cambian');
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
  });

  it('una recepción que falla deja el producto como estaba', async () => {
    const service = control(state());
    const { tool, purchaseOrdersService } = setup(service);
    purchaseOrdersService.receive.mockRejectedValueOnce(new Error('se cayó'));
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(answer.error).toContain('se cayó');
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
  });

  it.each([
    ['de una vez', [{ id: 1, quantity_received: 6 }]],
    [
      'sumando la línea repetida',
      [
        { id: 1, quantity_received: 3 },
        { id: 1, quantity_received: 3 },
      ],
    ],
  ])('no propone recibir más de lo pendiente %s', async (_name, items) => {
    const { tool } = setup(control(state({ manages_inventory: true })));
    const preview = await tool.preview({ ...args, items }, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('De Café 500g solo quedan 5');
    expect((await tool.preview(args, ctx)).status).toBe('warning');
  });
});

describe('create_stock_transfer', () => {
  const setup = (adjustmentsService: any) => {
    const transfersService = {
      getLocationStock: jest.fn(async () => ({
        rows: [
          {
            product_id: 9,
            product_variant_id: null,
            name: 'Café 500g',
            stock_at_origin: { quantity_available: 40 },
            stock_at_destination: { quantity_available: 0 },
          },
        ],
      })),
      createAndComplete: jest.fn(async () => ({ id: 1 })),
    };
    const tools = createInventoryTransferTools({
      locationsService: { findAll: jest.fn(async () => ({ data: [] })) },
      transfersService,
      adjustmentsService,
    } as any);
    return { transfersService, tool: pick(tools, 'create_stock_transfer') };
  };
  const args = {
    mode: 'quick',
    from_location_id: 4,
    to_location_id: 9,
    items: [{ product_id: 9, quantity: 2 }],
  };

  it('con el control apagado no mueve ni enciende: manda a cargar la cantidad real', async () => {
    const service = control(state());
    const { tool, transfersService } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('adjust_stock');
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(answer.next_step).toContain('adjust_stock');
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
    expect(transfersService.createAndComplete).not.toHaveBeenCalled();
  });

  it('si no puede manejar inventario no propone ni mueve nada', async () => {
    const service = control(
      state({ can_enable: false, reason: 'es un combo' }),
    );
    const { tool, transfersService } = setup(service);
    expect((await tool.preview(args, ctx)).status).toBe('error');
    expect(JSON.parse(await tool.handler(args, ctx)).error).toContain(
      'es un combo',
    );
    expect(transfersService.createAndComplete).not.toHaveBeenCalled();
  });
});

describe('manage_stock_transfers · create', () => {
  it('con el control apagado no crea ni enciende', async () => {
    const service = control(state());
    const transfersService = { create: jest.fn(async () => ({ id: 1 })) };
    const tool = pick(
      createInventoryTools({
        locationsService: { findAll: jest.fn(async () => ({ data: [] })) },
        transfersService,
        adjustmentsService: service,
      } as any),
      'manage_stock_transfers',
    );
    const args = {
      action: 'create',
      from_location_id: 4,
      to_location_id: 9,
      items: [{ product_id: 9, quantity: 2 }],
    };
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('adjust_stock');
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(answer.next_step).toContain('adjust_stock');
    expect(transfersService.create).not.toHaveBeenCalled();
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
  });
});

describe('variantes con existencias', () => {
  const setup = (product: object) => {
    const productsService = {
      findProductVariantWriteContextForAgent: jest.fn(async () => ({
        product: {
          id: 1,
          name: 'Camiseta',
          sku: null,
          state: 'active',
          product_type: 'physical',
          track_inventory: false,
          ...product,
        },
        variants: [],
        baseHasActiveReservations: false,
        recipeComponentCount: 0,
      })),
      createVariant: jest.fn(async () => ({ id: 2 })),
    };
    return {
      productsService,
      tool: pick(
        createVariantTools({ productsService } as any),
        'create_variant',
      ),
    };
  };
  const args = { product_id: 1, sku: 'CAM-R', stock_quantity: 4 };

  it('enciende el control propio de la variante y lo muestra', async () => {
    const { tool, productsService } = setup({});
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('se le enciende el control');
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(
      (productsService.createVariant.mock.calls as any)[0][1],
    ).toMatchObject({
      stock_quantity: 4,
      track_inventory_override: true,
    });
    expect(answer.data.manages_inventory).toBe(true);
  });

  it('sin existencias que cargar no toca el control', async () => {
    const { tool, productsService } = setup({});
    const answer = JSON.parse(
      await tool.handler({ product_id: 1, sku: 'CAM-R' }, ctx),
    );
    expect(
      (productsService.createVariant.mock.calls as any)[0][1],
    ).not.toHaveProperty('track_inventory_override');
    expect(answer.data.manages_inventory).toBe(false);
  });

  it.each([
    [{ product_type: 'service' }, {}],
    [{ is_combo: true }, {}],
    [{}, { track_inventory_override: false }],
  ])('rechaza %j con %j', async (product, extra) => {
    const { tool, productsService } = setup(product);
    expect((await tool.preview({ ...args, ...extra }, ctx)).status).toBe(
      'error',
    );
    expect(productsService.createVariant).not.toHaveBeenCalled();
  });
});

describe('get_stock_levels', () => {
  const row = (
    id: number,
    name: string,
    track: boolean,
    onHand: number,
    over = {},
  ) => ({
    product_id: id,
    products: { name, track_inventory: track, state: 'active' },
    product_variants: null,
    inventory_locations: { name: 'Principal' },
    quantity_on_hand: onHand,
    quantity_available: onHand,
    ...over,
  });
  const setup = () => {
    const stockLevelsService = {
      findAll: jest.fn(async () => [
        row(1, 'Agua', true, 5),
        row(2, 'Pepsi', false, 8),
        row(3, 'Jugo', false, 0),
        row(4, 'Té', false, 3, {
          product_variant_id: 7,
          product_variants: { name: 'Verde', track_inventory_override: true },
        }),
      ]),
      getImplicitLocationForAgent: jest.fn(async () => ({
        id: 4,
        name: 'Principal',
      })),
    };
    return pick(
      createInventoryTools({ stockLevelsService } as any),
      'get_stock_levels',
    );
  };

  it('dice quién maneja inventario y qué bodega está mostrando', async () => {
    const answer = JSON.parse(await setup().handler({}, ctx));
    expect(answer.data.map((r: any) => r.manages_inventory)).toEqual([
      true,
      false,
      false,
      true,
    ]);
    expect(answer.data[3].variant).toBe('Verde');
    expect(answer.summary).toContain('solo de la bodega Principal');
    expect(answer.sin_control).toContain('no manejan inventario');
  });

  it('«¿qué productos tienen cantidad pero no se controlan?»', async () => {
    const answer = JSON.parse(
      await setup().handler({ untracked_with_stock: true }, ctx),
    );
    expect(answer.data.map((r: any) => r.product)).toEqual(['Pepsi']);
  });
});

describe('completar una producción', () => {
  const setup = (adjustmentsService: any) => {
    const productionOrdersService = {
      findOne: jest.fn(async () => ({
        id: 8,
        status: 'in_progress',
        product_id: 9,
        product_variant_id: null,
        planned_qty: 10,
        product: { name: 'Café 500g' },
        recipe: { items: [{ component_product_id: 20 }] },
      })),
      complete: jest.fn(async () => ({ produced_qty: 10 })),
    };
    return {
      productionOrdersService,
      tool: pick(
        createProductionTools({
          productionOrdersService,
          adjustmentsService,
        } as any),
        'manage_production_order',
      ),
    };
  };
  const args = { action: 'complete', order_id: 8, produced_qty: 10 };

  it('avisa antes y no afirma un alta que no ocurrió', async () => {
    const service = control(
      state(),
      state({ product_id: 20, name: 'Grano', manages_inventory: true }),
    );
    const { tool, productionOrdersService } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('NO cambian');
    expect(preview.message).toContain('Café 500g');
    expect(service.loadStockControlForAgent).toHaveBeenCalledWith([
      { product_id: 9, product_variant_id: null },
      { product_id: 20, product_variant_id: null },
    ]);

    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(productionOrdersService.complete).toHaveBeenCalledTimes(1);
    expect(answer.resumen).toContain('NO cambian');
    expect(answer.resumen).not.toContain('alta de terminado');
    expect(answer.manages_inventory).toBe(false);
    expect(answer.next_step).toContain('adjust_stock');
    // Solo informa: encender aquí podría dejar el producto agotado.
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
  });

  it('si todo maneja inventario, el texto de siempre', async () => {
    const { tool } = setup(control(state({ manages_inventory: true })));
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(answer.resumen).toContain('alta de terminado');
    expect(answer.manages_inventory).toBe(true);
    expect(answer.next_step).toBeUndefined();
  });
});

describe('procesar una devolución a proveedor', () => {
  const setup = (adjustmentsService: any) => {
    const returnOrdersService = {
      findOne: jest.fn(async () => ({
        id: 301,
        type: 'purchase_return',
        status: 'draft',
        return_order_items: [
          {
            id: 1,
            product_id: 9,
            products: { name: 'Café 500g' },
            quantity: 2,
          },
          { id: 2, product_id: 10, products: { name: 'Té' }, quantity: 1 },
        ],
      })),
      process: jest.fn(async () => ({ status: 'processed' })),
    };
    return {
      returnOrdersService,
      tool: pick(
        createReturnTools({ returnOrdersService, adjustmentsService } as any),
        'manage_return_orders',
      ),
    };
  };
  const args = {
    action: 'process',
    return_id: 301,
    process_items: [
      { id: 1, action: 'write_off' },
      { id: 2, action: 'write_off' },
    ],
  };

  it('cuenta solo las líneas que movieron existencias y nombra las otras', async () => {
    const service = control(
      state(),
      state({ product_id: 10, name: 'Té', manages_inventory: true }),
    );
    const { tool, returnOrdersService } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('Café 500g');
    expect(preview.message).toContain('NO cambian');

    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(returnOrdersService.process).toHaveBeenCalledTimes(1);
    expect(answer.resumen).toContain('1 línea(s) con stock movido');
    expect(answer.resumen).toContain('Café 500g');
    expect(answer.manages_inventory).toBe(false);
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
  });
});

describe('reembolsos', () => {
  const setup = (adjustmentsService: any) => {
    const line = (id: number, product_id: number, product_type: string) => ({
      id,
      product_id,
      product_variant_id: null,
      products: { product_type },
    });
    const refundFlowService = {
      previewRefund: jest.fn(async (_id: number, dto: any) => ({
        total_refund: 1000,
        max_refundable: 9000,
        already_refunded: 0,
        items: dto.items.map((item: any) => ({
          ...item,
          product_name: 'X',
          refund_amount: 500,
        })),
      })),
      createRefund: jest.fn(async () => ({ id: 5, state: 'completed' })),
    };
    const tools = createOrdersTools({
      ordersService: {
        findOne: jest.fn(async () => ({
          id: 301,
          order_number: 'ORD-1',
          state: 'finished',
          payments: [{ state: 'succeeded' }],
          order_items: [
            line(1, 9, 'physical'),
            line(2, 20, 'prepared'),
            line(3, 21, 'service'),
          ],
        })),
      },
      refundFlowService,
      adjustmentsService,
    } as any);
    return {
      refundFlowService,
      quote: pick(tools, 'preview_refund'),
      refund: pick(tools, 'refund_order'),
    };
  };
  const args = (inventory_action: string) => ({
    order_id: 301,
    items: [1, 2, 3].map((order_item_id) => ({
      order_item_id,
      quantity: 1,
      inventory_action,
    })),
    return_decision: 'refund',
    refund_method: 'cash',
    reason: 'Producto dañado',
    techo_preview: 9000,
  });

  it('dice qué producto no vuelve al inventario antes y después de aprobar', async () => {
    const service = control(state());
    const { quote, refund, refundFlowService } = setup(service);
    const quoted = JSON.parse(await quote.handler(args('restock'), ctx));
    expect(quoted.manages_inventory).toBe(false);
    expect(quoted.aviso).toContain('Café 500g');

    const preview = await refund.preview(args('restock'), ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('NO cambian: Café 500g');

    const out = JSON.parse(await refund.handler(args('restock'), ctx));
    expect(refundFlowService.createRefund).toHaveBeenCalledTimes(1);
    expect(out.reembolso.refund_id).toBe(5);
    expect(out.manages_inventory).toBe(false);
    expect(out.next_step).toContain('adjust_stock');
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
    // El plato de cocina mueve sus insumos y el servicio no devuelve nada.
    for (const [targets] of service.loadStockControlForAgent.mock.calls as any[])
      expect(targets.map((row: any) => row.product_id)).toEqual([9]);
  });

  it('si nada vuelve al inventario, o todo lo maneja, no agrega avisos', async () => {
    const none = control(state());
    const noReturn = await setup(none).refund.preview(args('no_return'), ctx);
    expect(noReturn).toMatchObject({ status: 'ok' });
    expect(none.loadStockControlForAgent).not.toHaveBeenCalled();
    const on = setup(control(state({ manages_inventory: true })));
    expect(await on.refund.preview(args('restock'), ctx)).toMatchObject({
      status: 'ok',
    });
    expect(
      JSON.parse(await on.quote.handler(args('restock'), ctx)),
    ).not.toHaveProperty('manages_inventory');
  });
});

import { createInventoryTools } from './inventory.tools';
import { createInventoryTransferTools } from './inventory-transfers.tools';
import { createPurchasingTools } from './purchasing.tools';
import { createVariantTools } from './variants.tools';

/**
 * Como persona dueña de una tienda, quiero que Vex me diga si lo que compro,
 * traslado o consulto maneja inventario, y que lo encienda en la misma
 * aprobación cuando está apagado.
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

  it('enciende el control antes de recibir y solo mira lo que se recibe', async () => {
    const service = control(state());
    const { tool, purchaseOrdersService } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('se enciende el control');
    expect(preview.changes).toContainEqual(
      expect.objectContaining({
        field: 'track_inventory',
        to: 'Encendido en Café 500g',
      }),
    );
    expect(service.loadStockControlForAgent).toHaveBeenCalledWith([
      { product_id: 9, product_variant_id: null },
    ]);
    expect(service.enableInventoryControl).not.toHaveBeenCalled();

    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(answer).toMatchObject({
      manages_inventory: true,
      control_encendido: ['Café 500g'],
    });
    expect(
      service.enableInventoryControl.mock.invocationCallOrder[0],
    ).toBeLessThan(purchaseOrdersService.receive.mock.invocationCallOrder[0]);
  });

  it('lo que no se puede o no se quiere encender se recibe, y dice que no cambia', async () => {
    const service = control(state());
    const { tool, purchaseOrdersService } = setup(service);
    const answer = JSON.parse(
      await tool.handler({ ...args, enable_inventory_control: false }, ctx),
    );
    expect(purchaseOrdersService.receive).toHaveBeenCalled();
    expect(service.enableInventoryControl).not.toHaveBeenCalled();
    expect(answer.manages_inventory).toBe(false);
    expect(answer.aviso).toContain('NO cambian');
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

  it('enciende el control en la misma aprobación', async () => {
    const service = control(state());
    const { tool } = setup(service);
    const preview = await tool.preview(args, ctx);
    expect(preview.message).toContain('se enciende el control');
    const answer = JSON.parse(await tool.handler(args, ctx));
    expect(service.enableInventoryControl).toHaveBeenCalledTimes(1);
    expect(answer.manages_inventory).toBe(true);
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
    expect(answer.aviso).toContain('no manejan inventario');
  });

  it('«¿qué productos tienen cantidad pero no se controlan?»', async () => {
    const answer = JSON.parse(
      await setup().handler({ untracked_with_stock: true }, ctx),
    );
    expect(answer.data.map((r: any) => r.product)).toEqual(['Pepsi']);
  });
});

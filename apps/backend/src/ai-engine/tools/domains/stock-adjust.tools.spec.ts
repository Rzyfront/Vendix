import { RequestContextService } from '@common/context/request-context.service';
import { APPROVED_STATE_ARG } from '../interfaces/tool.interface';
import { WHOLE_LIST_MAX_CHARS, isWholeListRead } from '../surface-tools';
import { createInventoryWriteTools } from './stock-adjust.tools';

/**
 * Como persona dueña de una tienda, quiero dictarle a Vex un conteo de muchos
 * productos y aprobar una sola vez, para que las cantidades queden cargadas y
 * el sistema las descuente de verdad.
 */
const ctx = { store_id: 10, organization_id: 6, user_id: 3 } as any;

const withPermissions = <T>(permissions: string[], run: () => Promise<T>) =>
  RequestContextService.run(
    { is_super_admin: false, is_owner: false, permissions } as any,
    run,
  );
const asOwner = <T>(run: () => Promise<T>) =>
  withPermissions(['store:products:update'], run);

/** Lo que hace el registro: firmar con los argumentos lo que mostró la tarjeta. */
async function approve(adjust: any, args: object) {
  const preview = await asOwner<any>(() => adjust.preview!(args, ctx));
  return {
    preview,
    signed: { ...args, [APPROVED_STATE_ARG]: preview.approvedState },
  };
}

const product = (id: number, name: string, over: object = {}) => ({
  id,
  name,
  sku: null,
  barcode: null,
  state: 'active',
  product_type: 'physical',
  is_combo: false,
  is_batch_produced: false,
  track_inventory: false,
  base_price: 3000,
  cost_price: 1500,
  stock_uom: null,
  product_variants: [] as any[],
  ...over,
});
const level = (product_id: number, quantity_on_hand: number, over = {}) => ({
  product_id,
  product_variant_id: null,
  location_id: 4,
  quantity_on_hand,
  quantity_reserved: 0,
  ...over,
});

function setup(products: any[], over: Record<string, any> = {}) {
  const service = {
    listCatalogForStockMatchForAgent: jest.fn(async () => ({
      products,
      truncated: false,
    })),
    loadStockAdjustmentContextForAgent: jest.fn(async (ids: number[]) => ({
      products: products.filter((row) => ids.includes(row.id)),
      levels: [],
      locations: [{ id: 4, name: 'Bodega central', is_active: true }],
      reservations: [],
      movements: [],
      allowOversell: false,
      ...over,
    })),
    createAdjustment: jest.fn(async (dto: any) => ({
      id: 1,
      product_id: dto.product_id,
      product_variant_id: dto.product_variant_id ?? null,
      location_id: dto.location_id,
      adjustment_type: dto.type,
      quantity_before: 0,
      quantity_after: dto.quantity_after,
      quantity_change: dto.quantity_after,
    })),
    enableInventoryControl: jest.fn(async () => true),
  };
  const tools = createInventoryWriteTools({
    adjustmentsService: service as any,
  });
  const byName = (name: string) => tools.find((tool) => tool.name === name)!;
  return {
    service,
    adjust: byName('adjust_stock'),
    find: byName('find_products'),
  };
}

describe('conteo de 34 bebidas: una búsqueda, una ronda y una aprobación', () => {
  const BRANDS = [
    'Coca-Cola',
    'Coca-Cola Zero',
    'Pepsi',
    'Sprite',
    'Quatro',
    'Colombiana',
    'Manzana Postobón',
    'Uva Postobón',
    'Naranja Postobón',
    'Limonada Bretaña',
    'Agua Cristal',
    'Agua Brisa',
    'Cerveza Águila',
    'Cerveza Poker',
    'Cerveza Corona',
    'Club Colombia Dorada',
    'Gatorade',
  ];
  const catalog = BRANDS.flatMap((name, i) => [
    product(100 + i, `${name} 400 ml`, { track_inventory: i % 2 === 0 }),
    product(200 + i, `${name} 1.5 L`),
  ]);
  const dictated = BRANDS.flatMap((name, i) => [
    {
      name: `${name
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')} 400`,
      quantity: i + 1,
    },
    { name: `${name.replace('-', ' ')} 1.5 litros`, quantity: i + 2 },
  ]);

  it('encuentra las 34 con dos lecturas y sin dudas', async () => {
    const { find, service } = setup(catalog);
    const raw = await asOwner(() => find.handler!({ items: dictated }, ctx));
    const out = JSON.parse(raw);
    expect(out.found).toHaveLength(34);
    expect(out.columns).toEqual([
      'product_id',
      'nombre',
      'maneja_inventario',
      'cantidad',
    ]);
    expect(out.same_for_all).toMatchObject({ location_id: 4, existencias: 0 });
    expect(out.found.map((row: any[]) => row[0])).toEqual(
      catalog.map((row) => row.id),
    );
    expect(out.doubtful).toBeUndefined();
    expect(out.questions).toBeUndefined();
    expect(service.listCatalogForStockMatchForAgent).toHaveBeenCalledTimes(1);
    expect(service.loadStockAdjustmentContextForAgent).toHaveBeenCalledTimes(1);
    // Por encima de 6000 caracteres el modelo solo recibiría un resumen.
    expect(raw.length).toBeLessThan(6000);
  });

  it('una sola tarjeta enciende el control donde falta y carga las cantidades', async () => {
    const { adjust, service } = setup(catalog);
    const args = {
      items: catalog.map((row, i) => ({
        product_id: row.id,
        quantity_after: i + 1,
      })),
    };
    const preview = await asOwner(() => adjust.preview!(args, ctx));
    expect(preview.status).toBe('warning');
    expect(preview.changes).toHaveLength(34);
    const marked = preview.changes.filter((change) =>
      String(change.to).includes('enciende el control de inventario'),
    );
    expect(marked).toHaveLength(25);
    expect(preview.message).toContain('se puede agotar');
    expect(preview.message).toContain('Sin existencias dejará de venderse');
    expect(service.loadStockAdjustmentContextForAgent).toHaveBeenCalledTimes(1);

    const raw = await asOwner(() => adjust.handler!(args, ctx));
    const out = JSON.parse(raw);
    expect(out.error).toBeUndefined();
    expect(out.data.applied).toHaveLength(34);
    expect(out.data).toMatchObject({
      manages_inventory: true,
      inventory_control_enabled: 25,
    });
    expect(raw.length).toBeLessThan(6000);
    const dtos = service.createAdjustment.mock.calls.map(([dto]) => dto);
    expect(dtos.filter((dto) => dto.enable_inventory_control)).toHaveLength(25);
    expect(dtos.every((dto) => dto.type === 'initial_load')).toBe(true);
  });
});

describe('find_products · junta todas las dudas', () => {
  it('dudosos, inexistentes, bodega y diferencias salen en la misma respuesta', async () => {
    const { find } = setup(
      [
        product(1, 'Agua Cristal 600 ml'),
        product(2, 'Agua Brisa 600 ml'),
        product(3, 'Pepsi 400 ml', { track_inventory: true }),
        product(4, 'Domicilio', { product_type: 'service' }),
        product(5, 'Sprite 400 ml'),
      ],
      {
        locations: [
          { id: 4, name: 'Central', is_active: true },
          { id: 5, name: 'Barra', is_active: true },
        ],
        levels: [level(3, 20)],
        movements: [{ product_id: 3, product_variant_id: null }],
      },
    );
    const out = JSON.parse(
      await asOwner(() =>
        find.handler!(
          {
            items: [
              { name: 'agua 600', quantity: 5 },
              { name: 'pepsi 400', quantity: 17 },
              { name: 'sprite', quantity: 3 },
              { name: 'domicilio', quantity: 1 },
              { name: 'whisky', quantity: 1 },
            ],
          },
          ctx,
        ),
      ),
    );
    expect(out.doubtful[0].options.map((row: any[]) => row[0])).toEqual([1, 2]);
    expect(out.not_found).toEqual(['whisky']);
    expect(out.cannot_hold_stock[0]).toContain('es un servicio');
    expect(out.questions).toHaveLength(2);
    expect(out.questions[0]).toContain('Central (id 4); Barra (id 5)');
    expect(out.questions[1]).toContain('sistema 20, contado 17');
    expect(out.next_step).toContain('UNA sola ronda');
  });

  // Lo que se pregunte aquí no se vuelve a preguntar al ajustar.
  const ask = async (find: any, items: object[]) =>
    JSON.parse(await asOwner(() => find.handler!({ items }, ctx)));

  it('un dudoso que no cuadra pide el motivo en la misma ronda', async () => {
    const { find, adjust, service } = setup(
      [
        product(1, 'Agua Cristal 600 ml', { track_inventory: true }),
        product(2, 'Agua Brisa 600 ml', { track_inventory: true }),
      ],
      {
        levels: [level(1, 40), level(2, 20)],
        movements: [
          { product_id: 1, product_variant_id: null },
          { product_id: 2, product_variant_id: null },
        ],
      },
    );
    const out = await ask(find, [{ name: 'agua 600', quantity: 20 }]);
    expect(out.doubtful).toHaveLength(1);
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]).toContain(
      'Agua Cristal 600 ml (sistema 40, contado 20)',
    );
    expect(out.questions[0]).not.toContain('Brisa');
    expect(out.questions[0]).toContain('¿A qué se deben?');
    expect(out.next_step).toContain('discrepancy_reason');
    expect(service.loadStockAdjustmentContextForAgent).toHaveBeenCalledTimes(1);

    const preview = await asOwner(() =>
      adjust.preview!(
        {
          items: [{ product_id: 1, quantity_after: 20 }],
          discrepancy_reviewed: true,
          discrepancy_reason: 'Ventas sin registrar',
        },
        ctx,
      ),
    );
    expect(preview.status).toBe('warning');
  });

  it('con dos bodegas pregunta la bodega y el motivo juntos', async () => {
    const { find } = setup([product(1, 'Pepsi', { track_inventory: true })], {
      locations: [
        { id: 4, name: 'Central', is_active: true },
        { id: 5, name: 'Barra', is_active: true },
      ],
      levels: [level(1, 20), level(1, 7, { location_id: 5 })],
      movements: [{ product_id: 1, product_variant_id: null }],
    });
    const out = await ask(find, [{ name: 'pepsi', quantity: 7 }]);
    expect(out.questions).toHaveLength(2);
    expect(out.questions[0]).toContain('bodega');
    expect(out.questions[1]).toContain(
      'Pepsi en Central (sistema 20, contado 7)',
    );
    expect(out.questions[1]).not.toContain('Barra');
  });

  it('si solo hay un dudoso, la bodega también se pregunta de una vez', async () => {
    const { find } = setup([product(1, 'Agua Cristal'), product(2, 'Agua Brisa')], {
      locations: [
        { id: 4, name: 'Central', is_active: true },
        { id: 5, name: 'Barra', is_active: true },
      ],
    });
    const out = await ask(find, [{ name: 'agua', quantity: 7 }]);
    // Carga inicial: pregunta la bodega, pero no un motivo que no hace falta.
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]).toContain('Central (id 4); Barra (id 5)');
  });

  it('en varias bodegas dice el total y cuánto hay en cada una, no 0', async () => {
    const { find } = setup([product(1, 'Pepsi', { track_inventory: true })], {
      locations: [
        { id: 4, name: 'Central', is_active: true },
        { id: 5, name: 'Barra', is_active: true },
      ],
      levels: [level(1, 20), level(1, 7, { location_id: 5 })],
    });
    const out = JSON.parse(
      await asOwner(() => find.handler!({ items: [{ name: 'pepsi' }] }, ctx)),
    );
    expect(out.found[0]).toContain(27);
    expect(out.locations).toEqual({ 4: 'Central', 5: 'Barra' });
    expect(out.stock_by_location).toEqual({ 1: { 4: 20, 5: 7 } });
  });

  it('un código de barras dice a cuál producto corresponde', async () => {
    const { find } = setup([
      product(1, 'Pepsi 400 ml', { barcode: '7702004' }),
      product(2, 'Sprite 400 ml'),
    ]);
    const out = await ask(find, [{ name: '7702004' }, { name: 'sprite 400' }]);
    expect(out.matched_as).toEqual(['7702004 → Pepsi 400 ml']);
  });

  // Por encima del tope, Vex recibe un resumen y tiene que leer por trozos.
  it.each([
    ['34 con diferencias', 34, 1, 6000],
    ['100 con diferencias', 100, 1, WHOLE_LIST_MAX_CHARS],
    ['100 con diferencias en dos bodegas', 100, 2, WHOLE_LIST_MAX_CHARS],
  ])('%s llegan completos en la primera respuesta', async (_n, n, places, max) => {
    const word = (i: number) =>
      String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)).repeat(3);
    const catalog = Array.from({ length: n }, (_, i) =>
      product(1000 + i, `Bebida ${word(i)} botella retornable`, {
        track_inventory: true,
        sku: `SKU-${1000 + i}`,
        base_price: 3000 + i * 50,
      }),
    );
    const { find } = setup(catalog, {
      locations: [
        { id: 4, name: 'Bodega central', is_active: true },
        { id: 5, name: 'Barra', is_active: true },
      ].slice(0, places),
      levels: catalog.flatMap((row, i) =>
        [level(row.id, 20 + i), level(row.id, 7, { location_id: 5 })].slice(
          0,
          places,
        ),
      ),
      movements: catalog.map((row) => ({
        product_id: row.id,
        product_variant_id: null,
      })),
    });
    const raw = await asOwner(() =>
      find.handler!(
        { items: catalog.map((row) => ({ name: row.name, quantity: 3 })) },
        ctx,
      ),
    );
    expect(JSON.parse(raw).found).toHaveLength(n);
    expect(JSON.parse(raw).questions.join()).toContain('coincid');
    expect(raw.length).toBeLessThan(max);
    expect(isWholeListRead('find_products', raw)).toBe(true);
  });

  it('dos nombres para el mismo producto se preguntan, no se pisan', async () => {
    const { find } = setup([product(1, 'Pepsi 400 ml')]);
    const out = JSON.parse(
      await find.handler!(
        { items: [{ name: 'pepsi' }, { name: 'pepsi 400' }] },
        ctx,
      ),
    );
    expect(out.questions[0]).toContain('parecen el mismo producto');
  });
});

describe('adjust_stock · cada tipo de producto con su regla', () => {
  const run = async (row: any, args: object = {}, over: object = {}) => {
    const { adjust, service } = setup([row], over);
    const full = { product_id: row.id, quantity_after: 5, ...args };
    const preview = await asOwner(() => adjust.preview!(full, ctx));
    return { preview, service, adjust, full };
  };

  it.each([
    ['servicio', { product_type: 'service' }, 'es un servicio'],
    ['combo', { is_combo: true }, 'es un combo'],
    ['plato preparado', { product_type: 'prepared' }, 'insumos de la receta'],
  ])('%s: no se le enciende y dice por qué', async (_name, over, text) => {
    const { preview, adjust, full, service } = await run(product(1, 'X', over));
    expect(preview.status).toBe('error');
    expect(preview.message).toContain(text);
    const out = JSON.parse(await asOwner(() => adjust.handler!(full, ctx)));
    expect(out.error).toContain(text);
    expect(service.createAdjustment).not.toHaveBeenCalled();
  });

  it('insumo en gramos: se enciende y la lista muestra su unidad', async () => {
    const { adjust } = setup([
      product(1, 'Harina', { stock_uom: { code: 'g' } }),
    ]);
    const preview = await asOwner(() =>
      adjust.preview!({ items: [{ product_id: 1, quantity_after: 500 }] }, ctx),
    );
    expect(preview.changes[0].to).toBe(
      '500 g (enciende el control de inventario)',
    );
  });

  it.each([
    ['hereda encendido', true, null, false],
    ['hereda apagado', false, null, true],
    ['propio encendido', false, true, false],
    ['propio apagado', true, false, true],
  ])('variante que %s', async (_name, track_inventory, own, enables) => {
    const { preview } = await run(
      product(1, 'Camisa', {
        track_inventory,
        product_variants: [{ id: 7, name: 'M', track_inventory_override: own }],
      }),
      { product_variant_id: 7 },
    );
    expect(preview.status).not.toBe('error');
    expect(preview.changes.some((c) => c.field === 'track_inventory')).toBe(
      enables,
    );
  });

  it('con variantes y sin decir cuál: pregunta (QUI-486)', async () => {
    const { preview } = await run(
      product(1, 'Camisa', { product_variants: [{ id: 7, name: 'M' }] }),
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('M (id 7)');
  });

  it('con sobreventa el aviso lo dice', async () => {
    const { preview } = await run(product(1, 'X'), {}, { allowOversell: true });
    expect(preview.message).toContain('permite sobreventa');
    expect(preview.message).not.toContain('dejará de venderse');
  });

  it('con reservas activas no se enciende', async () => {
    const { preview } = await run(
      product(1, 'X'),
      {},
      {
        reservations: [{ product_id: 1, product_variant_id: null }],
      },
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('unidades apartadas');
  });

  it('sin permiso para editar productos no propone encender', async () => {
    const { adjust } = setup([product(1, 'X')]);
    const preview = await withPermissions(
      ['store:inventory:adjustments:create'],
      () => adjust.preview!({ product_id: 1, quantity_after: 5 }, ctx),
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('tu rol no permite');
  });

  it('la cantidad ya coincide pero el control está apagado: solo lo enciende', async () => {
    const { preview, adjust, full, service } = await run(
      product(1, 'X'),
      {},
      {
        levels: [level(1, 5)],
      },
    );
    expect(preview.changes).toContainEqual(
      expect.objectContaining({ field: 'track_inventory', to: 'Encendido' }),
    );
    const out = JSON.parse(await asOwner(() => adjust.handler!(full, ctx)));
    expect(out.data).toMatchObject({
      manages_inventory: true,
      inventory_control_enabled: true,
    });
    expect(service.enableInventoryControl).toHaveBeenCalledTimes(1);
    expect(service.createAdjustment).not.toHaveBeenCalled();
  });

  it('avería por cantidad dañada: resta de lo que hay y conserva el tipo', async () => {
    const { adjust, service } = setup(
      [product(1, 'Yogur', { track_inventory: true })],
      { levels: [level(1, 10)] },
    );
    await asOwner(() =>
      adjust.handler!(
        { product_id: 1, quantity_change: -3, adjustment_type: 'damage' },
        ctx,
      ),
    );
    expect(service.createAdjustment).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'damage', quantity_after: 7 }),
      { expectedQuantityBefore: 10 },
    );
  });

  it('avisa si entra con costo 0', async () => {
    const { preview } = await run(product(1, 'X', { cost_price: null }));
    expect(preview.message).toContain('costo 0');
  });
});

describe('adjust_stock · listas con problemas', () => {
  const tracked = (id: number, name: string) =>
    product(id, name, { track_inventory: true });

  it('aparta los que no se pueden y deja aprobar los demás', async () => {
    const { adjust, service } = setup([
      product(1, 'Pepsi'),
      product(2, 'Domicilio', { product_type: 'service' }),
    ]);
    const args = {
      items: [
        { product_id: 1, quantity_after: 5 },
        { product_id: 2, quantity_after: 5 },
        { product_id: 99, quantity_after: 5 },
      ],
    };
    const preview = await asOwner(() => adjust.preview!(args, ctx));
    expect(preview.changes).toHaveLength(1);
    expect(preview.message).toContain('No se incluyen (2)');
    const out = JSON.parse(await asOwner(() => adjust.handler!(args, ctx)));
    expect(out.data.set_aside).toHaveLength(2);
    expect(service.createAdjustment).toHaveBeenCalledTimes(1);
  });

  it('dice cuántos apartados no alcanza a nombrar', async () => {
    const { adjust } = setup([product(1, 'Pepsi')]);
    const missing = Array.from({ length: 25 }, (_, i) => ({
      product_id: 100 + i,
      quantity_after: 5,
    }));
    const preview = await asOwner(() =>
      adjust.preview!(
        { items: [{ product_id: 1, quantity_after: 5 }, ...missing] },
        ctx,
      ),
    );
    expect(preview.message).toContain('No se incluyen (25)');
    expect(preview.message).toContain('Y 5 más.');
  });

  it('un solo motivo general para todas las diferencias del conteo', async () => {
    const { adjust, service } = setup([tracked(1, 'A'), tracked(2, 'B')], {
      levels: [level(1, 10), level(2, 8)],
      movements: [{ product_id: 1, product_variant_id: null }],
    });
    const items = [
      { product_id: 1, quantity_after: 7 },
      { product_id: 2, quantity_after: 9 },
    ];
    const first = await asOwner(() => adjust.preview!({ items }, ctx));
    expect(first.status).toBe('error');
    expect(first.message).toContain(
      'A: sistema 10, contado 7; B: sistema 8, contado 9',
    );
    const args = {
      items,
      discrepancy_reviewed: true,
      discrepancy_reason: 'Ventas sin registrar',
    };
    expect((await asOwner(() => adjust.preview!(args, ctx))).status).toBe(
      'warning',
    );
    await asOwner(() => adjust.handler!(args, ctx));
    for (const [dto] of service.createAdjustment.mock.calls)
      expect(dto.description).toBe('Ventas sin registrar');
  });

  it('las diferencias grandes van primero y marcadas; las chicas no', async () => {
    const { adjust } = setup(
      [tracked(1, 'A'), tracked(2, 'B'), tracked(3, 'C')],
      { levels: [level(1, 20), level(2, 20), level(3, 500)] },
    );
    const preview = await asOwner(() =>
      adjust.preview!(
        {
          items: [
            { product_id: 1, quantity_after: 17 },
            { product_id: 2, quantity_after: 25 },
            { product_id: 3, quantity_after: 5 },
          ],
          discrepancy_reviewed: true,
          discrepancy_reason: 'Conteo del lunes',
        },
        ctx,
      ),
    );
    expect(preview.status).toBe('warning');
    expect(preview.changes[0]).toMatchObject({
      label: 'C',
      to: expect.stringContaining('diferencia grande: -495'),
    });
    expect(
      preview.changes.filter((c) => String(c.to).includes('grande')),
    ).toHaveLength(1);
    expect(preview.message).toContain('C (500 → 5)');
  });

  it('una venta entre proponer y aprobar aparta ese producto, no la lista', async () => {
    const over = {
      levels: [level(1, 10), level(2, 8)],
      movements: [
        { product_id: 1, product_variant_id: null },
        { product_id: 2, product_variant_id: null },
      ],
    };
    const { adjust, service } = setup(
      [tracked(1, 'A'), tracked(2, 'B'), product(3, 'D')],
      over,
    );
    const args = {
      items: [
        { product_id: 1, quantity_after: 10 },
        { product_id: 2, quantity_after: 8 },
        { product_id: 3, quantity_after: 5 },
      ],
    };
    const { preview, signed } = await approve(adjust, args);
    expect(preview.status).toBe('warning');
    expect(preview.message).toContain('2 ya coincidían y no cambian: A (10), B (8)');
    over.levels[0].quantity_on_hand = 9;
    const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
    expect(out.error).toBeUndefined();
    expect(
      service.createAdjustment.mock.calls.map(([dto]) => dto.product_id),
    ).toEqual([3]);
    expect(out.data.set_aside.join()).toContain('"A" cambió después');
    expect(out.summary).toContain('NO cambi');
  });

  describe('con motivo general, una venta antes de aprobar no se borra', () => {
    const open = () => {
      const over = {
        levels: [level(1, 24), level(2, 10), level(3, 6)],
        movements: [1, 2, 3].map((product_id) => ({
          product_id,
          product_variant_id: null,
        })),
      };
      return {
        over,
        ...setup(
          [tracked(1, 'Agua'), tracked(2, 'Pepsi'), tracked(3, 'Sprite')],
          over,
        ),
      };
    };
    const reason = {
      discrepancy_reviewed: true,
      discrepancy_reason: 'Ventas sin registrar',
    };
    const args = {
      items: [
        { product_id: 1, quantity_after: 24 },
        { product_id: 2, quantity_after: 8 },
        { product_id: 3, quantity_after: 5 },
      ],
      ...reason,
    };

    it('aparta el que «ya coincidía» y el que cambiaba; aplica el resto', async () => {
      const { adjust, service, over } = open();
      const { signed } = await approve(adjust, args);
      over.levels[0].quantity_on_hand = 20;
      over.levels[1].quantity_on_hand = 9;
      const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
      expect(
        service.createAdjustment.mock.calls.map(([dto]) => dto.product_id),
      ).toEqual([3]);
      expect(out.data.set_aside).toEqual([
        expect.stringContaining('mostraba 24 y ahora hay 20'),
        expect.stringContaining('mostraba 10 y ahora hay 9'),
      ]);
      expect(out.summary).toContain('2 se apartaron y NO cambiaron');
    });

    it('si la venta lo dejó en lo contado, también se confirma', async () => {
      const { adjust, over } = open();
      const { signed } = await approve(adjust, args);
      over.levels[1].quantity_on_hand = 8;
      const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
      expect(out.data.set_aside.join()).toContain('mostraba 10 y ahora hay 8');
      expect(out.data.unchanged).toEqual(['Agua']);
    });

    it('un solo producto: no se toca y dice qué hacer', async () => {
      const { adjust, service, over } = open();
      const { signed } = await approve(adjust, {
        product_id: 2,
        quantity_after: 8,
        ...reason,
      });
      over.levels[1].quantity_on_hand = 9;
      const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
      expect(out.error).toContain('mostraba 10 y ahora hay 9');
      expect(out.next_step).toContain('SOLO esos productos');
      expect(service.createAdjustment).not.toHaveBeenCalled();
    });

    it('no enciende un control que la tarjeta no mostraba apagado', async () => {
      const row = tracked(1, 'Agua');
      const { adjust, service } = setup([row], { levels: [level(1, 10)] });
      const { signed } = await approve(adjust, {
        product_id: 1,
        quantity_after: 8,
        ...reason,
      });
      row.track_inventory = false;
      const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
      expect(out.error).toContain('control de inventario');
      expect(service.createAdjustment).not.toHaveBeenCalled();
    });

    it('sin ventas de por medio aplica y le pasa al servicio lo aprobado', async () => {
      const { adjust, service } = open();
      const { signed } = await approve(adjust, args);
      const out = JSON.parse(await asOwner(() => adjust.handler!(signed, ctx)));
      expect(out.data.set_aside).toBeUndefined();
      expect(
        (service.createAdjustment.mock.calls as any[]).map(([, o]) => o),
      ).toEqual([{ expectedQuantityBefore: 10 }, { expectedQuantityBefore: 6 }]);
    });
  });

  it('dice cuáles quedaron esperando aprobación o fallaron, nunca «listo» parejo', async () => {
    const { adjust, service } = setup([product(1, 'A'), product(2, 'B')]);
    service.createAdjustment.mockImplementationOnce(async () => {
      throw new Error('se cayó');
    });
    const out = JSON.parse(
      await asOwner(() =>
        adjust.handler!(
          {
            items: [
              { product_id: 1, quantity_after: 5 },
              { product_id: 2, quantity_after: 5 },
            ],
          },
          ctx,
        ),
      ),
    );
    expect(out.summary).toContain('1 de 2');
    expect(out.data.failed).toEqual(['A: se cayó']);
  });

  describe('el mismo producto en dos bodegas', () => {
    const over = {
      locations: [
        { id: 4, name: 'Central', is_active: true },
        { id: 5, name: 'Barra', is_active: true },
      ],
      levels: [level(1, 2), level(1, 3, { location_id: 5 })],
    };
    const items = (first?: number, second?: number) => [
      { product_id: 1, quantity_after: 5, location_id: first },
      { product_id: 1, quantity_after: 6, location_id: second },
    ];

    it('se aprueba junto y cada fila dice su bodega', async () => {
      const { adjust, service } = setup([product(1, 'A')], over);
      const args = { items: items(4, 5) };
      const preview = await asOwner(() => adjust.preview!(args, ctx));
      expect(preview.changes.map((c) => c.label)).toEqual([
        'A en Central',
        'A en Barra',
      ]);
      expect(new Set(preview.changes.map((c) => c.field)).size).toBe(2);
      // La otra bodega se está ajustando aquí: no son existencias aparte.
      expect(preview.message).not.toContain('en otras bodegas');
      await asOwner(() => adjust.handler!(args, ctx));
      expect(
        service.createAdjustment.mock.calls.map(([dto]) => [
          dto.location_id,
          dto.quantity_after,
        ]),
      ).toEqual([
        [4, 5],
        [5, 6],
      ]);
    });

    it.each([
      ['la misma bodega', 4, 4],
      ['una sin bodega', 4, undefined],
    ])('con %s sigue siendo repetido', async (_name, first, second) => {
      const { adjust } = setup([product(1, 'A')], over);
      const preview = await asOwner(() =>
        adjust.preview!({ items: items(first, second) }, ctx),
      );
      expect(preview.status).toBe('error');
      expect(preview.message).toContain('repetido');
    });
  });

  it('repetido en la lista: se aparta en vez de aplicar el último', async () => {
    const { adjust } = setup([product(1, 'A')]);
    const preview = await asOwner(() =>
      adjust.preview!(
        {
          items: [
            { product_id: 1, quantity_after: 5 },
            { product_id: 1, quantity_after: 6 },
          ],
        },
        ctx,
      ),
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('repetido');
  });
});

describe('adjust_stock · pre-verificación guiada del conteo', () => {
  const PRODUCT = {
    id: 9,
    name: 'Café molido',
    sku: 'CAF-1',
    state: 'active',
    track_inventory: true,
    product_variants: [],
  };

  function build() {
    const adjustmentsService = {
      loadStockAdjustmentContextForAgent: jest.fn(async () => ({
        products: [PRODUCT],
        levels: [
          {
            product_id: 9,
            product_variant_id: null,
            location_id: 4,
            quantity_on_hand: 20,
            quantity_reserved: 0,
          },
        ],
        locations: [{ id: 4, name: 'Bodega central', is_active: true }],
        reservations: [],
        movements: [{ product_id: 9, product_variant_id: null }],
        allowOversell: false,
      })),
      createAdjustment: jest.fn(async (dto: any) => ({
        id: 77,
        product_id: dto.product_id,
        product_variant_id: null,
        location_id: dto.location_id,
        adjustment_type: dto.type,
        quantity_before: 20,
        quantity_after: dto.quantity_after,
        quantity_change: dto.quantity_after - 20,
      })),
    } as any;
    const [tool] = createInventoryWriteTools({ adjustmentsService });
    return { tool, adjustmentsService };
  }

  it('conteo con diferencia: preview en error con la señal y handler no ajusta', async () => {
    const { tool, adjustmentsService } = build();
    const args = {
      product_id: 9,
      quantity_after: 17,
      adjustment_type: 'count_variance',
    };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('error');
    expect(preview.discrepancy).toEqual(
      expect.objectContaining({
        process: 'inventory_count',
        unit: 'unidades',
        expected: 20,
        actual: 17,
        difference: -3,
        direction: 'shortage',
        tolerance: 0,
      }),
    );
    expect(preview.discrepancy!.reads_to_run).toEqual([
      'get_stock_movements',
      'get_stock_levels',
      'list_purchase_orders',
      'list_orders',
    ]);
    const out = JSON.parse(await tool.handler!(args, ctx));
    expect(out.discrepancy.direction).toBe('shortage');
    expect(adjustmentsService.createAdjustment).not.toHaveBeenCalled();
  });

  it('sin tipo (corrección manual por defecto) también se guía; sobrante = surplus', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      { product_id: 9, quantity_after: 25 },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.discrepancy!.direction).toBe('surplus');
  });

  it('avería no dispara la compuerta: la persona ya dio el motivo', async () => {
    const { tool, adjustmentsService } = build();
    const args = {
      product_id: 9,
      quantity_after: 17,
      adjustment_type: 'damage',
    };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.discrepancy).toBeUndefined();
    await tool.handler!(args, ctx);
    expect(adjustmentsService.createAdjustment).toHaveBeenCalled();
  });

  it('revisada sin motivo: pide el motivo', async () => {
    const { tool } = build();
    const preview = await tool.preview!(
      {
        product_id: 9,
        quantity_after: 17,
        adjustment_type: 'count_variance',
        discrepancy_reviewed: true,
      },
      ctx,
    );
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('discrepancy_reason');
  });

  it('revisada con motivo: propone y deja el motivo en la traza del ajuste', async () => {
    const { tool, adjustmentsService } = build();
    const args = {
      product_id: 9,
      quantity_after: 17,
      adjustment_type: 'count_variance',
      reason: 'Conteo del lunes',
      discrepancy_reviewed: true,
      discrepancy_reason: 'Tres bolsas se vendieron sin registrar',
    };
    const preview = await tool.preview!(args, ctx);
    expect(preview.status).toBe('warning');
    expect(preview.changes).toContainEqual({
      field: 'discrepancy_reason',
      label: 'Motivo de la diferencia',
      from: null,
      to: 'Tres bolsas se vendieron sin registrar',
    });
    const out = JSON.parse(await tool.handler!(args, ctx));
    expect(out.error).toBeUndefined();
    expect(adjustmentsService.createAdjustment).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'count_variance',
        quantity_after: 17,
        description:
          'Conteo del lunes — Motivo de la diferencia: Tres bolsas se vendieron sin registrar',
      }),
      { expectedQuantityBefore: 20 },
    );
  });

  it('expone los parámetros de reconocimiento sin volverlos obligatorios', () => {
    const { tool } = build();
    expect(tool.parameters.properties.discrepancy_reviewed.type).toBe(
      'boolean',
    );
    expect(tool.parameters.properties.discrepancy_reason.type).toBe('string');
    // Ahora acepta un producto o una lista (`items`): ninguno es obligatorio.
    expect(tool.parameters.required).toBeUndefined();
  });
});

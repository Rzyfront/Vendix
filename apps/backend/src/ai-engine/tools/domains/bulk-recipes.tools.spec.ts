import { BadRequestException } from '@nestjs/common';
import { APPROVED_STATE_ARG } from '../interfaces/tool.interface';
import { createBulkRecipeTools } from './bulk-recipes.tools';

/**
 * Como dueño de un restaurante, quiero dictar varias recetas y aprobarlas una
 * sola vez, viendo cada ingrediente con su cantidad y su unidad.
 */
describe('create_recipes', () => {
  const ctx = { store_id: 1, organization_id: 1, user_id: 9 } as any;
  const G = { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: 1 };
  const KG = { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: 1000 };
  const LB = { code: 'lb', name: 'Libra', dimension: 'mass', factor_to_base: 500 };
  const ML = { code: 'ml', name: 'Mililitro', dimension: 'volume', factor_to_base: 1 };
  const L = { code: 'L', name: 'Litro', dimension: 'volume', factor_to_base: 1000 };
  const UNIT = { code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: 1 };
  let context: any;
  let recipes: any[];
  let service: any;
  let tool: any;

  const product = (id: number, name: string, stock_uom: any = null, over = {}) => ({
    id,
    name,
    sku: null,
    state: 'active',
    product_type: 'physical',
    is_combo: false,
    is_batch_produced: false,
    track_inventory: true,
    stock_unit: null,
    stock_uom,
    product_variants: [],
    ...over,
  });

  const DISH = { product_type: 'prepared' };
  const component = (id: number) => ({
    component_product_id: id,
    component_product: context.products.find((p: any) => p.id === id),
  });

  beforeEach(() => {
    recipes = [];
    context = {
      is_restaurant: true,
      products: [
        product(1, 'Hamburguesa', null, DISH),
        product(2, 'Limonada', null, DISH),
        product(10, 'Carne', G),
        product(11, 'Pan', UNIT),
        product(12, 'Agua', ML),
        product(13, 'Servilleta', null, DISH),
      ],
      existing: [],
      sub_recipes: [],
      units: [G, KG, LB, ML, L, UNIT],
    };
    service = {
      loadBulkRecipeContextForAgent: jest.fn(async () => ({
        ...context,
        existing: [
          ...context.existing,
          ...recipes.map((r) => ({
            id: r.id,
            product_id: r.product_id,
            product_variant_id: r.product_variant_id,
            is_active: true,
          })),
        ],
      })),
      createWithItems: jest.fn(async (dto: any, items: any[]) => {
        const recipe = {
          id: 50 + recipes.length,
          is_active: true,
          product_variant_id: null,
          ...dto,
          product: context.products.find((p: any) => p.id === dto.product_id),
          items: items.map((row) => ({
            ...row,
            component_product: context.products.find(
              (p: any) => p.id === row.component_product_id,
            ),
          })),
        };
        recipes.push(recipe);
        return recipe;
      }),
      findOne: jest.fn(async (id: number) => {
        const found = recipes.find((r) => r.id === id);
        if (!found) throw new Error('no existe');
        return found;
      }),
      hardDelete: jest.fn(async (id: number) => {
        recipes = recipes.filter((r) => r.id !== id);
      }),
    };
    [tool] = createBulkRecipeTools({ recipesService: service });
  });

  const burger = {
    product_id: 1,
    ingredients: [
      { product_id: 10, quantity: 0.15, unit: 'kilos' },
      { product_id: 11, quantity: 1 },
    ],
  };
  const lemonade = {
    product_id: 2,
    yield_quantity: 4,
    yield_unit: 'vaso',
    ingredients: [{ product_id: 12, quantity: 1, unit: 'L' }],
  };

  async function propose(items: any[]) {
    const preview = await tool.preview({ items }, ctx);
    return {
      preview,
      signed: { items, [APPROVED_STATE_ARG]: preview.approvedState },
    };
  }
  const run = async (args: any) => JSON.parse(await tool.handler(args, ctx));

  it('crea varias recetas con la cantidad en la unidad del inventario', async () => {
    const { preview, signed } = await propose([burger, lemonade]);
    expect(preview.status).toBe('ok');
    expect(preview.changes.map((c: any) => [c.label, c.to])).toEqual([
      ['Receta de Hamburguesa', 'Rinde 1 porción'],
      ['Hamburguesa · Carne', '150 g (0,15 kilos)'],
      ['Hamburguesa · Pan', '1 unit'],
      ['Receta de Limonada', 'Rinde 4 vaso'],
      ['Limonada · Agua', '1.000 ml (1 L)'],
    ]);
    const answer = await run(signed);
    expect(answer.recipe_ids).toEqual([50, 51]);
    expect(answer.summary).toBe('2 de 2 recetas quedaron creadas.');
    expect(answer.recetas[0].quedo.ingredientes).toEqual([
      'Carne: 150 g',
      'Pan: 1 unit',
    ]);
  });

  it.each([
    ['gr', 150, 150],
    ['Gramos', 150, 150],
    ['libras', 0.5, 250],
    ['kg.', 0.2, 200],
  ])('entiende «%s»', async (unit, quantity, grams) => {
    const { signed } = await propose([
      { product_id: 1, ingredients: [{ product_id: 10, quantity, unit }] },
    ]);
    await run(signed);
    expect(recipes[0].items[0].quantity).toBe(grams);
  });

  it.each([
    ['unidad incompatible', { product_id: 10, quantity: 1, unit: 'L' }, 'no se puede convertir'],
    ['unidad desconocida', { product_id: 10, quantity: 1, unit: 'puñado' }, 'no conozco la unidad'],
    ['fracción de unidad', { product_id: 11, quantity: 0.5 }, 'solo descuenta enteros'],
    ['sin cantidad', { product_id: 11 }, 'falta la cantidad de Pan'],
    ['de otra tienda', { product_id: 999, quantity: 1 }, 'no se encontró en esta tienda'],
    ['el mismo plato', { product_id: 1, quantity: 1 }, 'ingrediente de sí mismo'],
    ['unidad de peso sin ficha', { product_id: 13, quantity: 1, unit: 'kg' }, 'no se puede convertir'],
  ])('un ingrediente dudoso (%s) aparta esa receta entera', async (_n, row, text) => {
    const { preview, signed } = await propose([
      { product_id: 1, ingredients: [{ product_id: 12, quantity: 5 }, row] },
      lemonade,
    ]);
    expect(preview.message).toContain('No se incluyen (1): Hamburguesa');
    expect(preview.message).toContain(text);
    await run(signed);
    expect(recipes.map((r) => r.product_id)).toEqual([2]);
  });

  it('aparta la que ya existe, la repetida y la que se usa a sí misma', async () => {
    context.existing = [
      { product_id: 1, product_variant_id: null, is_active: false },
    ];
    context.sub_recipes = [
      { product_id: 12, items: [component(13)] },
    ];
    context.products.push(product(3, 'Combo', null, DISH));
    const { preview } = await propose([
      burger,
      { product_id: 13, ingredients: [{ product_id: 12, quantity: 1 }] },
      { product_id: 3, ingredients: [{ product_id: 11, quantity: 1 }] },
      { product_id: 3, ingredients: [{ product_id: 11, quantity: 2 }] },
      lemonade,
    ]);
    expect(preview.message).toContain('Hamburguesa: ya tiene una receta desactivada');
    expect(preview.message).toContain('Servilleta: uno de sus ingredientes ya se prepara');
    expect(preview.message).toContain('Combo: viene repetida');
    expect(Object.keys(preview.approvedState)).toEqual(['2:0']);
  });

  it('detecta el ciclo entre dos recetas de la misma lista', async () => {
    const { preview } = await propose([
      { product_id: 1, ingredients: [{ product_id: 2, quantity: 1 }] },
      { product_id: 2, ingredients: [{ product_id: 1, quantity: 1 }] },
    ]);
    expect(preview.message).toContain('Limonada: uno de sus ingredientes');
  });

  it('separa lo rechazado de lo que se cayó, y relee antes de darlo por perdido', async () => {
    const { signed } = await propose([burger, lemonade]);
    const save = service.createWithItems.getMockImplementation();
    service.createWithItems.mockImplementation(async (dto: any, items: any[]) => {
      if (dto.product_id === 1) throw new BadRequestException('No se puede');
      await save(dto, items);
      throw new Error('connection lost');
    });
    const answer = await run(signed);
    expect(answer.recipe_ids).toEqual([50]);
    expect(answer.summary).toBe('1 de 2 recetas quedaron creadas; 1 no se crearon.');
    expect(answer.fallaron).toBe('Hamburguesa: No se puede');
    expect(answer.sin_confirmar).toBeUndefined();
  });

  it('una caída que no guardó queda sin confirmar, no como «no se creó»', async () => {
    const { signed } = await propose([burger, lemonade]);
    const save = service.createWithItems.getMockImplementation();
    service.createWithItems.mockImplementation(async (dto: any, items: any[]) => {
      if (dto.product_id === 1) throw new Error('connection lost');
      return save(dto, items);
    });
    const answer = await run(signed);
    expect(answer.summary).toBe('1 de 2 recetas quedaron creadas; 1 sin confirmar.');
    expect(answer.sin_confirmar).toContain('Hamburguesa: ');
    expect(answer.fallaron).toBeUndefined();
    expect(answer.next_step).toContain('Recetas');
  });

  it('repetir la misma aprobación no crea otra', async () => {
    const { signed } = await propose([burger]);
    await run(signed);
    expect((await run(signed)).error).toContain('ya tiene receta');
    expect(recipes).toHaveLength(1);
  });

  it('si la unidad del ingrediente cambia tras aprobar, se aparta', async () => {
    const { signed } = await propose([burger, lemonade]);
    context.products[2] = product(10, 'Carne', { ...KG });
    context.products[2].stock_uom = { ...G, code: 'cg', factor_to_base: 0.01 };
    const answer = await run(signed);
    expect(answer.apartadas).toContain('cambió después de aprobar');
    expect(recipes.map((r) => r.product_id)).toEqual([2]);
  });

  it('deshacer elimina solo las que nadie editó', async () => {
    const { signed } = await propose([burger, lemonade]);
    const snapshot = await tool.compensate.capture(signed, ctx);
    const handlerOutput = await tool.handler(signed, ctx);
    recipes[1].items[0].quantity = 900;
    const said = await tool.compensate.undo({
      args: signed,
      snapshot,
      handlerOutput,
      context: ctx,
    });
    expect(said).toBe('1 receta eliminada. Siguen: Limonada (la editaron después).');
    expect(recipes.map((r) => r.product_id)).toEqual([2]);
  });

  it.each([
    ['la merma de la receta', (r: any) => (r.waste_percent = 5)],
    ['la preparación', (r: any) => (r.preparation_notes = 'Asar 5 min')],
    ['la unidad de rendimiento', (r: any) => (r.yield_unit = 'plato')],
    ['el estado', (r: any) => (r.is_active = false)],
    ['la merma de un ingrediente', (r: any) => (r.items[0].waste_percent = 3)],
    ['la merma absoluta', (r: any) => (r.items[0].waste_absolute = 10)],
    ['la nota de un ingrediente', (r: any) => (r.items[0].notes = 'Picar')],
  ])('deshacer conserva la receta si cambiaron %s', async (_name, edit) => {
    const { signed } = await propose([burger, lemonade]);
    const handlerOutput = await tool.handler(signed, ctx);
    edit(recipes[0]);
    const said = await tool.compensate.undo({
      args: signed,
      snapshot: {},
      handlerOutput,
      context: ctx,
    });
    expect(said).toBe(
      '1 receta eliminada. Siguen: Hamburguesa (la editaron después).',
    );
    expect(recipes.map((r) => r.product_id)).toEqual([1]);
  });

  it('si no se pudo releer la receta al crearla, deshacer no la borra a ciegas', async () => {
    const { signed } = await propose([burger, lemonade]);
    service.findOne.mockRejectedValueOnce(new Error('sin conexión'));
    const handlerOutput = await tool.handler(signed, ctx);
    const said = await tool.compensate.undo({
      args: signed,
      snapshot: {},
      handlerOutput,
      context: ctx,
    });
    expect(said).toContain('Hamburguesa (no pude comprobar si la editaron)');
    expect(recipes).toHaveLength(1);
  });

  it('más de 100 ingredientes en total se rechaza', async () => {
    const { preview } = await propose([
      {
        product_id: 1,
        ingredients: Array.from({ length: 101 }, (_, i) => ({
          product_id: i + 1,
          quantity: 1,
        })),
      },
    ]);
    expect(preview.status).toBe('error');
    expect(preview.message).toContain('llegaron 101');
  });

  describe('qué pasa con el inventario', () => {
    const SELLS = 'vender el plato descuenta sus ingredientes del inventario';
    const byId = (id: number) => context.products.find((p: any) => p.id === id);

    it('un producto normal se aparta: venderlo no descontaría nada', async () => {
      byId(2).product_type = 'physical';
      const { preview, signed } = await propose([burger, lemonade]);
      expect(preview.message).toContain('Limonada: no es un producto de tipo «preparado»');
      expect(preview.message).toContain(SELLS);
      await run(signed);
      expect(recipes.map((r) => r.product_id)).toEqual([1]);
    });

    it('si el plato deja de ser preparado tras aprobar, no se crea', async () => {
      const { signed } = await propose([lemonade]);
      byId(2).product_type = 'physical';
      const answer = await run(signed);
      expect(answer.error_code).toBe('NOT_APPLIED');
      expect(recipes).toHaveLength(0);
    });

    it('avisa qué ingredientes no manejan inventario, en la tarjeta y al crear', async () => {
      byId(10).track_inventory = false;
      const { preview, signed } = await propose([burger]);
      expect(preview.status).toBe('warning');
      expect(preview.message).toContain('sus existencias NO cambian: Carne.');
      expect(preview.message).toContain(SELLS);
      expect((await run(signed)).sin_inventario).toContain('NO cambian: Carne.');
    });

    it('si ningún ingrediente maneja inventario, no promete el descuento', async () => {
      byId(12).track_inventory = false;
      const { preview } = await propose([burger, lemonade]);
      expect(preview.message).toContain(`${SELLS}: Hamburguesa.`);
      const { preview: alone } = await propose([lemonade]);
      expect(alone.message).not.toContain(SELLS);
      expect(alone.message).toContain('NO cambian: Agua.');
    });

    it('mira los ingredientes de una sub-receta, no la sub-receta', async () => {
      context.products.push(product(20, 'Salsa', G, { track_inventory: false }));
      byId(12).track_inventory = false;
      context.sub_recipes = [{ product_id: 20, items: [component(12), component(11)] }];
      const { preview } = await propose([
        { product_id: 1, ingredients: [{ product_id: 20, quantity: 5 }] },
      ]);
      expect(preview.message).toContain('NO cambian: Agua.');
      expect(preview.message).toContain(SELLS);
    });

    it('una preparación por lotes con existencias propias no se abre', async () => {
      context.products.push(product(20, 'Salsa', G, { is_batch_produced: true }));
      byId(12).track_inventory = false;
      context.sub_recipes = [{ product_id: 20, items: [component(12)] }];
      const { preview } = await propose([
        { product_id: 1, ingredients: [{ product_id: 20, quantity: 5 }] },
      ]);
      expect(preview.status).toBe('ok');
    });

    it('lo producido por lotes descuenta al producirse, no al venderse', async () => {
      Object.assign(byId(2), { product_type: 'physical', is_batch_produced: true });
      const { preview } = await propose([lemonade]);
      expect(preview.status).toBe('ok');
      expect(preview.message).toContain('se descuentan al producirlos.');
      expect(preview.message).not.toContain(SELLS);
    });

    it('fuera de un restaurante solo el combo descuenta al venderse', async () => {
      context.is_restaurant = false;
      Object.assign(byId(2), { product_type: 'physical', is_combo: true });
      const { preview } = await propose([burger, lemonade]);
      expect(preview.status).toBe('warning');
      expect(preview.message).toContain(`${SELLS}: Limonada.`);
      expect(preview.message).toContain('no descuenta sus ingredientes: Hamburguesa.');
    });
  });
});

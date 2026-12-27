import { RequestContextService } from '@common/context/request-context.service';
import { ProductsBulkEditService } from './products-bulk-edit.service';
import { ProductsService } from './products.service';
import { resolveLineUnits } from '../taxes/utils/final-price.util';
import { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';

/**
 * QUI-1410 — Como encargado del catálogo en Productos → Edición masiva, quiero
 * que cambiar la «Unidad de venta» de muchos productos no dañe su costo ni sus
 * existencias, y que la vista previa prometa solo lo que se va a guardar.
 *
 * Corre la vista previa y el guardado REALES (los tres servicios) sobre la
 * misma base en memoria.
 */

type Row = Record<string, any>;

const UNITS: Row[] = [
  { id: 1, code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: 1 },
  { id: 2, code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: 1000 },
  { id: 3, code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: 1 },
  { id: 4, code: 'doc', name: 'Docena', dimension: 'count', factor_to_base: 12 },
  { id: 5, code: 'ml', name: 'Mililitro', dimension: 'volume', factor_to_base: 1 },
  { id: 6, code: 'l', name: 'Litro', dimension: 'volume', factor_to_base: 1000 },
  { id: 7, code: 'lb', name: 'Libra', dimension: 'mass', factor_to_base: 500 },
  // Envase: lo que trae se escribe a mano en cada producto.
  { id: 8, code: 'bulto', name: 'Bulto', dimension: 'count', factor_to_base: 1 },
].map((u) => ({ ...u, is_active: true, is_stock_eligible: true }));

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === 'NOT') return !matches(row, cond);
    const value = row[key] ?? null;
    if (cond && typeof cond === 'object') {
      if ('in' in cond) return cond.in.includes(value);
      if ('not' in cond) return value !== cond.not;
      return true;
    }
    return value === cond;
  });

const write = (row: Row, data: Row) => {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    row[key] =
      value && typeof value === 'object' && 'multiply' in value
        ? row[key] == null
          ? null
          : Math.round(row[key] * value.multiply * 1e4) / 1e4
        : value;
  }
};

function memoryDb(tables: Record<string, Row[]>) {
  const model = (name: string) => {
    const rows = (tables[name] ??= []);
    const find = (args: Row = {}) => rows.filter((r) => matches(r, args.where));
    return {
      findMany: async (args?: Row) => find(args).map((r) => ({ ...r })),
      findFirst: async (args?: Row) => {
        const [row] = find(args);
        return row ? { ...row } : null;
      },
      findUnique: async (args?: Row) => {
        const [row] = find(args);
        return row ? { ...row } : null;
      },
      count: async (args?: Row) => find(args).length,
      aggregate: async () => ({ _sum: {}, _count: 0 }),
      groupBy: async () => [],
      create: async ({ data }: Row) => (rows.push({ ...data }), data),
      createMany: async ({ data }: Row) => (
        rows.push(...data.map((d: Row) => ({ ...d }))), { count: data.length }
      ),
      update: async ({ where, data }: Row) => {
        const [row] = find({ where });
        write(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = find({ where });
        hit.forEach((row) => write(row, data));
        return { count: hit.length };
      },
      deleteMany: async ({ where }: Row) => {
        const hit = find({ where });
        hit.forEach((row) => rows.splice(rows.indexOf(row), 1));
        return { count: hit.length };
      },
    };
  };
  const db: any = new Proxy(
    {},
    {
      get: (_target, name: string) => {
        if (name === 'then' || name === '_baseClient') return undefined;
        if (name === 'withoutScope') return () => db;
        if (name === '$transaction') {
          return async (fn: any) => {
            const saved = structuredClone(tables);
            try {
              return await fn(db);
            } catch (error) {
              for (const [table, rows] of Object.entries(tables)) {
                rows.splice(0, rows.length, ...(saved[table] ?? []));
              }
              throw error;
            }
          };
        }
        if (name.startsWith('$')) return async () => [];
        return model(name);
      },
    },
  );
  return db;
}

const KG = {
  pricing_type: 'weight',
  stock_uom_id: 1,
  purchase_uom_id: 2,
  price_unit_quantity: 1000,
  sale_uoms: [{ uom_id: 2, is_principal: true }],
};
const GRAM = { ...KG, price_unit_quantity: 1, sale_uoms: [{ uom_id: 1, is_principal: true }] };
const DOZEN = {
  pricing_type: 'unit',
  stock_uom_id: 3,
  purchase_uom_id: null,
  price_unit_quantity: 12,
  sale_uoms: [{ uom_id: 4, is_principal: true }],
};
/** Lo que manda la pantalla si nadie toca «Compra». */
const untouchedPurchase = ({ purchase_uom_id: _purchase, ...units }: Row): Row => units;
const PIECE = {
  pricing_type: 'unit',
  stock_uom_id: null,
  purchase_uom_id: null,
  price_unit_quantity: 1,
  sale_uoms: [],
};
/** Lo que cobra una venta de `quantity` unidades de inventario. */
const chargeFor = (product: Row, quantity: number) =>
  resolveLineUnits({
    quantity,
    price_unit_quantity: product.price_unit_quantity,
  }) * product.base_price;
const CONVERT = { stock_uom_conversion: 'convert' };

describe('Edición masiva: «Unidad de venta» (QUI-1410)', () => {
  const build = (
    product: Row,
    extra: Record<string, Row[]> = {},
  ) => {
    const tables: Record<string, Row[]> = {
      units_of_measure: UNITS,
      products: [
        {
          id: 1,
          store_id: 10,
          name: 'Queso',
          sku: 'QUE',
          slug: 'queso',
          state: 'active',
          product_type: 'physical',
          usage_nature: 'sale',
          pricing_type: 'unit',
          track_inventory: true,
          stock_uom_id: null,
          purchase_uom_id: null,
          price_unit_quantity: 1,
          base_price: 12000,
          cost_price: 8000,
          iva_excluded: false,
          stores: { organization_id: 6 },
          ...product,
        },
      ],
      ...extra,
    };
    const prisma = memoryDb(tables);
    const events = { emit: jest.fn() };
    const stock = Object.create(StockLevelManager.prototype);
    Object.assign(stock, { prisma, syncProductStock: jest.fn() });
    const products = Object.create(ProductsService.prototype);
    Object.assign(products, {
      prisma,
      stockLevelManager: stock,
      eventEmitter: events,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      buildOnlinePurchaseData: jest.fn().mockResolvedValue(null),
    });
    const service = new ProductsBulkEditService(
      prisma,
      products,
      events as any,
      { validateProductAccountCodes: jest.fn() } as any,
    );
    return { service, tables };
  };

  /** Vista previa y guardado del mismo cambio; deben coincidir. */
  const run = async (
    product: Row,
    changes: Row,
    extra?: Record<string, Row[]>,
  ) => {
    const { service, tables } = build(product, extra);
    const before = structuredClone(tables);
    const dto = { ids: [1], changes } as any;
    const preview = (await service.preview(dto)).items[0];
    expect(tables).toMatchObject(before); // la vista previa no escribe nada
    const result = (await service.apply(dto)).results[0];
    if (preview.status === 'error') {
      expect(result).toMatchObject({ status: 'error', message: preview.message });
      expect(tables).toMatchObject(before);
    } else {
      expect(result).toEqual(expect.objectContaining({ status: 'ok' }));
      const cost = preview.changes.find((c) => c.field === 'cost_price');
      expect(tables.products[0].cost_price).toBe(
        cost ? cost.next : before.products[0].cost_price,
      );
    }
    return { preview, saved: tables.products[0], tables };
  };

  const level = (over: Row = {}): Row => ({
    id: 5,
    product_id: 1,
    product_variant_id: null,
    location_id: 9,
    quantity_on_hand: 0,
    quantity_reserved: 0,
    quantity_available: 0,
    reorder_point: null,
    max_stock: null,
    cost_per_unit: null,
    ...over,
  });
  const inGrams = { stock_uom_id: 1, price_unit_quantity: 1000, pricing_type: 'weight', cost_price: 8 };

  beforeEach(() => {
    const context = { organization_id: 6, store_id: 10, user_id: 1 } as any;
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context);
  });
  afterEach(() => jest.restoreAllMocks());

  it('pieza → kg sin existencias: $8.000 por pieza quedan en $8 por gramo, también en variantes y existencias en cero', async () => {
    const { preview, saved, tables } = await run({}, KG, {
      product_variants: [
        { id: 7, product_id: 1, name: 'Curado', sku: 'C', cost_price: 9000 },
        { id: 8, product_id: 1, name: 'Fresco', sku: 'F', cost_price: null },
      ],
      stock_levels: [level({ cost_per_unit: 8000 })],
    });
    expect(saved).toMatchObject({ cost_price: 8, stock_uom_id: 1, price_unit_quantity: 1000 });
    expect(tables.product_variants.map((v) => v.cost_price)).toEqual([9, null]);
    expect(tables.stock_levels[0].cost_per_unit).toBe(8);
    expect(preview.changes).toContainEqual(expect.objectContaining({ field: 'cost_price', current: 8000, next: 8 }));
    expect(preview.message).toContain('Curado 9.000 → 9');
    expect(preview.message).toContain('12.000 por Pieza pasa a ser 12.000 por Kilogramo');
  });

  it('pieza → kg con 50 piezas: se rechaza con las cantidades, aunque marque convertir', async () => {
    for (const convert of [{}, CONVERT]) {
      const { preview } = await run({}, { ...KG, ...convert }, {
        stock_levels: [level({ quantity_on_hand: 50 })],
      });
      expect(preview.status).toBe('error');
      expect(preview.message).toContain('50 piezas');
      expect(preview.message).toContain('50 g');
    }
  });

  it('pieza → docena con 50 piezas: siguen siendo 50 unidades al mismo costo', async () => {
    const { saved, tables } = await run({}, DOZEN, {
      stock_levels: [level({ quantity_on_hand: 50 })],
    });
    expect(saved).toMatchObject({ cost_price: 8000, stock_uom_id: 3 });
    expect(tables.stock_levels[0].quantity_on_hand).toBe(50);
  });

  it('unidad → pieza con existencias: 1 unidad es 1 pieza, no pide convertir', async () => {
    for (const convert of [{}, CONVERT]) {
      const { saved, tables } = await run(
        { stock_uom_id: 3, purchase_uom_id: 4, purchase_to_stock_factor: 12 },
        { ...PIECE, ...convert },
        { stock_levels: [level({ quantity_on_hand: 50 })] },
      );
      expect(saved).toMatchObject({
        stock_uom_id: null,
        cost_price: 8000,
        purchase_uom_id: null,
        purchase_to_stock_factor: null,
      });
      expect(tables.stock_levels[0].quantity_on_hand).toBe(50);
    }
    const dozens = await run({ stock_uom_id: 4 }, PIECE, {
      stock_levels: [level({ quantity_on_hand: 50 })],
    });
    expect(dozens.preview.status).toBe('error');
  });

  it('unidad → kg y kg → pieza con existencias: la vista previa ya dice que no se puede', async () => {
    const stock = { stock_levels: [level({ quantity_on_hand: 50 })] };
    const toKg = await run({ stock_uom_id: 3 }, { ...KG, ...CONVERT }, structuredClone(stock));
    expect(toKg.preview.message).toContain('dimensiones distintas');
    const toPiece = await run(inGrams, { ...PIECE, ...CONVERT }, structuredClone(stock));
    expect(toPiece.preview.message).toContain('no se puede pasar a «Pieza»');
  });

  it('kg → pieza sin existencias: el costo vuelve a ser por pieza', async () => {
    const { saved } = await run(inGrams, PIECE);
    expect(saved).toMatchObject({ cost_price: 8000, stock_uom_id: null });
  });

  it('solo cambia la unidad de venta (kg → g): el costo por gramo no se toca', async () => {
    const { preview, saved } = await run(inGrams, GRAM, {
      product_sale_uoms: [
        { product_id: 1, uom_id: 2, is_principal: true, uom: { name: 'Kilogramo' } },
      ],
    });
    expect(saved.cost_price).toBe(8);
    expect(preview.message).toContain('por Kilogramo pasa a ser 12.000 por Gramo');
  });

  it('inventario kg → g: convierte existencias y costo sin cambiar su valor', async () => {
    const { preview, saved, tables } = await run(
      { stock_uom_id: 2, min_stock_level: 5, reorder_point: 0 },
      { stock_uom_id: 1, ...CONVERT },
      { stock_levels: [level({ quantity_on_hand: 3, quantity_available: 3, cost_per_unit: 8000 })] },
    );
    expect(saved).toMatchObject({ cost_price: 8, min_stock_level: 5000, reorder_point: 0 });
    // El kilo se sigue cobrando a $12.000: 1.000 g entre una escala de 1.000.
    expect(chargeFor(saved, 1000)).toBe(12000);
    expect(preview.changes).toContainEqual({ field: 'price_unit_quantity', current: 1, next: 1000 });
    expect(preview.changes).toContainEqual({ field: 'min_stock_level', current: 5, next: 5000 });
    expect(preview.message).toContain('Su precio sigue siendo por Kilogramo: 12.000.');
    expect(tables.stock_levels[0]).toMatchObject({ quantity_on_hand: 3000, cost_per_unit: 8 });
  });

  it('inventario g → kg: 250 g no dan entero, 3.000 g sí', async () => {
    const change = { stock_uom_id: 2, ...CONVERT };
    const grams = { stock_uom_id: 1, cost_price: 8, price_unit_quantity: 1000, min_stock_level: 500 };
    const bad = await run(grams, change, { stock_levels: [level({ quantity_on_hand: 250 })] });
    expect(bad.preview.message).toContain('solo admite enteros');
    const good = await run(grams, change, { stock_levels: [level({ quantity_on_hand: 3000 })] });
    // 500 g de mínimo suben a 1 kg: en 0 la alerta dejaría de sonar.
    expect(good.saved).toMatchObject({ cost_price: 8000, min_stock_level: 1 });
    expect(chargeFor(good.saved, 1)).toBe(12000);
    expect(good.tables.stock_levels[0].quantity_on_hand).toBe(3);
  });

  it('precio por gramo con inventario g → kg: se rechaza en vez de venderse mil veces más barato', async () => {
    const change = { stock_uom_id: 2, ...CONVERT };
    const perGram = { stock_uom_id: 1, base_price: 12, cost_price: 8 };
    const { preview } = await run(perGram, change);
    expect(preview).toMatchObject({ status: 'error', message: expect.stringContaining('quedaría mal cobrado') });
    const onVariant = await run({ ...perGram, base_price: 0 }, change, {
      product_variants: [{ id: 7, product_id: 1, name: 'Curado', price_override: 15, cost_price: null }],
    });
    expect(onVariant.preview.status).toBe('error');
    // $12 por gramo en una tarifa fija, aunque el precio base sea 0.
    const onTier = await run({ ...perGram, base_price: 0 }, change, {
      product_price_tier_overrides: [{ id: 3, product_id: 1, price_tier_id: 2, override_price: 12 }],
    });
    expect(onTier.preview).toMatchObject({ status: 'error', message: expect.stringContaining('quedaría mal cobrado') });
    // Un insumo sin precio no tiene nada que cobrar mal.
    const input = await run({ ...perGram, base_price: 0 }, change);
    expect(input.saved).toMatchObject({ stock_uom_id: 2, price_unit_quantity: 1, cost_price: 8000 });
  });

  it('bulto de 25 kg: avisa que ese número no se convierte, con cualquiera de los dos campos', async () => {
    const byKilo = { stock_uom_id: 2, has_multiple_price_tiers: true };
    const notice = 'cuántas unidades trae y su precio: ese número no se convierte';
    const kiloSold = {
      product_sale_uoms: [
        { product_id: 1, uom_id: 2, is_principal: true, uom: { name: 'Kilogramo' } },
      ],
    };
    const stockOnly = { stock_uom_id: 1 };
    for (const [change, extra] of [
      [KG, {}],
      [KG, kiloSold],
      [stockOnly, {}],
      [stockOnly, kiloSold],
    ] as Array<[Row, Record<string, Row[]>]>) {
      const { preview, saved } = await run(byKilo, change, structuredClone(extra));
      expect(saved.stock_uom_id).toBe(1);
      expect(preview.message?.split(notice)).toHaveLength(2);
    }
    // Sin tarifas, o si el inventario se sigue contando igual, no hay nada que revisar.
    const noTiers = await run({ stock_uom_id: 2 }, KG);
    expect(noTiers.preview.message ?? '').not.toContain(notice);
    for (const same of [{ ...inGrams }, { stock_uom_id: null }]) {
      const { preview } = await run(
        { ...same, has_multiple_price_tiers: true },
        same.stock_uom_id ? GRAM : DOZEN,
      );
      expect(preview.message ?? '').not.toContain(notice);
    }
  });

  it('un servicio en la selección no cambia y dice por qué; si pasa a físico, sí', async () => {
    const service = { product_type: 'service', track_inventory: false };
    for (const change of [KG, PIECE, { stock_uom_id: 1 }]) {
      const { preview } = await run(service, change);
      expect(preview).toMatchObject({ status: 'error', message: expect.stringContaining('Es un servicio') });
    }
    const physical = await run(service, { ...KG, product_type: 'physical' });
    expect(physical.saved).toMatchObject({ product_type: 'physical', stock_uom_id: 1 });
  });

  it('producto por peso: el precio es por kilo en cualquiera de las dos direcciones', async () => {
    const byWeight = { pricing_type: 'weight', price_unit_quantity: 1 };
    const toGrams = await run({ ...byWeight, stock_uom_id: 2 }, { stock_uom_id: 1 });
    expect(toGrams.saved.price_unit_quantity).toBe(1000);
    const toKilos = await run({ ...byWeight, stock_uom_id: 1, cost_price: 8 }, { stock_uom_id: 2 });
    expect(toKilos.saved).toMatchObject({ price_unit_quantity: 1, cost_price: 8000 });
    expect(toKilos.preview.message).toContain('sigue siendo por Kilogramo');
  });

  it('pieza → «Tipo de Venta: por peso» + inventario en gramos: igual que elegir kilogramo', async () => {
    const change = { pricing_type: 'weight', stock_uom_id: 1 };
    const { preview, saved, tables } = await run({}, change, {
      product_variants: [{ id: 7, product_id: 1, name: 'Curado', sku: 'C', cost_price: 9000 }],
      stock_levels: [level({ cost_per_unit: 8000 })],
    });
    expect(saved).toMatchObject({ cost_price: 8, price_unit_quantity: 1000, base_price: 12000 });
    expect(tables.product_variants[0].cost_price).toBe(9);
    expect(tables.stock_levels[0].cost_per_unit).toBe(8);
    expect(preview.changes).toContainEqual(expect.objectContaining({ field: 'cost_price', current: 8000, next: 8 }));
    expect(preview.message).toContain('12.000 por Pieza pasa a ser 12.000 por Kilogramo');
    expect((await run({}, { ...change, cost_price: 10000 })).saved.cost_price).toBe(10);

    const inKilos = await run({}, { ...change, stock_uom_id: 2 });
    expect(inKilos.saved).toMatchObject({ cost_price: 8000, price_unit_quantity: 1 });
  });

  it('pasar a peso lo que ya se contaba en masa: conserva el precio por kilo y rechaza el precio por gramo', async () => {
    const byKilo = await run({ stock_uom_id: 2 }, { pricing_type: 'weight', stock_uom_id: 1 });
    expect(byKilo.saved).toMatchObject({ cost_price: 8, price_unit_quantity: 1000 });
    expect(byKilo.preview.message).toContain('Su precio sigue siendo por Kilogramo');
    const byGram = await run(
      { stock_uom_id: 1, base_price: 12, cost_price: 8 },
      { pricing_type: 'weight', stock_uom_id: 2 },
    );
    expect(byGram.preview.message).toContain('quedaría mal cobrado');
  });

  it('peso en gramos → «por unidad» y contado en unidades: el costo vuelve a ser por unidad', async () => {
    const { preview, saved } = await run(inGrams, { pricing_type: 'unit', stock_uom_id: 3 });
    expect(saved).toMatchObject({ cost_price: 8000, price_unit_quantity: 1 });
    expect(preview.message).toContain('por Kilogramo pasa a ser 12.000 por Unidad');
  });

  it('una variante apartada: no cambia la unidad hasta entregar o liberar el apartado', async () => {
    const reserved = (status: string) => ({
      stock_reservations: [
        { id: 4, product_id: 1, product_variant_id: 7, status, quantity: 2 },
      ],
      stock_levels: [
        level({ product_variant_id: 7, quantity_on_hand: 5, quantity_reserved: 2, quantity_available: 3 }),
      ],
    });
    const kilos = { stock_uom_id: 2 };
    for (const change of [{ stock_uom_id: 1, ...CONVERT }, { ...KG, ...CONVERT }]) {
      const { preview } = await run(kilos, change, reserved('active'));
      expect(preview).toMatchObject({ status: 'error', code: 'PROD_HAS_RESERVATIONS_001' });
    }
    const released = await run(kilos, { stock_uom_id: 1, ...CONVERT }, reserved('consumed'));
    expect(released.tables.stock_levels[0].quantity_on_hand).toBe(5000);
    // De «Pieza» a «Unidad» no cambia ninguna cantidad.
    const sameCount = await run({}, { stock_uom_id: 3 }, reserved('active'));
    expect(sameCount.saved.stock_uom_id).toBe(3);
  });

  it('pieza → kg sin elegir unidad de venta: avisa que el precio y los mínimos cambian de unidad', async () => {
    const { preview, saved } = await run({ min_stock_level: 5 }, { stock_uom_id: 2 });
    expect(saved).toMatchObject({ price_unit_quantity: 1, min_stock_level: 5 });
    expect(preview.message).toContain('12.000 por Pieza pasa a ser 12.000 por Kilogramo');
    expect(preview.message).toContain('Sus mínimos de inventario conservan el número');
  });

  it('con unidad de venta principal guardada, la escala la sigue fijando ella', async () => {
    const { saved } = await run(
      { ...DOZEN, sale_uoms: undefined, stock_uom_id: 4, price_unit_quantity: 1, cost_price: 9600 },
      { stock_uom_id: 3 },
      { product_sale_uoms: [{ product_id: 1, uom_id: 4, is_principal: true }] },
    );
    expect(saved).toMatchObject({ price_unit_quantity: 12, cost_price: 800 });
  });

  it('un costo escrito en el mismo cambio vale por la unidad elegida; uno ajustado parte del actual', async () => {
    expect((await run({}, { ...KG, cost_price: 10000 })).saved.cost_price).toBe(10);
    const adjusted = await run({}, {
      ...KG,
      price_adjustments: { cost_price: { op: 'increase_pct', value: 10 } },
    });
    expect(adjusted.saved.cost_price).toBe(8.8);
  });

  it('producto por peso antiguo, en gramos y con escala 1: su costo se lleva por kilo', async () => {
    const old = { ...inGrams, price_unit_quantity: 1 };
    const toPiece = await run(old, PIECE);
    expect(toPiece.saved).toMatchObject({ cost_price: 8000, stock_uom_id: null });
    // «Stock» = gramo, que ya tenía, y un costo escrito por kilo.
    const sameUnit = await run(old, { stock_uom_id: 1, cost_price: 9000 });
    expect(sameUnit.saved.cost_price).toBe(9);
    const adjusted = await run(old, {
      stock_uom_id: 1,
      price_adjustments: { cost_price: { op: 'increase_pct', value: 25 } },
    });
    expect(adjusted.saved.cost_price).toBe(10);
  });

  it('por peso con «Gramo» guardado como unidad de venta: manda esa unidad, no el kilo', async () => {
    const byGram = { ...inGrams, price_unit_quantity: 1 };
    const saved = () => ({
      product_sale_uoms: [
        { product_id: 1, uom_id: 1, is_principal: true, uom: { name: 'Gramo' } },
      ],
    });
    const cost = await run(byGram, { stock_uom_id: 1, cost_price: 9 }, saved());
    expect(cost.saved.cost_price).toBe(9);
    const toPiece = await run(byGram, PIECE, saved());
    expect(toPiece.saved.cost_price).toBe(8);
  });

  it('kg → g con un costo nuevo: se escribe por kilo, la unidad en que se vende', async () => {
    const kilos = { stock_uom_id: 2, pricing_type: 'weight' };
    const { preview, saved } = await run(kilos, { stock_uom_id: 1, cost_price: 9000 });
    expect(saved).toMatchObject({ cost_price: 9, price_unit_quantity: 1000 });
    expect(preview.changes).toContainEqual(expect.objectContaining({ field: 'cost_price', current: 8000, next: 9 }));
  });

  describe('el costo se escribe por la unidad en que se vende, traiga lo que traiga el lote', () => {
    const kiloSaleUnit = () => ({
      product_sale_uoms: [
        { product_id: 1, uom_id: 2, is_principal: true, uom: { name: 'Kilogramo' } },
      ],
    });
    const PRODUCTS: Record<string, { row: Row; extra?: () => Record<string, Row[]> }> = {
      'por pieza': { row: {} },
      'por kilo en gramos': { row: inGrams, extra: kiloSaleUnit },
      'por kilo en kilos': { row: { stock_uom_id: 2, pricing_type: 'weight' } },
      'peso antiguo con escala 1': { row: { ...inGrams, price_unit_quantity: 1 } },
      'con variantes': {
        row: inGrams,
        extra: () => ({
          ...kiloSaleUnit(),
          product_variants: [
            { id: 7, product_id: 1, name: 'Curado', sku: 'C', cost_price: 9.5 },
          ],
        }),
      },
    };
    const CHANGES: Record<string, Row> = {
      'solo costo': { cost_price: 9000 },
      'costo con unidad de venta (kg)': { ...KG, cost_price: 9000 },
      'costo con unidad de inventario (g)': { stock_uom_id: 1, cost_price: 9000 },
      'costo con tipo de venta (por peso)': { pricing_type: 'weight', cost_price: 9000 },
      '+8 %': { price_adjustments: { cost_price: { op: 'increase_pct', value: 8 } } },
      '+$500': { price_adjustments: { cost_price: { op: 'increase_amount', value: 500 } } },
      '−$500': { price_adjustments: { cost_price: { op: 'decrease_amount', value: 500 } } },
    };
    // [producto, cambio, costo guardado (por unidad de inventario), lo que se lee]
    // Escrito a mano. Los costos de partida son $8.000 por pieza o por kilo.
    const TABLE: Array<[string, string, number, string]> = [
      ['por pieza', 'solo costo', 9000, '9000 por Pieza'],
      ['por pieza', 'costo con unidad de venta (kg)', 9, '9000 por Kilogramo'],
      ['por pieza', 'costo con unidad de inventario (g)', 9000, '9000 por Gramo'],
      ['por pieza', 'costo con tipo de venta (por peso)', 9000, '9000 por Kilogramo'],
      ['por pieza', '+8 %', 8640, '8640 por Pieza'],
      ['por pieza', '+$500', 8500, '8500 por Pieza'],
      ['por pieza', '−$500', 7500, '7500 por Pieza'],
      ['por kilo en gramos', 'solo costo', 9, '9000 por Kilogramo'],
      ['por kilo en gramos', 'costo con unidad de venta (kg)', 9, '9000 por Kilogramo'],
      ['por kilo en gramos', 'costo con unidad de inventario (g)', 9, '9000 por Kilogramo'],
      ['por kilo en gramos', 'costo con tipo de venta (por peso)', 9, '9000 por Kilogramo'],
      ['por kilo en gramos', '+8 %', 8.64, '8640 por Kilogramo'],
      ['por kilo en gramos', '+$500', 8.5, '8500 por Kilogramo'],
      ['por kilo en gramos', '−$500', 7.5, '7500 por Kilogramo'],
      ['por kilo en kilos', 'solo costo', 9000, '9000 por Kilogramo'],
      ['por kilo en kilos', 'costo con unidad de venta (kg)', 9, '9000 por Kilogramo'],
      ['por kilo en kilos', 'costo con unidad de inventario (g)', 9, '9000 por Kilogramo'],
      ['por kilo en kilos', 'costo con tipo de venta (por peso)', 9000, '9000 por Kilogramo'],
      ['por kilo en kilos', '+8 %', 8640, '8640 por Kilogramo'],
      ['por kilo en kilos', '+$500', 8500, '8500 por Kilogramo'],
      ['por kilo en kilos', '−$500', 7500, '7500 por Kilogramo'],
      ['peso antiguo con escala 1', 'solo costo', 9, '9000 por Kilogramo'],
      ['peso antiguo con escala 1', 'costo con unidad de venta (kg)', 9, '9000 por Kilogramo'],
      ['peso antiguo con escala 1', 'costo con unidad de inventario (g)', 9, '9000 por Kilogramo'],
      ['peso antiguo con escala 1', 'costo con tipo de venta (por peso)', 9, '9000 por Kilogramo'],
      ['peso antiguo con escala 1', '+8 %', 8.64, '8640 por Kilogramo'],
      ['peso antiguo con escala 1', '+$500', 8.5, '8500 por Kilogramo'],
      ['peso antiguo con escala 1', '−$500', 7.5, '7500 por Kilogramo'],
      ['con variantes', 'solo costo', 9, '9000 por Kilogramo'],
      ['con variantes', 'costo con unidad de venta (kg)', 9, '9000 por Kilogramo'],
      ['con variantes', 'costo con unidad de inventario (g)', 9, '9000 por Kilogramo'],
      ['con variantes', 'costo con tipo de venta (por peso)', 9, '9000 por Kilogramo'],
      ['con variantes', '+8 %', 8.64, '8640 por Kilogramo'],
      ['con variantes', '+$500', 8.5, '8500 por Kilogramo'],
      ['con variantes', '−$500', 7.5, '7500 por Kilogramo'],
    ];

    it('la tabla cubre todas las combinaciones', () => {
      const cells = new Set(TABLE.map(([product, change]) => `${product}|${change}`));
      expect(cells.size).toBe(
        Object.keys(PRODUCTS).length * Object.keys(CHANGES).length,
      );
    });

    it.each(TABLE)('%s · %s → %p (%s)', async (product, change, stored, read) => {
      const { row, extra } = PRODUCTS[product];
      // `run` compara además la vista previa con lo guardado.
      const { preview, saved, tables } = await run(row, CHANGES[change], extra?.());
      expect(preview.status).not.toBe('error');
      expect(saved.cost_price).toBe(stored);
      const diff = preview.changes.find((c) => c.field === 'cost_price');
      expect(diff?.next).toBe(stored);
      expect(`${diff?.per_unit?.next.amount} por ${diff?.per_unit?.next.unit}`).toBe(read);
      // El costo propio de cada variante no se pisa.
      if (product === 'con variantes') {
        expect(tables.product_variants[0].cost_price).toBe(9.5);
      }
    });

    it('el mismo costo dos veces no cambia nada la segunda', async () => {
      const again = await run({ ...inGrams, cost_price: 9 }, { cost_price: 9000 });
      expect(again.preview.changes).toEqual([]);
      expect(again.saved.cost_price).toBe(9);
    });

    it('el redondeo también es por la unidad en que se vende', async () => {
      const { saved } = await run(inGrams, {
        price_adjustments: {
          cost_price: { op: 'increase_pct', value: 8, round_to: 100 },
        },
      });
      expect(saved.cost_price).toBe(8.6);
    });

    it('un monto que se pierde al guardarlo por gramo avisa y no escribe', async () => {
      const { preview, saved } = await run(inGrams, {
        price_adjustments: { cost_price: { op: 'increase_amount', value: 1 } },
      });
      expect(preview.message).toContain('El ajuste no cambia el costo');
      expect(saved.cost_price).toBe(8);
    });

    it('si cambian sus unidades mientras se aplica, el costo no se escribe', async () => {
      for (const change of [CHANGES['solo costo'], CHANGES['+$500']]) {
        const { service, tables } = build({ stock_uom_id: 2, pricing_type: 'weight' });
        const products = (service as any).productsService;
        products.buildOnlinePurchaseData.mockImplementation(async () => {
          Object.assign(tables.products[0], { stock_uom_id: 1, price_unit_quantity: 1000 });
          return null;
        });
        const [row] = (await service.apply({ ids: [1], changes: change } as any)).results;
        expect(row).toMatchObject({ status: 'error', code: 'SYS_CONFLICT_001' });
        expect(tables.products[0].cost_price).toBe(8000);
      }
    });

    it('un servicio marcado como insumo sí cambia de costo: no es un cambio de unidades', async () => {
      const { saved } = await run(
        { product_type: 'service', track_inventory: false, usage_nature: 'supply' },
        { cost_price: 9000 },
      );
      expect(saved.cost_price).toBe(9000);
    });
  });

  it('un insumo que vuelve a «Pieza» suelta su factor de compra: 10 piezas no entran como 10.000', async () => {
    const supply = {
      ...inGrams,
      pricing_type: 'unit',
      price_unit_quantity: 1,
      usage_nature: 'supply',
      is_ingredient: true,
      is_sellable: false,
      purchase_uom_id: 2,
      purchase_to_stock_factor: 1000,
    };
    const { preview, saved } = await run(supply, PIECE);
    expect(saved).toMatchObject({ stock_uom_id: null, purchase_to_stock_factor: null });
    expect(preview.changes).toContainEqual({
      field: 'purchase_to_stock_factor',
      current: 1000,
      next: null,
    });
    // Sin tocar la unidad de inventario, el factor se queda.
    const kept = await run(supply, { cost_price: 9 });
    expect(kept.saved).toMatchObject({ purchase_to_stock_factor: 1000, cost_price: 9 });
  });

  it('un apartado creado mientras se aplica: no cambia nada', async () => {
    const { service, tables } = build(
      { stock_uom_id: 2 },
      { stock_levels: [level({ quantity_on_hand: 5, quantity_available: 5 })], stock_reservations: [] },
    );
    const products = (service as any).productsService;
    products.buildOnlinePurchaseData.mockImplementation(async () => {
      tables.stock_reservations.push({ id: 4, product_id: 1, status: 'active', quantity: 2 });
      return null;
    });
    const dto = { ids: [1], changes: { stock_uom_id: 1, ...CONVERT } } as any;
    const [row] = (await service.apply(dto)).results;
    expect(row).toMatchObject({ status: 'error', code: 'PROD_HAS_RESERVATIONS_001' });
    expect(tables.products[0]).toMatchObject({ stock_uom_id: 2, cost_price: 8000 });
    expect(tables.stock_levels[0].quantity_on_hand).toBe(5);
  });

  it('si otro guardado cambió la unidad entre medio, no aplica el factor dos veces', async () => {
    const { service, tables } = build({});
    const products = (service as any).productsService;
    products.buildOnlinePurchaseData.mockImplementation(async () => {
      Object.assign(tables.products[0], { stock_uom_id: 1, price_unit_quantity: 1000, cost_price: 8 });
      return null;
    });
    const [row] = (await service.apply({ ids: [1], changes: KG } as any)).results;
    expect(row).toMatchObject({ status: 'error', message: expect.stringContaining('Vuelve a previsualizar') });
    expect(tables.products[0].cost_price).toBe(8);
  });

  describe('«¿Para qué es este producto?» en grupo', () => {
    const SUPPLY = {
      usage_nature: 'supply',
      is_ingredient: true,
      is_sellable: false,
      is_combo: false,
      base_price: 0,
      sale_price: 0,
      is_on_sale: false,
      is_featured: false,
      available_for_ecommerce: false,
      allow_pos_price_override: false,
      has_multiple_price_tiers: false,
    };
    const SALE = {
      ...SUPPLY,
      usage_nature: 'sale',
      is_ingredient: false,
      is_sellable: true,
      base_price: 12000,
    };
    const PUBLISH = { usage_nature: 'sale', available_for_ecommerce: true };
    const inKg = () => ({
      product_sale_uoms: [
        { product_id: 1, uom_id: 2, is_principal: true, uom: { name: 'Kilogramo' } },
      ],
    });
    /** Todo lo que la vista previa anuncia es lo que queda guardado. */
    const runExact = async (product: Row, changes: Row, extra?: Record<string, Row[]>) => {
      const result = await run(product, changes, extra);
      for (const { field, next } of result.preview.changes) {
        if (field === 'sale_uoms') continue;
        expect({ [field]: result.saved[field] }).toEqual({ [field]: next });
      }
      return result;
    };

    it.each([
      ['un insumo', {}],
      // Anterior a esta opción: la lista y la ficha ya lo muestran como Insumo.
      ['un insumo antiguo', { usage_nature: 'sale' }],
      ['uno de uso interno', { usage_nature: 'internal_use', is_ingredient: false }],
    ])('%s pasa a Venta y queda publicado, como dice la vista previa', async (_name, own) => {
      const { preview, saved } = await runExact({ ...SUPPLY, ...own, base_price: 5000 }, PUBLISH);
      expect(saved).toMatchObject({
        usage_nature: 'sale',
        is_sellable: true,
        is_ingredient: false,
        available_for_ecommerce: true,
      });
      expect(preview.changes).toContainEqual({
        field: 'available_for_ecommerce',
        current: false,
        next: true,
      });
      expect(preview.status).toBe('ok');
    });

    it('avisa si queda a la venta con precio $0, y no si el lote trae precio', async () => {
      const free = await runExact(SUPPLY, { usage_nature: 'sale' });
      expect(free.preview).toMatchObject({
        status: 'warning',
        message: expect.stringContaining('precio $0'),
      });
      const priced = await runExact(SUPPLY, { usage_nature: 'sale', base_price: 3000 });
      expect(priced.preview.status).toBe('ok');
      expect(priced.saved.base_price).toBe(3000);
    });

    it('la salsa (de venta y también insumo) no promete publicarse y dice por qué', async () => {
      const { preview, saved } = await runExact({ ...SALE, is_ingredient: true }, PUBLISH);
      expect(saved).toMatchObject({ is_ingredient: true, available_for_ecommerce: false });
      expect(preview.changes).toEqual([]);
      expect(preview.message).toContain('También es insumo');
    });

    it.each([
      ['supply', 'physical'],
      ['internal_use', 'prepared'],
    ])('un combo que pasa a %s deja de ser combo, como en la ficha', async (usage_nature, type) => {
      const { preview, saved } = await runExact(
        { ...SALE, product_type: 'prepared', is_combo: true },
        { usage_nature },
      );
      expect(saved).toMatchObject({ usage_nature, product_type: type, is_combo: false });
      expect(preview.changes).toContainEqual({ field: 'is_combo', current: true, next: false });
    });

    it('al pasar a Insumo la vista previa muestra que pierde su unidad de venta', async () => {
      const { preview, tables } = await runExact(
        { ...SALE, ...inGrams },
        { usage_nature: 'supply' },
        inKg(),
      );
      expect(tables.product_sale_uoms).toEqual([]);
      expect(preview.changes).toContainEqual({
        field: 'sale_uoms',
        current: [{ id: 2, name: 'Kilogramo', is_principal: true }],
        next: null,
      });
      expect(preview.message).not.toContain('is_ingredient');
    });

    it('un insumo no promete unidad de venta, y repetir el cambio es «Ya estaba así»', async () => {
      const first = await runExact(SUPPLY, KG, { product_sale_uoms: [] });
      expect(first.preview.changes.map((c) => c.field)).not.toContain('sale_uoms');
      expect(first.tables.product_sale_uoms).toEqual([]);
      const again = await runExact({ ...first.saved }, KG, { product_sale_uoms: [] });
      expect(again.preview).toMatchObject({ status: 'ok', changes: [] });
    });

    describe('un insumo que pasa a Venta nunca queda vendiéndose por gramo sin que alguien lo elija', () => {
      const counted = (uom: number, purchase: number) => ({
        ...SUPPLY,
        pricing_type: 'unit',
        stock_uom_id: uom,
        purchase_uom_id: purchase,
        purchase_to_stock_factor: 1000,
        cost_price: 8,
      });
      const LITER = {
        pricing_type: 'unit',
        stock_uom_id: 5,
        price_unit_quantity: 1000,
        sale_uoms: [{ uom_id: 6, is_principal: true }],
      };
      const INPUTS: Record<string, { row: Row; stock?: number; unit: Row }> = {
        'en gramos sin existencias': { row: counted(1, 2), unit: untouchedPurchase(KG) },
        'en gramos con existencias': { row: counted(1, 2), stock: 500, unit: untouchedPurchase(KG) },
        'en mililitros': { row: counted(5, 6), unit: LITER },
        'sin unidad': { row: SUPPLY, unit: untouchedPurchase(KG) },
      };
      const SELL = { usage_nature: 'sale' };
      const NO_UNIT = 'Tiene existencias en gramos: elige también la unidad de venta.';
      type Saved = [stock: number | null, purchase: number | null, scale: number];
      // [insumo, cambio, motivo si se excluye, lo guardado, cómo se lee el precio,
      //  lo que cobra una venta de 1.000 unidades de inventario]. Escrito a mano.
      const TABLE: Array<[string, string, string | null, Saved, string, number]> = [
        ['en gramos sin existencias', 'solo Venta', null, [null, null, 1], '$0 por Pieza', 0],
        ['en gramos sin existencias', 'Venta con precio', null, [null, null, 1], '5000 por Pieza', 5000000],
        ['en gramos sin existencias', 'Venta con unidad de venta', null, [1, 2, 1000], '5000 por Kilogramo', 5000],
        ['en gramos con existencias', 'solo Venta', NO_UNIT, [1, 2, 1], '', 0],
        ['en gramos con existencias', 'Venta con precio', NO_UNIT, [1, 2, 1], '', 0],
        ['en gramos con existencias', 'Venta con unidad de venta', null, [1, 2, 1000], '5000 por Kilogramo', 5000],
        ['en mililitros', 'solo Venta', null, [null, null, 1], '$0 por Pieza', 0],
        ['en mililitros', 'Venta con precio', null, [null, null, 1], '5000 por Pieza', 5000000],
        ['en mililitros', 'Venta con unidad de venta', null, [5, 6, 1000], '5000 por Litro', 5000],
        ['sin unidad', 'solo Venta', null, [null, null, 1], '$0 por Pieza', 0],
        ['sin unidad', 'Venta con precio', null, [null, null, 1], '5000', 5000000],
        ['sin unidad', 'Venta con unidad de venta', null, [1, 2, 1000], '5000 por Kilogramo', 5000],
      ];

      it.each(TABLE)('%s · %s', async (input, change, reason, [stock, purchase, scale], read, charge) => {
        const { row, stock: onHand, unit } = INPUTS[input];
        const changes: Record<string, Row> = {
          'solo Venta': SELL,
          'Venta con precio': { ...SELL, base_price: 5000 },
          'Venta con unidad de venta': { ...SELL, base_price: 5000, ...unit },
        };
        const { preview, saved, tables } = await runExactOrRejected(row, changes[change], {
          product_sale_uoms: [],
          stock_levels: [level({ quantity_on_hand: onHand ?? 0 })],
        });
        expect(saved).toMatchObject({
          stock_uom_id: stock,
          purchase_uom_id: purchase,
          price_unit_quantity: scale,
          usage_nature: reason ? 'supply' : 'sale',
        });
        expect(tables.stock_levels[0].quantity_on_hand).toBe(onHand ?? 0);
        if (reason) {
          expect(preview).toMatchObject({ status: 'error', message: reason });
          return;
        }
        expect(chargeFor(saved, 1000)).toBe(charge);
        const price = preview.changes.find((c) => c.field === 'base_price');
        if (!price) {
          expect(preview.message).toContain(`precio ${read}: escríbele un precio`);
        } else {
          expect(
            price.per_unit
              ? `${price.per_unit.next.amount} por ${price.per_unit.next.unit}`
              : String(price.next),
          ).toBe(read);
        }
      });

      const runExactOrRejected = async (row: Row, changes: Row, extra: Record<string, Row[]>) =>
        run(row, changes, extra).then((result) => {
          if (result.preview.status !== 'error') {
            for (const { field, next } of result.preview.changes) {
              if (field === 'sale_uoms') continue;
              expect({ [field]: result.saved[field] }).toEqual({ [field]: next });
            }
          }
          return result;
        });

      it('apartados o recetas en gramos también piden la unidad de venta', async () => {
        const reserved = await run(counted(1, 2), SELL, {
          stock_reservations: [{ id: 4, product_id: 1, status: 'active', quantity: 2 }],
        });
        expect(reserved.preview.message).toBe('Tiene apartados en gramos: elige también la unidad de venta.');
        const inRecipe = await run(counted(1, 2), SELL, {
          recipe_items: [{ id: 3, component_product_id: 1, quantity: 200 }],
        });
        expect(inRecipe.preview.message).toBe('Hay recetas que lo piden en gramos: elige también la unidad de venta.');
      });

      it('«por peso» es elegir el kilo: conserva el inventario en gramos', async () => {
        const { preview, saved, tables } = await runExact(
          counted(1, 2),
          { ...SELL, pricing_type: 'weight', base_price: 5000 },
          {
            stock_levels: [level({ quantity_on_hand: 500 })],
            // Un «Gramo» viejo como unidad de venta no se cuela.
            product_sale_uoms: [{ product_id: 1, uom_id: 1, is_principal: true, uom: { name: 'Gramo' } }],
          },
        );
        expect(saved).toMatchObject({ stock_uom_id: 1, price_unit_quantity: 1000, pricing_type: 'weight' });
        expect(chargeFor(saved, 1000)).toBe(5000);
        expect(tables.product_sale_uoms).toEqual([]);
        expect(preview.changes.find((c) => c.field === 'base_price')?.per_unit?.next).toEqual({
          amount: 5000,
          unit: 'Kilogramo',
        });
        const volume = await run(counted(5, 6), { ...SELL, pricing_type: 'weight' });
        expect(volume.preview.message).toContain('elige también la unidad de venta');
      });

      it('decir solo en qué se cuenta el inventario no es elegir por cuál se vende', async () => {
        const { preview } = await run(SUPPLY, { ...SELL, stock_uom_id: 1 });
        expect(preview).toMatchObject({
          status: 'error',
          message: expect.stringContaining('elige también la unidad de venta'),
        });
      });

      it('contado en «Unidad» con existencias ya es por pieza: pasa sin convertir nada', async () => {
        const { saved, tables } = await runExact(
          { ...SUPPLY, stock_uom_id: 3 },
          { ...SELL, base_price: 5000 },
          { stock_levels: [level({ quantity_on_hand: 50 })] },
        );
        expect(saved).toMatchObject({ stock_uom_id: 3, price_unit_quantity: 1, base_price: 5000 });
        expect(tables.stock_levels[0].quantity_on_hand).toBe(50);
      });

      it('un ajuste del costo en el mismo lote parte de la unidad que queda', async () => {
        const { saved } = await runExact(
          { ...SUPPLY, ...inGrams },
          { ...SELL, price_adjustments: { cost_price: { op: 'increase_amount', value: 500 } } },
        );
        expect(saved).toMatchObject({ stock_uom_id: null, cost_price: 8500 });
      });
    });
  });

  describe('la vista previa dice por qué unidad queda el precio', () => {
    const perGram = { stock_uom_id: 1, price_unit_quantity: 1, base_price: 12, cost_price: 8 };
    it.each([
      ['por gramo → por peso', perGram, 'weight', 'El precio no se convierte: 12 por Gramo pasa a ser 12 por Kilogramo'],
      ['peso antiguo → por unidad', { ...inGrams, price_unit_quantity: 1 }, 'unit', '12.000 por Kilogramo pasa a ser 12.000 por Gramo'],
      ['por kilo → por unidad', inGrams, 'unit', 'Su precio sigue siendo por Kilogramo: 12.000.'],
      ['por pieza → por peso', {}, 'weight', '12.000 por Pieza pasa a ser 12.000 por Kilogramo'],
    ])('solo cambia «Tipo de Venta»: %s', async (_name, row, pricing_type, notice) => {
      const { preview, saved } = await run(row, { pricing_type });
      expect(preview.message).toContain(notice);
      expect(saved).toMatchObject({ pricing_type, base_price: (row as Row).base_price ?? 12000 });
    });

    it.each([
      ['un queso por kilo → «por unidad»', inGrams, 2, 'unit', 'Su unidad de venta es Kilogramo y se vende por peso.'],
      [
        'un jugo por litro → «por peso»',
        { stock_uom_id: 5, price_unit_quantity: 1000 },
        6,
        'weight',
        'Su unidad de venta es Litro y no se vende por peso.',
      ],
    ])('%s: contradice su unidad de venta guardada y no cambia', async (_name, row, uom_id, pricing_type, reason) => {
      const units = () => ({ product_sale_uoms: [{ product_id: 1, uom_id, is_principal: true }] });
      const { preview } = await run(row, { pricing_type }, units());
      expect(preview.status).toBe('error');
      expect(preview.message).toContain(reason);
      // El tipo que ya tenía no se rechaza, tampoco si el dato viejo se contradice.
      const same = await run({ ...row, pricing_type }, { pricing_type, base_price: 9000 }, units());
      expect(same.saved).toMatchObject({ pricing_type, base_price: 9000 });
    });

    it('por pieza con existencias → solo «por peso»: las 50 piezas no se venden como 50 kg', async () => {
      for (const [stock_uom_id, counted] of [[null, '50 piezas'], [3, '50 piezas'], [4, '50 doc']]) {
        const { preview } = await run({ stock_uom_id }, { pricing_type: 'weight' }, {
          stock_levels: [level({ quantity_on_hand: 50 })],
        });
        expect(preview.status).toBe('error');
        expect(preview.message).toContain(`Tiene ${counted} en inventario y quedarían leídas como 50 kg`);
      }
      const inRecipe = await run({}, { pricing_type: 'weight' }, {
        recipe_items: [{ id: 3, component_product_id: 1, quantity: 2 }],
      });
      expect(inRecipe.preview.message).toContain('Hay recetas que lo piden por pieza');
      const grams = await run({ stock_uom_id: 1, price_unit_quantity: 1000, cost_price: 8 }, { pricing_type: 'weight' }, {
        stock_levels: [level({ quantity_on_hand: 500 })],
      });
      expect(grams.saved.pricing_type).toBe('weight');
    });

    it('un precio nuevo sale con su unidad; por pieza no hace falta', async () => {
      const kilo = await run(inGrams, { base_price: 15000 });
      expect(kilo.preview.status).toBe('ok');
      expect(kilo.preview.changes).toEqual([
        {
          field: 'base_price',
          current: 12000,
          next: 15000,
          per_unit: {
            current: { amount: 12000, unit: 'Kilogramo' },
            next: { amount: 15000, unit: 'Kilogramo' },
          },
        },
      ]);
      const piece = await run({}, { base_price: 15000 });
      expect(piece.preview.changes).toEqual([{ field: 'base_price', current: 12000, next: 15000 }]);
    });
  });

  describe('elegir «Unidad de venta» no cambia la unidad de compra que nadie tocó', () => {
    const byGram = { stock_uom_id: 1, pricing_type: 'weight', price_unit_quantity: 1, cost_price: 8 };
    const BUYS: Record<string, Row> = {
      'por libra': { ...byGram, purchase_uom_id: 7, purchase_to_stock_factor: 500 },
      'por bulto de 25 kg': { ...byGram, purchase_uom_id: 8, purchase_to_stock_factor: 25000 },
      'por bulto, contado en kilos': {
        ...byGram, stock_uom_id: 2, cost_price: 8000, purchase_uom_id: 8, purchase_to_stock_factor: 25,
      },
      'sin unidad de compra': { ...byGram, purchase_uom_id: null, purchase_to_stock_factor: null },
      'por litro': {
        stock_uom_id: 5, price_unit_quantity: 1000, cost_price: 8, purchase_uom_id: 6, purchase_to_stock_factor: 1000,
      },
    };
    // [compra guardada, ¿toca «Compra»?, unidad, factor]. Escrito a mano.
    const TABLE: Array<[string, boolean, number, number]> = [
      ['por libra', false, 7, 500],
      ['por libra', true, 2, 1000],
      ['por bulto de 25 kg', false, 8, 25000],
      ['por bulto de 25 kg', true, 2, 1000],
      ['por bulto, contado en kilos', false, 8, 25000],
      ['por bulto, contado en kilos', true, 2, 1000],
      ['sin unidad de compra', false, 2, 1000],
      ['por litro', false, 2, 1000],
    ];
    it.each(TABLE)('%s · tocar «Compra»: %s', async (buys, touched, purchase_uom_id, factor) => {
      const row = BUYS[buys];
      const { preview, saved } = await run(row, touched ? KG : untouchedPurchase(KG));
      expect(preview.status).not.toBe('error');
      expect(saved).toMatchObject({
        stock_uom_id: 1,
        price_unit_quantity: 1000,
        purchase_uom_id,
        purchase_to_stock_factor: factor,
      });
      // Si cambia, la vista previa lo muestra; si no, no lo menciona.
      for (const [field, next] of Object.entries({ purchase_uom_id, purchase_to_stock_factor: factor })) {
        const diff = preview.changes.find((c) => c.field === field);
        expect(diff).toEqual(
          row[field] === next ? undefined : { field, current: row[field], next },
        );
      }
    });
  });

  it('el servicio de reserva de una estación se excluye con el motivo que daría al guardar (QUI-1413)', async () => {
    const { preview } = await run(
      { product_type: 'service', track_inventory: false, requires_station: true },
      { base_price: 15000 },
      { service_stations: [{ id: 2, booking_product_id: 1, name: 'Mesa de billar' }] },
    );
    expect(preview).toMatchObject({
      status: 'error',
      code: 'STATION_PRODUCT_LOCKED_001',
      message: expect.stringContaining('Mesa de billar'),
    });
  });
});

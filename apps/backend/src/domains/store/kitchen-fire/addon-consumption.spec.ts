import {
  checkAddonUom,
  createAddonStockConverter,
  expandProduction,
  type ProductionLineInput,
} from './addon-consumption';

/**
 * QUI-1000 R5 — an add-on unit is converted to its component's stock unit or
 * rejected with a business error; it is never taken as raw stock units, and a
 * small quantity is never rounded away after the line was sealed.
 */
describe('addon-consumption — unidades de las adiciones (QUI-1000 R5)', () => {
  const CATALOG = [
    { code: 'g', name: 'Gramo', dimension: 'mass', factor_to_base: '1' },
    { code: 'kg', name: 'Kilogramo', dimension: 'mass', factor_to_base: '1000' },
    { code: 'ml', name: 'Mililitro', dimension: 'volume', factor_to_base: '1' },
    { code: 'L', name: 'Litro', dimension: 'volume', factor_to_base: '1000' },
    { code: 'unit', name: 'Unidad', dimension: 'count', factor_to_base: '1' },
  ];
  const UNIT_OF: Record<string, (typeof CATALOG)[number]> = Object.fromEntries(CATALOG.map((u) => [u.code, u]));

  /** Components: 1 queso (g), 2 vela (unit), 3 leche (L), 4 harina (kg), 5 salsa ('porción', not in catalog), 6 sin unidad. */
  function client() {
    const products: Record<number, unknown> = {
      1: { name: 'Queso', stock_unit: 'g', stock_uom: UNIT_OF.g },
      2: { name: 'Vela', stock_unit: 'unit', stock_uom: UNIT_OF.unit },
      3: { name: 'Leche', stock_unit: 'L', stock_uom: UNIT_OF.L },
      4: { name: 'Harina', stock_unit: 'kg', stock_uom: UNIT_OF.kg },
      5: { name: 'Salsa', stock_unit: 'porción', stock_uom: null },
      6: { name: 'Servilleta', stock_unit: null, stock_uom: null },
    };
    return {
      products: { findFirst: jest.fn(async ({ where }: any) => products[where.id] ?? null) },
      units_of_measure: { findMany: jest.fn(async () => CATALOG) },
    } as any;
  }

  function line(options: Array<Partial<ProductionLineInput['options'][number]>>, quantity = 1): ProductionLineInput {
    return {
      id: 10,
      product_id: 50,
      product_variant_id: null,
      quantity,
      product_type: null,
      inventory_consumed: true,
      options: options.map((o) => ({
        scope: 'per_unit',
        component_type: 'ingredient',
        component_product_id: 1,
        component_variant_id: null,
        quantity: 1,
        ...o,
      })) as ProductionLineInput['options'],
    };
  }

  const noRecipe = jest.fn(async () => null);
  const noExplode = jest.fn(async () => []);

  describe('createAddonStockConverter', () => {
    it('convierte dentro de la misma dimensión (0.25 kg sobre un insumo en g → 250)', async () => {
      const convert = createAddonStockConverter(client());
      await expect(convert(1, 0.25, 'kg')).resolves.toBe(250);
      await expect(convert(3, 500, 'ml')).resolves.toBe(0.5);
    });

    it('sin unidad, misma unidad o alias: la cantidad tal cual y sin leer el catálogo', async () => {
      const c = client();
      const convert = createAddonStockConverter(c);
      await expect(convert(1, 80, null)).resolves.toBe(80);
      await expect(convert(2, 3, 'unidad')).resolves.toBe(3);
      await expect(convert(1, 80, 'gr')).resolves.toBe(80);
      // The component declares no stock unit: nothing to convert against.
      await expect(convert(6, 2, 'g')).resolves.toBe(2);
      expect(c.units_of_measure.findMany).not.toHaveBeenCalled();
    });

    it('unidad incompatible (250 g sobre un insumo en unidades) → error de negocio, nunca 250 unidades', async () => {
      const convert = createAddonStockConverter(client());
      await expect(convert(2, 250, 'g', 'Vela extra')).rejects.toMatchObject({
        errorCode: 'OPT_UOM_INCOMPATIBLE',
        message:
          'La adición «Vela extra» usa la unidad g, incompatible con la unidad de inventario del insumo «Vela» (unit). Corrige la adición.',
      });
      await expect(convert(1, 100, 'ml')).rejects.toMatchObject({ errorCode: 'OPT_UOM_INCOMPATIBLE' });
    });

    it('unidad fuera del catálogo (porción) → error de negocio, de la adición o del insumo', async () => {
      const convert = createAddonStockConverter(client());
      await expect(convert(1, 1, 'porción', 'Queso extra')).rejects.toMatchObject({
        errorCode: 'OPT_UOM_UNKNOWN',
        message: expect.stringContaining('«porción», que no existe en el catálogo'),
      });
      await expect(convert(5, 100, 'g')).rejects.toMatchObject({
        errorCode: 'OPT_UOM_UNKNOWN',
        message: expect.stringContaining('El insumo «Salsa» tiene la unidad de inventario «porción»'),
      });
    });

    it('modo no estricto (solo vistas de lectura): la adición se deja fuera, nunca se adivina', async () => {
      const convert = createAddonStockConverter(client(), { strict: false });
      await expect(convert(2, 250, 'g')).resolves.toBeNaN();
      const { consumption } = await expandProduction(
        [line([{ component_product_id: 2, quantity: 250, uom: 'g' }, { component_product_id: 1, quantity: 80 }])],
        noRecipe,
        noExplode,
        convert,
      );
      expect(consumption).toEqual([{ product_id: 1, variant_id: null, quantity: 80 }]);
    });

    it('un catálogo y una lectura del insumo por operación', async () => {
      const c = client();
      const convert = createAddonStockConverter(c);
      await convert(1, 0.25, 'kg');
      await convert(1, 0.5, 'kg');
      expect(c.products.findFirst).toHaveBeenCalledTimes(1);
      expect(c.units_of_measure.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('expandProduction — redondeo a la unidad de stock (enteros)', () => {
    it('250 g sobre un insumo en kg descuenta 1 kg, nunca 0 (la línea ya quedó sellada)', async () => {
      const { consumption, addon_consumption } = await expandProduction(
        [line([{ component_product_id: 4, quantity: 250, uom: 'g' }])],
        noRecipe,
        noExplode,
        createAddonStockConverter(client()),
      );
      expect(consumption).toEqual([{ product_id: 4, variant_id: null, quantity: 1 }]);
      expect(addon_consumption).toEqual([{ product_id: 4, variant_id: null, quantity: 1 }]);
    });

    it('por encima de 1 aplica el mismo redondeo de cualquier venta (1.25 kg → 1, 1.5 kg → 2)', async () => {
      const convert = createAddonStockConverter(client());
      const a = await expandProduction([line([{ component_product_id: 4, quantity: 1250, uom: 'g' }])], noRecipe, noExplode, convert);
      const b = await expandProduction([line([{ component_product_id: 4, quantity: 750, uom: 'g' }], 2)], noRecipe, noExplode, convert);
      expect(a.consumption[0].quantity).toBe(1);
      expect(b.consumption[0].quantity).toBe(2);
    });

    it('la unidad incompatible corta la expansión con el error (el llamador revierte su sello)', async () => {
      await expect(
        expandProduction(
          [line([{ component_product_id: 2, quantity: 250, uom: 'g', option_name: 'Vela extra' }])],
          noRecipe,
          noExplode,
          createAddonStockConverter(client()),
        ),
      ).rejects.toMatchObject({ errorCode: 'OPT_UOM_INCOMPATIBLE', message: expect.stringContaining('«Vela extra»') });
    });

    it('las filas solo de la receta del plato conservan el redondeo de siempre', async () => {
      const { consumption } = await expandProduction(
        [{ ...line([]), product_type: 'prepared', inventory_consumed: false }],
        jest.fn(async () => 7),
        jest.fn(async () => [{ component_product_id: 201, quantity: 0.3 }]),
      );
      expect(consumption).toEqual([]);
    });
  });

  describe('checkAddonUom', () => {
    it('distingue convertible, incompatible y desconocida', () => {
      expect(checkAddonUom('kg', { code: 'g' }, CATALOG)).toMatchObject({ ok: true, from: { code: 'kg' }, to: { code: 'g' } });
      expect(checkAddonUom('und', { code: 'unit' }, CATALOG)).toEqual({ ok: true, from: null, to: null });
      expect(checkAddonUom('g', { code: 'unit' }, CATALOG)).toMatchObject({ ok: false, reason: 'incompatible' });
      expect(checkAddonUom('porción', { code: 'g' }, CATALOG)).toEqual({ ok: false, reason: 'unknown', side: 'addon' });
      expect(checkAddonUom('g', { code: 'porción' }, CATALOG)).toEqual({ ok: false, reason: 'unknown', side: 'stock' });
    });
  });
});

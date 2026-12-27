import { Test, TestingModule } from '@nestjs/testing';
import { RecipesService } from './recipes.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { S3Service } from '@common/services/s3.service';

/**
 * Unit tests for the anti-cycle logic in RecipesService.addItem.
 *
 * The full service depends on a Store-scoped Prisma client and RequestContext;
 * both are mocked here. We focus on the part of the service that is easy to
 * exercise in isolation: cycle detection and the BOM explosion graph walk.
 */
describe('RecipesService — cycle detection & explosion', () => {
  let service: RecipesService;
  let recipes: any;
  let items: any;
  let products: any;
  let variants: any;

  const STORE_ID = 100;

  const makeCtx = (
    overrides: Partial<{ store_id: number }> = {},
  ): RequestContext => ({
    store_id: STORE_ID,
    is_super_admin: false,
    is_owner: true,
    ...overrides,
  });

  const setupMockPrisma = (recipeTree: {
    /** product_id => own_recipe_id (or null if no recipe) */
    ownRecipe: Record<number, number | null>;
    /** recipe_id => list of component_product_ids */
    items: Record<number, number[]>;
  }) => {
    recipes = {
      findFirst: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.product_id !== undefined) {
          const ownId = recipeTree.ownRecipe[where.product_id];
          if (ownId == null) return Promise.resolve(null);
          if (where.is_active === true) {
            return Promise.resolve({ id: ownId });
          }
          return Promise.resolve({ id: ownId });
        }
        if (where?.id !== undefined) {
          const recipeId = where.id;
          const yieldProductId = Object.entries(recipeTree.ownRecipe).find(
            ([, rid]) => rid === recipeId,
          )?.[0];
          if (yieldProductId == null) return Promise.resolve(null);
          return Promise.resolve({
            id: recipeId,
            product_id: Number(yieldProductId),
            yield_quantity: 1,
            waste_percent: 0,
            is_active: true,
            items: (recipeTree.items[recipeId] || []).map(
              (cpid: number, i: number) => ({
                id: i + 1,
                component_product_id: cpid,
                quantity: 1,
                waste_percent: 0,
                is_optional: false,
                component_product: { id: cpid },
              }),
            ),
          });
        }
        return Promise.resolve(null);
      }),
      findMany: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.product_id !== undefined && where.is_active) {
          const ownId = recipeTree.ownRecipe[where.product_id];
          return Promise.resolve(ownId ? { id: ownId } : null);
        }
        return Promise.resolve([]);
      }),
      create: jest.fn().mockImplementation(({ data }: any) => ({
        id: 999,
        ...data,
      })),
      update: jest.fn().mockImplementation(({ data }: any) => ({
        id: 999,
        ...data,
      })),
      count: jest.fn().mockResolvedValue(0),
    };

    items = {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.recipe_id === undefined) return Promise.resolve([]);
        const list = (recipeTree.items[where.recipe_id] || []).map(
          (cpid: number, idx: number) => ({
            id: idx + 1,
            recipe_id: where.recipe_id,
            component_product_id: cpid,
            quantity: 1,
            component_product: {
              id: cpid,
              name: `Producto ${cpid}`,
              sku: `SKU-${cpid}`,
              stock_unit: 'unidad',
              is_ingredient: true,
              is_sellable: true,
            },
          }),
        );
        return Promise.resolve(list);
      }),
      create: jest.fn().mockImplementation(({ data }: any) => ({
        id: 1,
        ...data,
      })),
      update: jest.fn().mockImplementation(({ data }: any) => ({
        id: 1,
        ...data,
      })),
      delete: jest.fn().mockResolvedValue({ id: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };

    products = {
      findFirst: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.id !== undefined) {
          return Promise.resolve({
            id: where.id,
            store_id: STORE_ID,
            is_sellable: true,
            is_ingredient: false,
          });
        }
        return Promise.resolve(null);
      }),
      findMany: jest.fn().mockImplementation(({ where }: any) => {
        if (where?.id?.in !== undefined) {
          return Promise.resolve(
            where.id.in.map((id: number) => ({
              id,
              store_id: STORE_ID,
              is_sellable: true,
              is_ingredient: false,
            })),
          );
        }
        return Promise.resolve([]);
      }),
    };

    // Un insumo NO puede tener variantes: `recipe_items` sólo guarda
    // `component_product_id`, así que el consumo iría a la fila base de stock
    // —vacía en un producto variantizado— y descontaría de un saldo inexistente.
    // Por defecto el componente es simple; los tests que prueban el bloqueo
    // sobrescriben este contador.
    //
    // Recetas-por-variante: el mismo mock sirve al yield (`create` cuenta las
    // variantes del producto y valida que la variante pertenezca al producto).
    variants = {
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    };

    const tx = {
      recipes,
      recipe_items: items,
      products,
      product_variants: variants,
    };

    return {
      recipes,
      recipe_items: items,
      products,
      product_variants: variants,
      $transaction: jest.fn().mockImplementation((cb: any) =>
        typeof cb === 'function' ? cb(tx) : Promise.resolve(cb),
      ),
    };
  };

  const buildService = (recipeTree: {
    ownRecipe: Record<number, number | null>;
    items: Record<number, number[]>;
  }) => {
    const prisma = setupMockPrisma(recipeTree);
    return Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: S3Service, useValue: { signUrl: jest.fn(async (k: string) => k) } },
        {
          provide: StorePrismaService,
          useValue: prisma,
        },
        {
          provide: RequestContextService,
          useValue: {
            getContext: jest.fn().mockReturnValue(makeCtx()),
            getOrganizationId: jest.fn().mockReturnValue(STORE_ID),
          },
        },
      ],
    })
      .compile()
      .then((mod: TestingModule) => mod.get(RecipesService));
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('addItem — cycle detection', () => {
    it('rejects self-reference (recipe product as its own component)', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });

      await expect(
        service.addItem(10, { component_product_id: 1, quantity: 1 }),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('rejects adding a component that would close a 2-cycle', async () => {
      // Recipe A (yield = product 1) and Recipe B (yield = product 2) exist.
      // Recipe A already has B as a component. Adding A as a component of B
      // would close the cycle 1 -> 2 -> 1.
      const service = await buildService({
        ownRecipe: { 1: 10, 2: 20 },
        items: { 10: [2], 20: [] },
      });

      // Try to add product 1 (recipe A) as a component of recipe B (id 20).
      await expect(
        service.addItem(20, { component_product_id: 1, quantity: 1 }),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('allows a non-cycling sub-recipe link', async () => {
      // Recipe A (product 1) -> Recipe B (product 2). Add Recipe A as
      // component of Recipe C (product 3): 3 -> 1 -> 2 (no cycle).
      const service = await buildService({
        ownRecipe: { 1: 10, 2: 20, 3: 30 },
        items: { 10: [2], 20: [], 30: [] },
      });

      // Reset create spy so we can assert it was called.
      items.create.mockClear();
      const result = await service.addItem(30, {
        component_product_id: 1,
        quantity: 2,
      });
      expect(items.create).toHaveBeenCalled();
      expect(result.component_product_id).toBe(1);
    });

    it('allows a raw ingredient (no own recipe) as a component', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });

      items.create.mockClear();
      const result = await service.addItem(10, {
        component_product_id: 42, // product 42 has no own recipe
        quantity: 0.5,
      });
      expect(items.create).toHaveBeenCalled();
      expect(result.component_product_id).toBe(42);
    });

    /**
     * Decisión de producto (ago 2026): un insumo es un producto SIMPLE.
     *
     * `recipe_items` sólo tiene `component_product_id` — no hay columna de
     * variante. Con un insumo variantizado el consumo de producción apunta a la
     * fila BASE de `stock_levels` (`product_variant_id NULL`), que en un
     * producto con variantes está vacía: descuenta de un saldo inexistente y el
     * inventario real no se mueve, sin que nada falle. Se bloquea en vez de
     * agregar la columna, porque eso último es funcionalidad nueva.
     */
    it('bloquea un insumo con variantes en vez de consumir contra la fila base vacía', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });

      variants.count.mockResolvedValue(3);
      items.create.mockClear();

      await expect(
        service.addItem(10, { component_product_id: 42, quantity: 1 }),
      ).rejects.toThrow(VendixHttpException);

      // Lo que importa: no llegó a escribirse el renglón.
      expect(items.create).not.toHaveBeenCalled();
    });
  });

  describe('create — variant guards (recetas-por-variante, paso 3)', () => {
    const baseDto = {
      product_id: 1,
      yield_quantity: 1,
      yield_unit: 'unidad',
    };

    // `create` exige store en el contexto (requireStoreId lee el ESTATICO
    // RequestContextService via ALS). Los tests de addItem/explodeBom nunca lo
    // tocan; aqui hay que forjarlo con `run`.
    const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
      Promise.resolve(
        RequestContextService.run(
          { ...makeCtx(), is_super_admin: false, is_owner: true },
          fn,
        ) as Promise<T>,
      );

    const errorCodeOf = async (fn: () => Promise<unknown>) => {
      try {
        await inStore(fn);
      } catch (e) {
        expect(e).toBeInstanceOf(VendixHttpException);
        return (e as VendixHttpException).errorCode;
      }
      throw new Error('se esperaba un VendixHttpException y no se lanzó');
    };

    it('rechaza con RECIPE_VARIANT_REQUIRED la receta base sobre un producto con variantes', async () => {
      const service = await buildService({
        ownRecipe: {},
        items: {},
      });

      variants.count.mockResolvedValue(2);
      recipes.create.mockClear();

      const code = await errorCodeOf(() => service.create({ ...baseDto }));
      expect(code).toBe('RECIPE_VARIANT_REQUIRED');
      expect(recipes.create).not.toHaveBeenCalled();
    });

    it('rechaza con RECIPE_VARIANT_MISMATCH la variante sobre un producto sin variantes', async () => {
      const service = await buildService({
        ownRecipe: {},
        items: {},
      });

      variants.count.mockResolvedValue(0);
      recipes.create.mockClear();

      const code = await errorCodeOf(() =>
        service.create({ ...baseDto, product_variant_id: 470 }),
      );
      expect(code).toBe('RECIPE_VARIANT_MISMATCH');
      expect(recipes.create).not.toHaveBeenCalled();
    });

    it('rechaza con RECIPE_VARIANT_MISMATCH la variante que pertenece a otro producto', async () => {
      const service = await buildService({
        ownRecipe: {},
        items: {},
      });

      variants.count.mockResolvedValue(2);
      // La variante existe pero NO es de este producto.
      variants.findFirst.mockResolvedValue(null);
      recipes.create.mockClear();

      const code = await errorCodeOf(() =>
        service.create({ ...baseDto, product_variant_id: 999 }),
      );
      expect(code).toBe('RECIPE_VARIANT_MISMATCH');
      expect(recipes.create).not.toHaveBeenCalled();
    });

    it('crea la receta con product_variant_id cuando la variante pertenece al producto', async () => {
      const service = await buildService({
        ownRecipe: {},
        items: {},
      });

      variants.count.mockResolvedValue(2);
      variants.findFirst.mockResolvedValue({ id: 470 });
      recipes.create.mockClear();

      const result = await inStore(() =>
        service.create({
          ...baseDto,
          product_variant_id: 470,
        }),
      );
      expect(recipes.create).toHaveBeenCalled();
      expect(result.product_variant_id).toBe(470);
    });

    it('crea la receta base (null) sobre un producto simple: sin regresión', async () => {
      const service = await buildService({
        ownRecipe: {},
        items: {},
      });

      variants.count.mockResolvedValue(0);
      recipes.create.mockClear();

      const result = await inStore(() => service.create({ ...baseDto }));
      expect(recipes.create).toHaveBeenCalled();
      expect(result.product_variant_id).toBeNull();
    });
  });

  describe('explodeBom — basic shape', () => {
    it('returns a leaf line for a simple recipe (no sub-recipes)', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [42] },
      });

      const lines = await service.explodeBom(10, { 10: 1 });
      expect(lines).toHaveLength(1);
      expect(lines[0].component_product_id).toBe(42);
      expect(lines[0].quantity).toBe(1); // 1 unit per 1 yield, 0% waste
    });
  });

  describe('replaceItems — reconciliación atómica BOM', () => {
    it('rechaza con RECIPE_ITEM_INVALID_QUANTITY si algún insumo tiene cantidad <= 0', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });

      await expect(
        service.replaceItems(10, [
          { component_product_id: 2, quantity: 0 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEM_INVALID_QUANTITY',
      });
    });

    it('rechaza con RECIPE_SELF_REFERENCE si algún insumo es el producto yield de la receta', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });

      await expect(
        service.replaceItems(10, [
          { component_product_id: 1, quantity: 2 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_SELF_REFERENCE',
      });
    });

    it('rechaza con RECIPE_ITEM_DUP si hay componentes duplicados en la lista', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });

      await expect(
        service.replaceItems(10, [
          { component_product_id: 2, quantity: 1 },
          { component_product_id: 2, quantity: 3 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEM_DUP',
      });
    });

    it('rechaza con RECIPE_ITEM_DUP si hay ids duplicados en la lista', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2, 3] },
      });

      await expect(
        service.replaceItems(10, [
          { id: 1, component_product_id: 2, quantity: 1 },
          { id: 1, component_product_id: 3, quantity: 3 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEM_DUP',
      });
    });

    it('rechaza con RECIPE_COMPONENT_NOT_FOUND si un componente no pertenece a la tienda', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });
      products.findFirst.mockResolvedValueOnce(null); // not found

      await expect(
        service.replaceItems(10, [
          { component_product_id: 999, quantity: 2 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_COMPONENT_NOT_FOUND',
      });
    });

    it('rechaza con RECIPE_COMPONENT_HAS_VARIANTS si un componente tiene variantes', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [] },
      });
      variants.count.mockResolvedValueOnce(2);

      await expect(
        service.replaceItems(10, [
          { component_product_id: 2, quantity: 2 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_COMPONENT_HAS_VARIANTS',
      });
    });

    it('rechaza con RECIPE_CYCLE_DETECTED si agregar un componente cierra un ciclo', async () => {
      // Recipe A (yield 1, id 10) y Recipe B (yield 2, id 20)
      // B ya tiene A como componente (2 -> 1).
      // Intentar que A tenga B como componente (1 -> 2) cerraría el ciclo 1 -> 2 -> 1.
      const service = await buildService({
        ownRecipe: { 1: 10, 2: 20 },
        items: { 10: [], 20: [1] },
      });

      await expect(
        service.replaceItems(10, [
          { component_product_id: 2, quantity: 1 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_CYCLE_DETECTED',
      });
    });

    it('rechaza con RECIPE_ITEM_NOT_FOUND si se pasa un item.id que no pertenece a la receta', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] }, // has item with id 1
      });

      await expect(
        service.replaceItems(10, [
          { id: 999, component_product_id: 2, quantity: 1 },
        ]),
      ).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEM_NOT_FOUND',
      });
    });

    it('sincroniza atómicamente: borra insumos removidos, actualiza existentes in-place y crea nuevos en una transacción', async () => {
      // Receta 10 tiene inicialmente dos insumos: id 1 (comp 2) e id 2 (comp 3)
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2, 3] },
      });

      // Se remueve id 2 (comp 3), se actualiza id 1 (cambia componente a 4 y cantidad a 2.5), y se agrega nuevo comp 5
      const payload = [
        {
          id: 1,
          component_product_id: 4,
          quantity: 2.5,
          waste_percent: 10,
          waste_mode: 'percent' as const,
          is_optional: true,
        },
        {
          component_product_id: 5,
          quantity: 1,
          waste_mode: 'absolute' as const,
          waste_absolute: 0.2,
        },
      ];

      items.deleteMany.mockClear();
      items.update.mockClear();
      items.create.mockClear();
      recipes.update.mockClear();

      const result = await service.replaceItems(10, payload);

      // 1. Borra los omitidos (id 2)
      expect(items.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [2] }, recipe_id: 10 },
      });

      // 2. Actualiza existentes in-place (id 1 recibe component_product_id 4)
      expect(items.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1 },
          data: expect.objectContaining({
            component_product_id: 4,
            quantity: expect.anything(),
            waste_percent: expect.anything(),
            waste_mode: 'percent',
            is_optional: true,
          }),
        }),
      );

      // 3. Crea nuevos insumos (comp 5)
      expect(items.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            recipe_id: 10,
            component_product_id: 5,
            waste_mode: 'absolute',
            is_optional: false,
          }),
        }),
      );

      // 4. Actualiza updated_at de la receta
      expect(recipes.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { updated_at: expect.any(Date) },
      });

      expect(result).toMatchObject({ id: 10 });
      expect(Array.isArray(result.items)).toBe(true);
    });

    it('PUT sin `notes` conserva la anotación existente (cliente viejo)', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      items.update.mockClear();

      await service.replaceItems(10, [
        { id: 1, component_product_id: 2, quantity: 1 },
      ]);

      expect(items.update).toHaveBeenCalledTimes(1);
      expect(items.update.mock.calls[0][0].data).not.toHaveProperty('notes');
    });

    it('PUT con `notes: null` explícito borra la anotación', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      items.update.mockClear();

      await service.replaceItems(10, [
        { id: 1, component_product_id: 2, quantity: 1, notes: null },
      ]);

      expect(items.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1 },
          data: expect.objectContaining({ notes: null }),
        }),
      );
    });

    /**
     * QUI-1054 — una receta ACTIVA con 0 insumos vende sin descontar nada: la
     * resolución por variante encuentra la receta exacta (existe, así que no
     * cae a la base) y el BOM vacío no consume inventario ni costo. El
     * formulario ya exige un insumo; el camino por API (`items: []`) se cierra
     * acá.
     */
    it('rechaza con RECIPE_ITEMS_REQUIRED vaciar una receta ACTIVA', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      items.deleteMany.mockClear();

      await expect(service.replaceItems(10, [])).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEMS_REQUIRED',
      });

      // Lo que importa: la receta quedó intacta, sin borrar sus insumos.
      expect(items.deleteMany).not.toHaveBeenCalled();
    });

    it('permite vaciar una receta INACTIVA (se está editando sin vender)', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      const original = recipes.findFirst.getMockImplementation();
      recipes.findFirst.mockImplementation((args: any) => {
        const result = original?.(args);
        if (args?.where?.id !== undefined) {
          return Promise.resolve({ ...(result as any), is_active: false });
        }
        return result as any;
      });
      items.deleteMany.mockClear();

      await service.replaceItems(10, []);

      expect(items.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: [1] }, recipe_id: 10 },
      });
    });
  });

  describe('removeItem — no dejar activa una receta sin insumos (QUI-1054)', () => {
    it('rechaza con RECIPE_ITEMS_REQUIRED borrar el último insumo de una receta activa', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      items.findFirst.mockResolvedValue({
        id: 1,
        recipe_id: 10,
        component_product_id: 2,
      });
      items.delete.mockClear();

      await expect(service.removeItem(10, 1)).rejects.toMatchObject({
        errorCode: 'RECIPE_ITEMS_REQUIRED',
      });
      expect(items.delete).not.toHaveBeenCalled();
    });

    it('borra el insumo cuando la receta conserva otros', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2, 3] },
      });
      items.findFirst.mockResolvedValue({
        id: 1,
        recipe_id: 10,
        component_product_id: 2,
      });
      items.delete.mockClear();

      await expect(service.removeItem(10, 1)).resolves.toEqual({
        deleted: true,
      });
      expect(items.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });

    it('borra el último insumo si la receta está INACTIVA', async () => {
      const service = await buildService({
        ownRecipe: { 1: 10 },
        items: { 10: [2] },
      });
      const original = recipes.findFirst.getMockImplementation();
      recipes.findFirst.mockImplementation((args: any) => {
        const result = original?.(args);
        if (args?.where?.id !== undefined) {
          return Promise.resolve({ ...(result as any), is_active: false });
        }
        return result as any;
      });
      items.findFirst.mockResolvedValue({
        id: 1,
        recipe_id: 10,
        component_product_id: 2,
      });
      items.delete.mockClear();

      await expect(service.removeItem(10, 1)).resolves.toEqual({
        deleted: true,
      });
      expect(items.delete).toHaveBeenCalledWith({ where: { id: 1 } });
    });
  });
});

/**
 * Recetas-por-variante — resolución DETERMINISTA.
 *
 * La migración `20260908000000_recipes_por_variante` quitó el `@unique` de
 * `recipes.product_id`: un producto ahora puede tener la receta BASE
 * (`product_variant_id IS NULL`) más una por variante. Todo `findFirst` que
 * buscaba "la receta del producto" sin `orderBy` quedó no determinista — el
 * orden lo decide Postgres.
 *
 * Estos tests fijan el criterio acordado: **base primero**, y si el plato sólo
 * tiene recetas por variante, la de menor `product_variant_id`. El mock de
 * Prisma preserva el orden de inserción del arreglo de filas, y los casos
 * colocan a propósito la fila "equivocada" primero: si se revierte el arreglo
 * (se quita el `orderBy` / el `product_variant_id: null`), el `findFirst`
 * devuelve esa primera fila y el test falla.
 */
describe('RecipesService — resolución determinista de receta (recetas-por-variante)', () => {
  const STORE_ID = 100;

  type FakeRecipeRow = {
    id: number;
    product_id: number;
    product_variant_id: number | null;
    is_active: boolean;
    yield_quantity?: number;
    waste_percent?: number;
    items?: Array<{
      component_product_id: number;
      quantity: number;
      waste_percent: number;
      /** QUI-990 — flag of the component product (`products.is_batch_produced`). */
      is_batch_produced?: boolean;
    }>;
  };

  /** Réplica mínima del `where` que usa el servicio sobre `recipes`. */
  const matchesWhere = (row: FakeRecipeRow, where: any): boolean => {
    if (!where) return true;
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.product_id !== undefined && row.product_id !== where.product_id) {
      return false;
    }
    if (where.is_active !== undefined && row.is_active !== where.is_active) {
      return false;
    }
    if (where.product_variant_id !== undefined) {
      const cond = where.product_variant_id;
      if (cond === null) return row.product_variant_id === null;
      if (typeof cond === 'object' && cond !== null && 'not' in cond) {
        if (cond.not === null) return row.product_variant_id !== null;
      }
      return row.product_variant_id === cond;
    }
    return true;
  };

  /** Réplica mínima del `orderBy` de Prisma, incluido `nulls: 'first' | 'last'`. */
  const applyOrderBy = (
    rows: FakeRecipeRow[],
    orderBy: any,
  ): FakeRecipeRow[] => {
    if (!orderBy) return rows;
    const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...rows].sort((a: any, b: any) => {
      for (const clause of clauses) {
        for (const [field, dirRaw] of Object.entries<any>(clause)) {
          const spec =
            typeof dirRaw === 'string'
              ? { sort: dirRaw, nulls: undefined }
              : dirRaw;
          const nullsFirst = spec.nulls === 'first';
          const norm = (v: any) =>
            v === null || v === undefined
              ? nullsFirst
                ? -Infinity
                : Infinity
              : v;
          const av = norm(a[field]);
          const bv = norm(b[field]);
          const cmp = av < bv ? -1 : av > bv ? 1 : 0;
          if (cmp !== 0) return spec.sort === 'desc' ? -cmp : cmp;
        }
      }
      return 0;
    });
  };

  const hydrate = (row: FakeRecipeRow) => ({
    ...row,
    yield_quantity: row.yield_quantity ?? 1,
    waste_percent: row.waste_percent ?? 0,
    items: (row.items ?? []).map((it, i) => ({
      id: i + 1,
      ...it,
      is_optional: false,
      component_product: {
        id: it.component_product_id,
        is_batch_produced: it.is_batch_produced ?? false,
      },
    })),
  });

  const buildService = async (rows: FakeRecipeRow[]) => {
    const recipes = {
      findFirst: jest.fn(({ where, orderBy }: any = {}) => {
        const matched = rows.filter((r) => matchesWhere(r, where));
        const ordered = applyOrderBy(matched, orderBy);
        return Promise.resolve(ordered.length > 0 ? hydrate(ordered[0]) : null);
      }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    const recipe_items = {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn(({ where }: any = {}) => {
        const row = rows.find((r) => r.id === where?.recipe_id);
        return Promise.resolve(
          (row?.items ?? []).map((it) => ({
            component_product_id: it.component_product_id,
          })),
        );
      }),
      create: jest.fn().mockImplementation(({ data }: any) => ({
        id: 1,
        ...data,
      })),
    };
    const prisma = {
      recipes,
      recipe_items,
      products: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve({ id: where.id, store_id: STORE_ID }),
        ),
      },
      product_variants: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: S3Service, useValue: { signUrl: jest.fn(async (k: string) => k) } },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: RequestContextService,
          useValue: {
            getContext: jest.fn().mockReturnValue({
              store_id: STORE_ID,
              is_super_admin: false,
              is_owner: true,
            }),
            getOrganizationId: jest.fn().mockReturnValue(STORE_ID),
          },
        },
      ],
    }).compile();

    return {
      service: mod.get(RecipesService),
      recipes,
      recipe_items,
    };
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('findByProduct sin variante (D3)', () => {
    it('devuelve la receta BASE aunque Postgres liste primero la de una variante', async () => {
      const { service } = await buildService([
        // El orden simula el orden ARBITRARIO en que puede llegar el heap:
        // la base NO es la primera fila.
        { id: 20, product_id: 1, product_variant_id: 470, is_active: true },
        { id: 30, product_id: 1, product_variant_id: 471, is_active: true },
        { id: 10, product_id: 1, product_variant_id: null, is_active: true },
      ]);

      const recipe = await service.findByProduct(1);

      expect(recipe.id).toBe(10);
      expect(recipe.product_variant_id).toBeNull();
    });

    it('sin receta base cae en la variante de MENOR id, no en la primera fila', async () => {
      const { service } = await buildService([
        { id: 30, product_id: 1, product_variant_id: 471, is_active: true },
        { id: 20, product_id: 1, product_variant_id: 470, is_active: true },
      ]);

      const recipe = await service.findByProduct(1);

      expect(recipe.id).toBe(20);
      expect(recipe.product_variant_id).toBe(470);
    });

    it('ignora la receta base INACTIVA y devuelve la variante activa', async () => {
      const { service } = await buildService([
        { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        { id: 20, product_id: 1, product_variant_id: 470, is_active: true },
      ]);

      const recipe = await service.findByProduct(1);

      expect(recipe.id).toBe(20);
    });

    it('lanza RECIPE_NOT_FOUND cuando ninguna receta del producto esta activa', async () => {
      const { service } = await buildService([
        { id: 10, product_id: 1, product_variant_id: null, is_active: false },
      ]);

      await expect(service.findByProduct(1)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
    });

    it('con variante sigue resolviendo par exacto y luego base (sin regresion)', async () => {
      const { service } = await buildService([
        { id: 10, product_id: 1, product_variant_id: null, is_active: true },
        { id: 20, product_id: 1, product_variant_id: 470, is_active: true },
      ]);

      await expect(service.findByProduct(1, 470)).resolves.toMatchObject({
        id: 20,
      });
      // La variante 471 no tiene receta propia: cae a la BASE.
      await expect(service.findByProduct(1, 471)).resolves.toMatchObject({
        id: 10,
      });
    });
  });

  describe('sub-receta = receta BASE del insumo (D4)', () => {
    it('explodeBom explota la BASE del componente, no la receta de una variante', async () => {
      // Receta raiz 10 (producto 1) consume el producto 2.
      // El producto 2 tiene DOS recetas activas y la de la variante esta
      // listada primero: sin `product_variant_id: null` el `findFirst`
      // engancharia la 21 y la explosion emitiria el insumo 99.
      const { service } = await buildService([
        {
          id: 10,
          product_id: 1,
          product_variant_id: null,
          is_active: true,
          items: [{ component_product_id: 2, quantity: 1, waste_percent: 0 }],
        },
        {
          id: 21,
          product_id: 2,
          product_variant_id: 471,
          is_active: true,
          items: [{ component_product_id: 99, quantity: 1, waste_percent: 0 }],
        },
        {
          id: 20,
          product_id: 2,
          product_variant_id: null,
          is_active: true,
          items: [{ component_product_id: 42, quantity: 1, waste_percent: 0 }],
        },
      ]);

      const lines = await service.explodeBom(10, { 10: 1 });

      expect(lines).toHaveLength(1);
      expect(lines[0].component_product_id).toBe(42);
      expect(lines.map((l) => l.component_product_id)).not.toContain(99);
    });

    describe('QUI-990 — stopAtBatchProduced', () => {
      // Torta (receta 10) usa 1 Bizcocho (producto 2, de lote, receta base 20)
      // y 50 de crema (producto 5, sin receta). El Bizcocho usa 200 de harina (42).
      const rows = (batch: boolean): any[] => [
        {
          id: 10,
          product_id: 1,
          product_variant_id: null,
          is_active: true,
          items: [
            { component_product_id: 2, quantity: 1, waste_percent: 0, is_batch_produced: batch },
            { component_product_id: 5, quantity: 50, waste_percent: 0 },
          ],
        },
        {
          id: 20,
          product_id: 2,
          product_variant_id: null,
          is_active: true,
          items: [{ component_product_id: 42, quantity: 200, waste_percent: 0 }],
        },
      ];

      it('sin la opcion explota el insumo de lote igual que siempre (formulas y vistas previas no cambian)', async () => {
        const { service } = await buildService(rows(true));
        const lines = await service.explodeBom(10, { 10: 1 });
        expect(lines.map((l) => [l.component_product_id, l.quantity])).toEqual([
          [42, 200],
          [5, 50],
        ]);
        expect(lines.every((l) => l.batch_recipe_id === undefined)).toBe(true);
      });

      it('con la opcion deja el producto de lote como hoja marcada con su receta base', async () => {
        const { service } = await buildService(rows(true));
        const lines = await service.explodeBom(10, { 10: 1 }, undefined, {
          stopAtBatchProduced: true,
        });
        expect(lines.map((l) => [l.component_product_id, l.quantity, l.batch_recipe_id])).toEqual([
          [2, 1, 20],
          [5, 50, undefined],
        ]);
      });

      it('con la opcion, una preparacion que NO es de lote se sigue explotando', async () => {
        const { service } = await buildService(rows(false));
        const lines = await service.explodeBom(10, { 10: 1 }, undefined, {
          stopAtBatchProduced: true,
        });
        expect(lines.map((l) => [l.component_product_id, l.quantity])).toEqual([
          [42, 200],
          [5, 50],
        ]);
      });
    });

    it('el anticiclos camina la BASE del insumo y detecta el ciclo que ella cierra', async () => {
      // Producto 2: receta de variante 21 (vacia, listada PRIMERO) + receta
      // BASE 20 que consume el producto 1. Agregar el producto 2 como insumo
      // de la receta 10 (cuyo yield es el producto 1) cierra 1 -> 2 -> 1.
      // Si el recorrido toma la receta 21 (sin el filtro de base) no ve el
      // ciclo y deja pasar el renglon.
      const { service, recipe_items } = await buildService([
        {
          id: 10,
          product_id: 1,
          product_variant_id: null,
          is_active: true,
          items: [],
        },
        {
          id: 21,
          product_id: 2,
          product_variant_id: 471,
          is_active: true,
          items: [],
        },
        {
          id: 20,
          product_id: 2,
          product_variant_id: null,
          is_active: true,
          items: [{ component_product_id: 1, quantity: 1, waste_percent: 0 }],
        },
      ]);

      await expect(
        service.addItem(10, { component_product_id: 2, quantity: 1 }),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(recipe_items.create).not.toHaveBeenCalled();
    });
  });
});

/**
 * PLAN-recetas-kds-ciclo-completo, paso 1 — vigencia + ciclo completo.
 *
 * "Receta vigente" = una sola fila con `is_active=true` por par
 * (product_id, product_variant_id). Estos tests fijan:
 *  - `create` responde 409 con contexto accionable (`existing_recipe_id` +
 *    `is_active`) en vez de un duplicado fantasma — la unicidad TOTAL por par
 *    vive en DB (`recipes_product_base_uq` / `recipes_product_variant_uq`,
 *    que cubren inactivas), así que crear una segunda fila no es opción: la
 *    salida es reactivar.
 *  - `findByProduct` filtra activas en TODAS las ramas, incluida la exacta
 *    por variante.
 *  - `restore` sigue bloqueado por ítems inválidos y `hardDelete` exige no
 *    tener tickets ni producciones abiertas.
 */
describe('RecipesService — vigencia + ciclo completo (recetas-kds paso 1)', () => {
  const STORE_ID = 100;

  type VigenciaRow = {
    id: number;
    product_id: number;
    product_variant_id: number | null;
    is_active: boolean;
  };

  type TicketItemRow = {
    id: number;
    kitchen_ticket_id: number;
    product_id: number;
    product_variant_id: number | null;
    ticket_status: string;
  };

  type ProdOrderRow = { id: number; recipe_id: number; status: string };

  const matchesRecipeWhere = (row: VigenciaRow, where: any): boolean => {
    if (!where) return true;
    if (where.id !== undefined && row.id !== where.id) return false;
    if (
      where.product_id !== undefined &&
      row.product_id !== where.product_id
    ) {
      return false;
    }
    if (where.is_active !== undefined && row.is_active !== where.is_active) {
      return false;
    }
    if (where.product_variant_id !== undefined) {
      if (where.product_variant_id === null) {
        if (row.product_variant_id !== null) return false;
      } else if (row.product_variant_id !== where.product_variant_id) {
        return false;
      }
    }
    return true;
  };

  const buildVigenciaService = async (opts: {
    recipes: VigenciaRow[];
    ticketItems?: TicketItemRow[];
    prodOrders?: ProdOrderRow[];
    variantCount?: number;
    itemQuantities?: Array<number | null>;
  }) => {
    const rows = opts.recipes.map((r) => ({ ...r }));
    const ticketItems = opts.ticketItems ?? [];
    const prodOrders = opts.prodOrders ?? [];

    const recipes = {
      // El mock ignora `select`/`include` y devuelve la fila completa: al
      // servicio solo le importan `id` + `is_active` (+ escalares en findOne).
      findFirst: jest.fn(({ where }: any = {}) => {
        const found = rows.find((r) => matchesRecipeWhere(r, where));
        if (!found) return Promise.resolve(null);
        return Promise.resolve({
          ...found,
          product: { id: found.product_id },
          items: [],
        });
      }),
      create: jest.fn(({ data }: any) =>
        Promise.resolve({ id: 999, ...data }),
      ),
      update: jest.fn(({ where, data }: any) =>
        Promise.resolve({ id: where.id, ...data }),
      ),
      delete: jest.fn(({ where }: any) => {
        const idx = rows.findIndex((r) => r.id === where.id);
        const [removed] = idx >= 0 ? rows.splice(idx, 1) : [null];
        return Promise.resolve(removed ?? { id: where.id });
      }),
    };
    const kitchen_ticket_items = {
      findFirst: jest.fn(({ where }: any = {}) => {
        const statuses: string[] | undefined =
          where?.kitchen_ticket?.status?.in;
        const found = ticketItems.find((t) => {
          if (
            where?.product_id !== undefined &&
            t.product_id !== where.product_id
          ) {
            return false;
          }
          if (
            where?.product_variant_id !== undefined &&
            t.product_variant_id !== where.product_variant_id
          ) {
            return false;
          }
          if (statuses && !statuses.includes(t.ticket_status)) return false;
          return true;
        });
        return Promise.resolve(
          found
            ? { id: found.id, kitchen_ticket_id: found.kitchen_ticket_id }
            : null,
        );
      }),
    };
    const production_orders = {
      findFirst: jest.fn(({ where }: any = {}) => {
        const statuses: string[] | undefined = where?.status?.in;
        const found = prodOrders.find((o) => {
          if (where?.recipe_id !== undefined && o.recipe_id !== where.recipe_id)
            return false;
          if (statuses && !statuses.includes(o.status)) return false;
          return true;
        });
        return Promise.resolve(
          found ? { id: found.id, status: found.status } : null,
        );
      }),
    };
    const prisma = {
      recipes,
      recipe_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue(
          (opts.itemQuantities ?? [1]).map((q, i) => ({
            id: i + 1,
            component_product_id: 900 + i,
            quantity: q,
          })),
        ),
      },
      products: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve({ id: where.id, store_id: STORE_ID }),
        ),
      },
      product_variants: {
        count: jest.fn().mockResolvedValue(opts.variantCount ?? 0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      kitchen_ticket_items,
      production_orders,
    };

    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: S3Service, useValue: { signUrl: jest.fn(async (k: string) => k) } },
        { provide: StorePrismaService, useValue: prisma },
        {
          provide: RequestContextService,
          useValue: {
            getContext: jest.fn().mockReturnValue({
              store_id: STORE_ID,
              is_super_admin: false,
              is_owner: true,
            }),
            getOrganizationId: jest.fn().mockReturnValue(STORE_ID),
          },
        },
      ],
    }).compile();

    return {
      service: mod.get(RecipesService),
      recipes,
      kitchen_ticket_items,
      production_orders,
    };
  };

  const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
    Promise.resolve(
      RequestContextService.run(
        {
          store_id: STORE_ID,
          is_super_admin: false,
          is_owner: true,
        },
        fn,
      ) as Promise<T>,
    );

  const catchVendix = async (fn: () => Promise<unknown>) => {
    try {
      await inStore(fn);
    } catch (e) {
      expect(e).toBeInstanceOf(VendixHttpException);
      return e as VendixHttpException;
    }
    throw new Error('se esperaba un VendixHttpException y no se lanzó');
  };

  const detailsOf = (e: VendixHttpException): any =>
    (e.getResponse() as { details?: any }).details ?? {};

  describe('create — 409 accionable (reactivar en vez de callejón)', () => {
    const baseDto = {
      product_id: 1,
      yield_quantity: 1,
      yield_unit: 'unidad',
    };

    it('con duplicada INACTIVA responde RECIPE_DUP_PRODUCT con existing_recipe_id + is_active:false', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
      });
      recipes.create.mockClear();

      const err = await catchVendix(() => service.create({ ...baseDto }));
      expect(err.errorCode).toBe('RECIPE_DUP_PRODUCT');
      expect(detailsOf(err)).toMatchObject({
        existing_recipe_id: 10,
        is_active: false,
      });
      expect(recipes.create).not.toHaveBeenCalled();
    });

    it('con duplicada ACTIVA responde RECIPE_DUP_PRODUCT con is_active:true', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 11, product_id: 1, product_variant_id: null, is_active: true },
        ],
      });
      recipes.create.mockClear();

      const err = await catchVendix(() => service.create({ ...baseDto }));
      expect(err.errorCode).toBe('RECIPE_DUP_PRODUCT');
      expect(detailsOf(err)).toMatchObject({
        existing_recipe_id: 11,
        is_active: true,
      });
      expect(recipes.create).not.toHaveBeenCalled();
    });
  });

  describe('findByProduct — solo vigentes en todas las ramas', () => {
    it('con variante ignora la exacta INACTIVA y cae a la base ACTIVA', async () => {
      const { service } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: true },
          { id: 20, product_id: 1, product_variant_id: 470, is_active: false },
        ],
      });

      const recipe = await service.findByProduct(1, 470);
      expect(recipe.id).toBe(10);
    });

    it('con variante devuelve la exacta ACTIVA sin caer a la base', async () => {
      const { service } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: true },
          { id: 20, product_id: 1, product_variant_id: 470, is_active: true },
        ],
      });

      const recipe = await service.findByProduct(1, 470);
      expect(recipe.id).toBe(20);
    });

    it('con variante lanza RECIPE_NOT_FOUND si solo hay inactivas', async () => {
      const { service } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
          { id: 20, product_id: 1, product_variant_id: 470, is_active: false },
        ],
      });

      const err = await catchVendix(() => service.findByProduct(1, 470));
      expect(err.errorCode).toBe('RECIPE_NOT_FOUND');
    });
  });

  describe('restore — bloqueado por ítems inválidos, liberado en caso contrario', () => {
    it('reactiva cuando todos los ítems tienen cantidad válida', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        itemQuantities: [1, 2.5],
      });

      const result = await inStore(() => service.restore(10));
      expect(recipes.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { is_active: true, status: 'active', updated_at: expect.any(Date) },
      });
      expect(result.is_active).toBe(true);
    });

    it('softDelete deja is_active=false y status=archived coherentes', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: true },
        ],
        itemQuantities: [1],
      });

      await inStore(() => service.softDelete(10));
      expect(recipes.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { is_active: false, status: 'archived', updated_at: expect.any(Date) },
      });
    });

    it('update(is_active=false/true) sincroniza status con is_active', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: true },
        ],
        itemQuantities: [1],
      });

      await inStore(() => service.update(10, { is_active: false }));
      expect(recipes.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { is_active: false, status: 'archived', updated_at: expect.any(Date) },
      });

      recipes.update.mockClear();
      await inStore(() => service.update(10, { is_active: true }));
      expect(recipes.update).toHaveBeenCalledWith({
        where: { id: 10 },
        data: { is_active: true, status: 'active', updated_at: expect.any(Date) },
      });
    });

    it('create sincroniza status con is_active (active por defecto, archived si is_active=false)', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [],
        itemQuantities: [],
      });

      await inStore(() =>
        service.create({
          product_id: 1,
          yield_quantity: 1,
          yield_unit: 'und',
          is_active: false,
        } as any),
      );
      expect(recipes.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          is_active: false,
          status: 'archived',
        }),
      });

      recipes.create.mockClear();
      await inStore(() =>
        service.create({
          product_id: 1,
          yield_quantity: 1,
          yield_unit: 'und',
        } as any),
      );
      expect(recipes.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          is_active: true,
          status: 'active',
        }),
      });
    });

    it('responde RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS si un ítem tiene cantidad 0', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        itemQuantities: [1, 0],
      });

      const err = await catchVendix(() => service.restore(10));
      expect(err.errorCode).toBe(
        'RECIPE_ACTIVATION_BLOCKED_INVALID_ITEMS',
      );
      expect(recipes.update).not.toHaveBeenCalled();
    });

    it('responde RECIPE_ITEMS_REQUIRED al reactivar una receta sin insumos (QUI-1054)', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        itemQuantities: [],
      });

      const err = await catchVendix(() => service.restore(10));
      expect(err.errorCode).toBe('RECIPE_ITEMS_REQUIRED');
      expect(recipes.update).not.toHaveBeenCalled();
    });
  });

  describe('hardDelete — guardas + borrado físico', () => {
    it('bloquea con RECIPE_HAS_OPEN_TICKETS si hay ticket abierto sobre el par', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        ticketItems: [
          {
            id: 5,
            kitchen_ticket_id: 77,
            product_id: 1,
            product_variant_id: null,
            ticket_status: 'in_preparation',
          },
        ],
      });

      const err = await catchVendix(() => service.hardDelete(10));
      expect(err.errorCode).toBe('RECIPE_HAS_OPEN_TICKETS');
      expect(detailsOf(err)).toMatchObject({
        recipe_id: 10,
        blocker: 'kitchen_ticket',
        open_ticket_id: 77,
      });
      expect(recipes.delete).not.toHaveBeenCalled();
    });

    it('NO bloquea la receta de una variante por un ticket abierto de OTRA variante', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 20, product_id: 1, product_variant_id: 470, is_active: false },
        ],
        ticketItems: [
          {
            id: 6,
            kitchen_ticket_id: 78,
            product_id: 1,
            product_variant_id: 471,
            ticket_status: 'pending',
          },
        ],
      });

      const result = await inStore(() => service.hardDelete(20));
      expect(result).toMatchObject({ deleted: true });
      expect(recipes.delete).toHaveBeenCalledWith({ where: { id: 20 } });
    });

    it('ignora tickets terminales (delivered/cancelled): sí borra', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        ticketItems: [
          {
            id: 7,
            kitchen_ticket_id: 79,
            product_id: 1,
            product_variant_id: null,
            ticket_status: 'delivered',
          },
        ],
      });

      const result = await inStore(() => service.hardDelete(10));
      expect(result).toMatchObject({ deleted: true });
      expect(recipes.delete).toHaveBeenCalledWith({ where: { id: 10 } });
    });

    it('bloquea con RECIPE_HAS_OPEN_TICKETS si hay producción abierta sobre la receta', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        prodOrders: [{ id: 33, recipe_id: 10, status: 'in_progress' }],
      });

      const err = await catchVendix(() => service.hardDelete(10));
      expect(err.errorCode).toBe('RECIPE_HAS_OPEN_TICKETS');
      expect(detailsOf(err)).toMatchObject({
        recipe_id: 10,
        blocker: 'production_order',
        open_production_order_id: 33,
      });
      expect(recipes.delete).not.toHaveBeenCalled();
    });

    it('borra físicamente cuando no hay bloqueadores', async () => {
      const { service, recipes } = await buildVigenciaService({
        recipes: [
          { id: 10, product_id: 1, product_variant_id: null, is_active: false },
        ],
        prodOrders: [{ id: 34, recipe_id: 10, status: 'completed' }],
      });

      const result = await inStore(() => service.hardDelete(10));
      expect(result).toMatchObject({ deleted: true });
      expect(recipes.delete).toHaveBeenCalledWith({ where: { id: 10 } });
    });
  });
});

describe('RecipesService — firma de imágenes (recipe-profile-ui)', () => {
  const signUrl = jest.fn(async (key?: string | null) =>
    key ? `https://signed.test/${key}` : undefined,
  );

  const build = async (prisma: any) => {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: S3Service, useValue: { signUrl } },
      ],
    }).compile();
    return mod.get(RecipesService);
  };

  beforeEach(() => {
    signUrl.mockClear();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, is_owner: true, roles: [] } as any);
    jest.spyOn(RequestContextService, 'getRoles').mockReturnValue([]);
  });

  afterEach(() => jest.restoreAllMocks());

  it('findAll devuelve la foto del producto firmada, no la key de S3', async () => {
    const service = await build({
      recipes: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            product: { id: 10, product_images: [{ id: 5, image_url: 'store/1/dish.jpg' }] },
          },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
    });

    const res = await service.findAll({ page: 1, limit: 10 } as any);

    expect(res.data[0].product.product_images[0].image_url).toBe(
      'https://signed.test/store/1/dish.jpg',
    );
  });

  it('findOne firma producto, variante (objeto único) y componentes', async () => {
    const service = await build({
      recipes: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          product: { product_images: [{ image_url: 'p.jpg' }] },
          product_variant: { id: 3, product_images: { image_url: 'v.jpg' } },
          items: [
            { component_product: { product_images: [{ image_url: 'c.jpg' }] } },
          ],
        }),
      },
    });

    const res: any = await service.findOne(1);

    expect(res.product.product_images[0].image_url).toBe('https://signed.test/p.jpg');
    expect(res.product_variant.product_images.image_url).toBe('https://signed.test/v.jpg');
    expect(res.items[0].component_product.product_images[0].image_url).toBe(
      'https://signed.test/c.jpg',
    );
  });

  it('findByProduct firma las fotos de los componentes', async () => {
    const service = await build({
      recipes: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          items: [
            { component_product: { product_images: [{ image_url: 'c.jpg' }] } },
          ],
        }),
      },
    });

    const res: any = await service.findByProduct(10);

    expect(res.items[0].component_product.product_images[0].image_url).toBe(
      'https://signed.test/c.jpg',
    );
  });
});

describe('RecipesService — getStats (tarjetas de la lista)', () => {
  const buildStatsService = async (counts: {
    total: number;
    active: number;
    items: number;
  }) => {
    const prisma = {
      recipes: {
        count: jest.fn().mockImplementation((args?: any) =>
          Promise.resolve(
            args?.where?.is_active === true ? counts.active : counts.total,
          ),
        ),
      },
      recipe_items: { count: jest.fn().mockResolvedValue(counts.items) },
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: S3Service, useValue: {} },
      ],
    }).compile();
    return { service: module.get(RecipesService), prisma };
  };

  afterEach(() => jest.restoreAllMocks());

  it('cuenta todas las recetas de la tienda, no solo una página', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      is_super_admin: false,
      is_owner: true,
    } as RequestContext);
    const { service, prisma } = await buildStatsService({
      total: 20,
      active: 16,
      items: 64,
    });

    await expect(service.getStats()).resolves.toEqual({
      total: 20,
      active: 16,
      inactive: 4,
      total_items: 64,
    });
    // Sin skip/take: el conteo no depende de la paginación de la tabla.
    expect(prisma.recipes.count).toHaveBeenCalledWith();
    expect(prisma.recipes.count).toHaveBeenCalledWith({
      where: { is_active: true },
    });
  });

  it('exige contexto de tienda', async () => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue(undefined as unknown as RequestContext);
    const { service } = await buildStatsService({
      total: 0,
      active: 0,
      items: 0,
    });

    await expect(service.getStats()).rejects.toBeInstanceOf(
      VendixHttpException,
    );
  });
});

describe('RecipesService — component_product state & stock_uom (QUI-1296)', () => {
  it('findOne selecciona state, stock_uom_id y stock_uom en component_product', async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: 1,
      items: [
        {
          id: 10,
          component_product_id: 20,
          component_product: {
            id: 20,
            name: 'Queso cheddar',
            state: 'archived',
            stock_unit: null,
            stock_uom_id: 1,
            stock_uom: { id: 1, code: 'g', name: 'Gramo' },
            product_images: [],
          },
        },
      ],
    });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        {
          provide: StorePrismaService,
          useValue: { recipes: { findFirst } },
        },
        {
          provide: S3Service,
          useValue: { getPresignedUrl: jest.fn(async (k: string) => k) },
        },
      ],
    }).compile();

    const service = module.get(RecipesService);
    const res: any = await service.findOne(1);

    const selectArg =
      findFirst.mock.calls[0][0].include.items.include.component_product.select;
    expect(selectArg.state).toBe(true);
    expect(selectArg.stock_uom_id).toBe(true);
    expect(selectArg.stock_uom).toEqual({
      select: { id: true, code: true, name: true },
    });
    expect(res.items[0].component_product.state).toBe('archived');
    expect(res.items[0].component_product.stock_uom.code).toBe('g');
  });
});

/** `create_recipes`: la receta y sus insumos se guardan juntos o no se guardan. */
describe('RecipesService.createWithItems', () => {
  const build = () => {
    const prisma = {
      products: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.id === 404 ? null : { id: where.id, store_id: 100 },
        ),
      },
      product_variants: { count: jest.fn(async () => 0) },
      recipes: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })),
      },
      recipe_items: { findMany: jest.fn(async () => []) },
    };
    return { prisma, service: new RecipesService(prisma as any, {} as any) };
  };
  const dto = { product_id: 1, yield_quantity: 1, yield_unit: 'porción' };

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 100 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('escribe cabecera e insumos en una sola operación', async () => {
    const { prisma, service } = build();
    await service.createWithItems(dto, [
      { component_product_id: 10, quantity: 150, waste_percent: 5 },
      { component_product_id: 11, quantity: 1 },
    ]);
    expect(prisma.recipes.create).toHaveBeenCalledTimes(1);
    const { data } = prisma.recipes.create.mock.calls[0][0];
    expect(data).toMatchObject({ store_id: 100, product_id: 1, is_active: true });
    expect(
      data.items.create.map((row: any) => [
        row.component_product_id,
        Number(row.quantity),
        Number(row.waste_percent),
      ]),
    ).toEqual([
      [10, 150, 5],
      [11, 1, 0],
    ]);
  });

  it.each([
    ['sin insumos', []],
    ['insumo repetido', [10, 10]],
    ['insumo de otra tienda', [10, 404]],
    ['el mismo plato', [1]],
  ])('%s: no escribe nada', async (_name, ids) => {
    const { prisma, service } = build();
    await expect(
      service.createWithItems(
        dto,
        ids.map((id) => ({ component_product_id: id, quantity: 1 })),
      ),
    ).rejects.toThrow(VendixHttpException);
    expect(prisma.recipes.create).not.toHaveBeenCalled();
  });
});

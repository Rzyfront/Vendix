/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { RequestContextService } from '@common/context/request-context.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { MenuSectionsService } from '../../menus/menu-sections.service';
import { RecipesService } from '../../recipes/recipes.service';
import { ServicePlansService } from '../../reservations/service-plans/service-plans.service';
import { ImportWorld, type WorldCut, type WorldSheet, type WorldStore } from '../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import { ImportRunControlService } from '../runs/import-run-control.service';
import { ImportStagingService } from '../staging/import-staging.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';

/**
 * u3-22 · platos, recetas, servicios y estaciones cargables
 * (odd/tasks/importador-universal.md §3.5, §9.2, §13.4; S7, S12, D21, R7, D2).
 *
 * Como dueño de un restaurante, quiero subir mi menú con sus recetas, mis
 * servicios y mis estaciones, para tener la tienda lista sin escribirlos uno
 * por uno; y si algo sale mal, continuar o deshacer sin que nada quede
 * repetido ni olvidado.
 *
 * Pasos en pantalla: Importar → subir el libro → Revisar → Cargar → el
 * resumen dice cuántos se crearon → Deshacer → dejan de verse en la tienda.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/restaurant-import-targets.postgres.spec.ts
 */
describeDestructiveE2E('u3-22 · dishes, recipes, services and stations through the real runner (Postgres)', () => {
  jest.setTimeout(180_000);
  // A later phase lights them (O5).
  useImportScope();
  const w = new ImportWorld();
  let a: WorldStore;
  let b: WorldStore;

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start();
    a = await w.createStore('A');
    b = await w.createStore('B');
  });
  afterEach(() => {
    w.granted.granted = 'all';
    jest.restoreAllMocks();
  });
  afterAll(() => w.stop());

  const ingredient = (store: WorldStore) => w.product(store, { is_ingredient: true, is_sellable: false });
  const dishes = (tag: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ menu_name: `Carta ${tag}`, section_name: i % 2 ? `Fuertes ${tag}` : `Entradas ${tag}`, product_name: `Plato ${tag} ${i}`, sku: `PL-${tag}-${i}`, base_price: 12_000 + i }));
  const recipesOf = (own: { sku: string }[], ingredients: any[]) =>
    own.flatMap(({ sku }) => ingredients.map((item) => ({ recipe_product_sku: sku, component_sku: item.sku, quantity: 2 })));
  const services = (tag: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ name: `Servicio ${tag} ${i}`, sku: `SV-${tag}-${i}`, base_price: 90_000 + i }));
  const stations = (tag: string, count: number) => Array.from({ length: count }, (_, i) => ({ name: `Estación ${tag} ${i}` }));

  const saved = async (store: WorldStore, tag: string) => {
    const store_id = store.store_id;
    return {
      dishes: await w.db().products.count({ where: { store_id, sku: { startsWith: `PL-${tag}-` }, state: { not: 'archived' } } }),
      placed: await w.db().menu_section_items.count({ where: { menu_section: { store_id, name: { endsWith: tag } } } }),
      recipes: await w.db().recipes.count({ where: { store_id, product: { sku: { startsWith: `PL-${tag}-` } }, is_active: true } }),
      services: await w.db().products.count({ where: { store_id, sku: { startsWith: `SV-${tag}-` }, state: { not: 'archived' } } }),
      stations: await w.db().service_stations.count({ where: { store_id, name: { contains: tag }, status: 'active' } }),
    };
  };
  const NOTHING = { dishes: 0, placed: 0, recipes: 0, services: 0, stations: 0 };
  const countBy = (items: any[]) => items.reduce((out, i) => ({ ...out, [`${i.entity}:${i.action}`]: (out[`${i.entity}:${i.action}`] ?? 0) + 1 }), {} as Record<string, number>);

  it('10 platos con su receta, 5 servicios y 2 estaciones: quedan creados, cada uno con su ítem, y se deshacen', async () => {
    const tag = w.uid();
    const ingredients = [await ingredient(a), await ingredient(a)];
    const own = dishes(tag, 10);
    const run = await w.preview(a, [
      { target: 'menu_items', rows: own },
      { target: 'recipes', rows: recipesOf(own, ingredients) },
      { target: 'services', rows: services(tag, 5) },
      { target: 'service_stations', rows: stations(tag, 2) },
    ]);
    const done = await w.load(a, run);
    expect((await w.rows(run)).filter((row) => row.status === 'error').map((row) => row.errors)).toEqual([]);
    expect(done).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await saved(a, tag)).toEqual({ dishes: 10, placed: 10, recipes: 10, services: 5, stations: 2 });
    expect(await saved(b, tag)).toEqual(NOTHING);

    const items = await w.items(run);
    expect(countBy(items)).toEqual({ 'menu_items:created': 10, 'recipes:created': 10, 'services:created': 5, 'service_stations:created': 2 });
    expect(items.every((item) => item.undo_mode === 'best_effort' && item.after && item.after_hash)).toBe(true);
    // The menu, its sections and the products of the dishes, once each.
    const effects = (await w.effects(run)).map((effect) => `${effect.ref_table}#${effect.ref_id}`);
    expect(new Set(effects).size).toBe(effects.length);
    expect(effects).toHaveLength(1 + 2 + 10);

    expect((await w.undoPreview(a, run)).preview.blocked_total).toBe(0);
    expect(await w.undo(a, run)).toBe('reverted');
    expect(await saved(a, tag)).toEqual(NOTHING);
    expect(await w.db().menus.count({ where: { store_id: a.store_id, name: `Carta ${tag}`, is_active: true } })).toBe(0);
    // The ingredients were of the store before the import.
    expect(await w.db().products.count({ where: { id: { in: ingredients.map((item) => item.id) }, state: 'active' } })).toBe(2);
  });

  const MODULES: { target: WorldSheet['target']; entity: keyof typeof NOTHING; sheet(tag: string): Promise<WorldSheet['rows']>; broken: Record<string, string | number> }[] = [
    { target: 'menu_items', entity: 'placed', sheet: async (tag) => dishes(tag, 3), broken: { menu_name: '' } },
    {
      target: 'recipes',
      entity: 'recipes',
      sheet: async (tag) => {
        const own = dishes(tag, 3);
        for (const { sku, product_name } of own) await w.product(a, { sku, name: product_name });
        return recipesOf(own, [await ingredient(a)]);
      },
      broken: { component_sku: 'NO-EXISTE' },
    },
    { target: 'services', entity: 'services', sheet: async (tag) => services(tag, 3), broken: { base_price: 'gratis' } },
    { target: 'service_stations', entity: 'stations', sheet: async (tag) => stations(tag, 3), broken: { name: '' } },
  ];

  it.each(MODULES)('$target: una fila rechazada dice su error y las demás se cargan', async ({ target, entity, sheet, broken }) => {
    const tag = w.uid();
    const rows = await sheet(tag);
    const run = await w.preview(a, [{ target, rows: [rows[0], { ...rows[1], ...broken }, rows[2]] }]);
    await w.load(a, run);
    expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([false, true, false]);
    expect((await w.codes(run))[1].length).toBeGreaterThan(0);
    expect((await saved(a, tag))[entity]).toBe(2);
    expect(await w.items(run, target)).toHaveLength(2);
  });

  it.each(MODULES)('$target: sin el permiso de crear, no escribe nada', async ({ target, entity, sheet }) => {
    const tag = w.uid();
    const run = await w.preview(a, [{ target, rows: await sheet(tag) }]);
    w.granted.granted = ['store:imports:use'];
    await w.load(a, run).catch(() => undefined);
    expect((await saved(a, tag))[entity]).toBe(0);
    expect(await w.items(run)).toEqual([]);
    expect((await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id } })).status).toBe('failed');
    expect((await w.rows(run)).every((row) => row.errors.at(-1).http_status === 403)).toBe(true);
  });

  it('un plato que después se usó en otra receta se conserva al deshacer; los demás se deshacen', async () => {
    const tag = w.uid();
    const own = dishes(tag, 3);
    const run = await w.preview(a, [
      { target: 'menu_items', rows: own },
      { target: 'recipes', rows: recipesOf(own, [await ingredient(a)]) },
    ]);
    await w.load(a, run);
    const used = await w.db().products.findFirstOrThrow({ where: { store_id: a.store_id, sku: own[0].sku } });
    const combo = await w.product(a, {});
    await w.db().recipes.create({
      data: { store_id: a.store_id, product_id: combo.id, yield_quantity: 1, yield_unit: 'unit', items: { create: { component_product_id: used.id, quantity: 1 } } },
    });

    expect((await w.undoPreview(a, run)).preview.blocked_total).toBeGreaterThan(0);
    expect(await w.undo(a, run)).toBe('partially_reverted');
    expect(await saved(a, tag)).toMatchObject({ dishes: 1, placed: 1 });
    expect((await w.db().products.findUniqueOrThrow({ where: { id: used.id } })).state).toBe('active');
    const kept = (await w.items(run, 'menu_items')).filter((item) => item.revert_status !== 'reverted');
    expect(kept).toEqual([expect.objectContaining({ revert_status: 'blocked', revert_reason: 'used_downstream' })]);
  });

  it('recipes: el mismo archivo en dos tiendas usa los platos de cada una, y deshacer una no toca la otra', async () => {
    const tag = w.uid();
    const own = dishes(tag, 3);
    const flour = { sku: `IN-${tag}`, is_ingredient: true, is_sellable: false };
    for (const store of [a, b]) {
      await w.product(store, flour);
      for (const { sku, product_name } of own) await w.product(store, { sku, name: product_name });
    }
    const rows = recipesOf(own, [flour]);
    const [mine, theirs] = [await w.preview(a, [{ target: 'recipes', rows }]), await w.preview(b, [{ target: 'recipes', rows }])];
    await w.load(a, mine);
    await w.load(b, theirs);
    expect([(await saved(a, tag)).recipes, (await saved(b, tag)).recipes]).toEqual([3, 3]);
    expect(await w.undo(a, mine)).toBe('reverted');
    expect([(await saved(a, tag)).recipes, (await saved(b, tag)).recipes]).toEqual([0, 3]);
  });

  it.each(['menu_items', 'services', 'service_stations'] as const)('%s: el mismo archivo en dos tiendas crea lo suyo en cada una, y deshacer una no toca la otra', async (target) => {
    const tag = w.uid();
    const { sheet, entity } = MODULES.find((m) => m.target === target)!;
    const rows = await sheet(tag);
    const [mine, theirs] = [await w.preview(a, [{ target, rows }]), await w.preview(b, [{ target, rows }])];
    await w.load(a, mine);
    await w.load(b, theirs);
    expect([(await saved(a, tag))[entity], (await saved(b, tag))[entity]]).toEqual([3, 3]);
    expect(await w.undo(a, mine)).toBe('reverted');
    expect([(await saved(a, tag))[entity], (await saved(b, tag))[entity]]).toEqual([0, 3]);
  });

  describe.each<WorldCut>(['before', 'after'])('corte «%s» de escribir', (cut) => {
    it.each(MODULES)('$target: al continuar quedan creados una sola vez, con su ítem, y se deshacen', async ({ target, entity, sheet }) => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target, rows: await sheet(tag) }]);
      await w.cut(a, run, target, cut);
      expect((await saved(a, tag))[entity]).toBe(cut === 'after' ? 3 : 0);
      expect(await w.items(run)).toEqual([]);

      const done = await w.load(a, run);
      expect(done).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect((await saved(a, tag))[entity]).toBe(3);
      expect(countBy(await w.items(run))).toEqual({ [`${target}:created`]: 3 });
      if (target === 'menu_items') expect(await w.effects(run)).toHaveLength(1 + 2 + 3);

      expect(await w.undo(a, run)).toBe('reverted');
      expect((await saved(a, tag))[entity]).toBe(0);
      if (target === 'menu_items') expect((await saved(a, tag)).dishes).toBe(0);
    });
  });

  // ─── u5-30: what was left before lighting these targets ───────────────────

  /** The sheet with «Actualizar», reviewed again as the screen does. */
  const asUpdate = async (store: WorldStore, run: any): Promise<void> => {
    await w.db().import_tables.updateMany({ where: { run_id: run.id }, data: { movement: 'update' } });
    for (const { id } of await w.db().import_tables.findMany({ where: { run_id: run.id } })) {
      await w.inStore(store, () => w.app.get(ImportStagingValidationService, { strict: false }).revalidateTable(run, id));
    }
  };
  /** From call `from` on, the writer is gone: nothing of what it was asked is saved. */
  const diesAt = (type: { prototype: any }, method: string, from: number) => {
    const real = type.prototype[method];
    let calls = 0;
    return jest.spyOn(type.prototype, method).mockImplementation(function (this: unknown, ...args: unknown[]) {
      if (++calls >= from) return Promise.reject(new Error('sin conexión'));
      return real.apply(this, args);
    });
  };
  const messages = async (run: any): Promise<string> => JSON.stringify((await w.rows(run)).map((row) => row.errors));

  describe('un plato que ya existía y estaba oculto', () => {
    const HIDDEN = { is_sellable: false, available_for_ecommerce: false };
    const flags = async (id: number) => {
      const { is_sellable, available_for_ecommerce } = await w.db().products.findUniqueOrThrow({ where: { id } });
      return { is_sellable, available_for_ecommerce };
    };
    const placing = async (state: object) => {
      const tag = w.uid();
      const dish = await w.product(a, { ...state, name: `Oculto ${tag}`, sku: `OC-${tag}` });
      const run = await w.preview(a, [
        { target: 'menu_items', rows: [{ menu_name: `Carta ${tag}`, section_name: 'Fuertes', product_name: dish.name, sku: dish.sku }, ...dishes(tag, 2).map((row) => ({ ...row, base_price: String(row.base_price) }))] },
      ]);
      return { dish, run };
    };

    it('corte tras escribir, «Continuar» y «Deshacer»: vuelve a quedar oculto', async () => {
      const { dish, run } = await placing(HIDDEN);
      await w.cut(a, run, 'menu_items', 'after');
      expect(await flags(dish.id)).toEqual({ is_sellable: true, available_for_ecommerce: true });
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual(HIDDEN);
    });

    it('solo recupera lo que estaba apagado, y deshacer sin «Continuar» también lo devuelve', async () => {
      const { dish, run } = await placing({ is_sellable: true, available_for_ecommerce: false });
      await w.cut(a, run, 'menu_items', 'after');
      const now = Date.now();
      await w.db().import_runs.update({ where: { id: run.id }, data: { status: 'partial', apply_job_id: null, completed_at: new Date(now), undo_until: new Date(now + 86_400_000) } });
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual({ is_sellable: true, available_for_ecommerce: false });
    });

    const VISIBLE = { is_sellable: true, available_for_ecommerce: true };
    const told = async (run: any) => (await w.codes(run)).map((codes) => codes.includes('dish_visibility_unknown'));

    it('se mostró y la carga se cortó antes de ponerlo en el menú: nadie puede saber quién lo mostró, y la fila lo dice', async () => {
      const { dish, run } = await placing(HIDDEN);
      // The flags are written before the item of the section.
      const spy = jest.spyOn(MenuSectionsService.prototype, 'addItem').mockImplementation(async (_menu, _section, dto) => {
        if (dto.product_id === dish.id) {
          await w.db().products.update({ where: { id: dish.id }, data: { is_sellable: true, available_for_ecommerce: true, updated_at: new Date() } });
        }
        throw new Error('sin conexión');
      });
      await w.cut(a, run, 'menu_items', 'after');
      spy.mockRestore();
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
      expect(await told(run)).toEqual([true, false, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual(VISIBLE);
    });

    it('la persona lo mostró a mano entre el corte y «Continuar»: deshacer no lo oculta, y la fila lo dice', async () => {
      const { dish, run } = await placing(HIDDEN);
      const spy = diesAt(MenuSectionsService, 'addItem', 1);
      await w.cut(a, run, 'menu_items', 'after');
      spy.mockRestore();
      expect(await flags(dish.id)).toEqual(HIDDEN);
      await w.db().products.update({ where: { id: dish.id }, data: VISIBLE });
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 3, errors: 0 } });
      expect(await told(run)).toEqual([true, false, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual(VISIBLE);
    });

    it('en dos secciones y cortado tras la primera: la otra fila sabe quién lo mostró, y vuelve a quedar oculto', async () => {
      const tag = w.uid();
      const dish = await w.product(a, { ...HIDDEN, name: `Oculto ${tag}`, sku: `OC-${tag}` });
      const row = { menu_name: `Carta ${tag}`, section_name: 'Fuertes', product_name: dish.name, sku: dish.sku };
      const run = await w.preview(a, [{ target: 'menu_items', rows: [row, { ...row, section_name: 'Entradas' }] }]);
      const spy = diesAt(MenuSectionsService, 'addItem', 2);
      await w.cut(a, run, 'menu_items', 'after');
      spy.mockRestore();
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
      expect(await told(run)).toEqual([false, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual(HIDDEN);
    });

    it('se mostró y su fila falló sin entrar al menú: queda oculto como estaba', async () => {
      const { dish, run } = await placing(HIDDEN);
      const real = MenuSectionsService.prototype.addItem;
      jest.spyOn(MenuSectionsService.prototype, 'addItem').mockImplementation(async function (this: MenuSectionsService, ...args) {
        if (args[2].product_id !== dish.id) return real.apply(this, args);
        await w.db().products.update({ where: { id: dish.id }, data: VISIBLE });
        throw new Error('sin conexión');
      });
      await w.load(a, run);
      expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([true, false, false]);
      expect(await flags(dish.id)).toEqual(HIDDEN);
      await w.undo(a, run);
      expect(await flags(dish.id)).toEqual(HIDDEN);
    });

    // u5-47: rows 1 and 6 of a page go to the writer in different calls (4 dishes each).
    describe.each([
      ['oculto', HIDDEN],
      ['visible solo en caja', { is_sellable: true, available_for_ecommerce: false }],
      ['visible', VISIBLE],
    ] as const)('en dos secciones que se cargan en bloques distintos, y estaba %s', (_how, state) => {
      const twice = async (store: WorldStore, tag: string) => {
        const dish = await w.product(store, { ...state, name: `Repetido ${tag}`, sku: `OC-${tag}` });
        const row = { menu_name: `Carta ${tag}`, section_name: 'Fuertes', product_name: dish.name, sku: dish.sku, base_price: '' as string | number };
        return { dish, rows: [row, ...dishes(tag, 4), { ...row, section_name: 'Postres' }] };
      };
      /** Shows the dish and fails before placing it, the first `times` it is asked for. */
      const failsAfterShowing = (dish: { id: number }, times: number) => {
        const real = MenuSectionsService.prototype.addItem;
        let calls = 0;
        jest.spyOn(MenuSectionsService.prototype, 'addItem').mockImplementation(async function (this: MenuSectionsService, ...args) {
          if (args[2].product_id !== dish.id || ++calls > times) return real.apply(this, args);
          await w.db().products.update({ where: { id: dish.id }, data: VISIBLE });
          throw new Error('sin conexión');
        });
      };

      it('la primera falla entre mostrarlo y colocarlo: la otra lo coloca, y deshacer lo deja como estaba', async () => {
        const tag = w.uid();
        const [mine, theirs] = [await twice(a, tag), await twice(b, tag)];
        const run = await w.preview(a, [{ target: 'menu_items', rows: mine.rows }]);
        failsAfterShowing(mine.dish, 1);
        await w.load(a, run);
        expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([true, false, false, false, false, false]);
        expect(await flags(mine.dish.id)).toEqual(VISIBLE);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await flags(mine.dish.id)).toEqual(state);
        // The same dish of the other store was never touched.
        expect(await flags(theirs.dish.id)).toEqual(state);
      });

      it('entran las dos, o ninguna: deshacer lo deja como estaba', async () => {
        const [both, none] = [w.uid(), w.uid()];
        const placed = await twice(a, both);
        const run = await w.preview(a, [{ target: 'menu_items', rows: placed.rows }]);
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 6, errors: 0 } });
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await flags(placed.dish.id)).toEqual(state);

        const lost = await twice(a, none);
        const other = await w.preview(a, [{ target: 'menu_items', rows: lost.rows }]);
        failsAfterShowing(lost.dish, 2);
        await w.load(a, other);
        expect(await flags(lost.dish.id)).toEqual(state);
      });
    });

    it('si nadie puede saber cómo estaba, la fila lo dice y no se adivina', async () => {
      const { dish, run } = await placing(HIDDEN);
      await w.cut(a, run, 'menu_items', 'after');
      await w.db().$executeRaw`UPDATE "import_tables" SET "page_mark" = "page_mark" - 'evidence' WHERE "run_id" = ${run.id}`;
      await w.load(a, run);
      expect((await w.codes(run)).map((codes) => codes.includes('dish_visibility_unknown'))).toEqual([true, false, false]);
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await flags(dish.id)).toEqual({ is_sellable: true, available_for_ecommerce: true });
    });

    it('un plato que la carga no tocó no lleva ese aviso', async () => {
      const { run, dish } = await placing({ available_for_ecommerce: true });
      await w.db().products.update({ where: { id: dish.id }, data: { updated_at: new Date(Date.now() - 86_400_000) } });
      await w.cut(a, run, 'menu_items', 'after');
      await w.db().$executeRaw`UPDATE "import_tables" SET "page_mark" = "page_mark" - 'evidence' WHERE "run_id" = ${run.id}`;
      await w.load(a, run);
      expect((await w.codes(run)).flat()).not.toContain('dish_visibility_unknown');
      await w.undo(a, run);
      expect(await flags(dish.id)).toEqual({ is_sellable: true, available_for_ecommerce: true });
    });
  });

  describe('platos en una página más lenta que el tope', () => {
    const slow = (ms: number) => {
      const handler = w.registry.require('menu_items') as any;
      const budget = handler.writerBudgetMs;
      handler.writerBudgetMs = ms;
      return () => (handler.writerBudgetMs = budget);
    };

    it('se guarda lo que cupo; el resto lo dice, sigue en otra página y nada se repite', async () => {
      const tag = w.uid();
      const rows = dishes(tag, 10);
      const run = await w.preview(a, [{ target: 'menu_items', rows }]);
      const back = slow(0);
      await w.load(a, run);
      back();
      const first = await saved(a, tag);
      expect(first).toMatchObject({ dishes: 4, placed: 4 });
      expect(await w.items(run, 'menu_items')).toHaveLength(4);
      expect((await w.codes(run)).map((codes) => codes.includes('page_time_exhausted'))).toEqual([...Array(4).fill(false), ...Array(6).fill(true)]);

      const again = await w.preview(a, [{ target: 'menu_items', rows }]);
      expect(await w.load(a, again)).toMatchObject({ counters: { created: 6, errors: 0 } });
      expect(await saved(a, tag)).toMatchObject({ dishes: 10, placed: 10 });
      expect(await w.db().menus.count({ where: { store_id: a.store_id, name: `Carta ${tag}` } })).toBe(1);

      expect(await w.undo(a, again)).toBe('reverted');
      expect(await saved(a, tag)).toMatchObject({ dishes: 4, placed: 4 });
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await saved(a, tag)).toEqual(NOTHING);
    });

    it('«Reintentar filas con error» sobre la misma importación carga las que faltaban, sin platos repetidos', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'menu_items', rows: dishes(tag, 10) }]);
      const back = slow(0);
      await w.load(a, run);
      back();
      expect(await saved(a, tag)).toMatchObject({ dishes: 4, placed: 4 });

      const { public_id } = await w.inStore(a, () => w.app.get(ImportRunControlService, { strict: false }).retryErrors(run.public_id));
      await w.inStore(a, () => w.app.get(ImportStagingService, { strict: false }).reviewRetried(public_id));
      const retried = await w.db().import_runs.findUniqueOrThrow({ where: { public_id } });
      expect(retried.parent_run_id).toBe(run.id);
      expect(await w.load(a, retried)).toMatchObject({ status: 'completed', counters: { created: 6, errors: 0 } });
      expect(await saved(a, tag)).toMatchObject({ dishes: 10, placed: 10 });
      const names = (await w.db().products.findMany({ where: { store_id: a.store_id, sku: { startsWith: `PL-${tag}-` } } })).map((product: any) => product.name);
      expect(new Set(names).size).toBe(10);
      expect(await w.db().menus.count({ where: { store_id: a.store_id, name: `Carta ${tag}` } })).toBe(1);
      expect(await saved(b, tag)).toEqual(NOTHING);
    });

    it('un plato nuevo que viene en dos bloques de la misma página se crea una sola vez', async () => {
      const tag = w.uid();
      const rows = dishes(tag, 5);
      const run = await w.preview(a, [{ target: 'menu_items', rows: [...rows, { ...rows[0], section_name: `Postres ${tag}` }] }]);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 6, errors: 0 } });
      expect(await saved(a, tag)).toMatchObject({ dishes: 5, placed: 6 });
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await saved(a, tag)).toEqual(NOTHING);
    });

    it('lo que creó una fila fallida de un bloque se deshace con el primer plato de otro', async () => {
      const tag = w.uid();
      const real = MenuSectionsService.prototype.addItem;
      let calls = 0;
      jest.spyOn(MenuSectionsService.prototype, 'addItem').mockImplementation(function (this: MenuSectionsService, ...args) {
        return ++calls <= 4 ? Promise.reject(new Error('sin conexión')) : real.apply(this, args);
      });
      const run = await w.preview(a, [{ target: 'menu_items', rows: dishes(tag, 6) }]);
      await w.load(a, run);
      expect(await saved(a, tag)).toMatchObject({ dishes: 6, placed: 2 });
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await saved(a, tag)).toEqual(NOTHING);
      expect(await w.db().menus.count({ where: { store_id: a.store_id, name: `Carta ${tag}` } })).toBe(0);
    });
  });

  it('platos cortados a mitad de página: al continuar quedan todos una sola vez, y deshacer no deja nada', async () => {
    const tag = w.uid();
    const run = await w.preview(a, [{ target: 'menu_items', rows: dishes(tag, 6) }]);
    const spy = diesAt(MenuSectionsService, 'addItem', 3);
    await w.cut(a, run, 'menu_items', 'after');
    spy.mockRestore();
    expect(await saved(a, tag)).toMatchObject({ dishes: 6, placed: 2 });
    expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 6, errors: 0 } });
    expect(await saved(a, tag)).toMatchObject({ dishes: 6, placed: 6 });
    expect(await w.undo(a, run)).toBe('reverted');
    expect(await saved(a, tag)).toEqual(NOTHING);
  });

  describe('una receta que queda inactiva', () => {
    const three = async (tag: string) => {
      const own = dishes(tag, 3);
      for (const { sku, product_name } of own) await w.product(a, { sku, name: product_name });
      return recipesOf(own, [await ingredient(a)]);
    };
    const inactive = (tag: string) => w.db().recipes.count({ where: { store_id: a.store_id, product: { sku: { startsWith: `PL-${tag}-` } }, is_active: false } });

    it('la fila lo dice y su ítem queda, para que deshacer la encuentre', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'recipes', rows: await three(tag) }]);
      const spy = diesAt(RecipesService, 'update', 3);
      await w.load(a, run);
      spy.mockRestore();
      expect(await saved(a, tag)).toMatchObject({ recipes: 2 });
      expect(await inactive(tag)).toBe(1);
      expect(await w.items(run, 'recipes')).toHaveLength(3);
      expect(await messages(run)).toContain('La receta quedó inactiva y sin todos sus insumos');
      expect(await w.undo(a, run)).toBe('reverted');
      expect(await saved(a, tag)).toMatchObject({ recipes: 0 });
    });

    it('si además se cortó la carga, no se da por buena ni se repite', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'recipes', rows: await three(tag) }]);
      const spy = diesAt(RecipesService, 'update', 3);
      await w.cut(a, run, 'recipes', 'after');
      spy.mockRestore();
      await w.load(a, run);
      expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([false, false, true]);
      expect(await w.items(run, 'recipes')).toHaveLength(2);
      expect((await saved(a, tag)).recipes + (await inactive(tag))).toBe(3);
    });
  });

  describe('un servicio con su salida', () => {
    const departure_date = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const plans = (tag: string, count: number) =>
      services(tag, count).map((row) => ({ ...row, plan_duration_days: 2, plan_departure_mode: 'Fija', departure_date, departure_capacity: 10 }));
    const departures = (tag: string) => w.db().service_plan_departures.count({ where: { store_id: a.store_id, product: { sku: { startsWith: `SV-${tag}-` } } } });

    it('se crea con ella y deshacer retira los dos', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'services', rows: plans(tag, 2) }]);
      expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { created: 2, errors: 0 } });
      expect([(await saved(a, tag)).services, await departures(tag)]).toEqual([2, 2]);
      expect(await w.effects(run)).toHaveLength(2);
      expect(await w.undo(a, run)).toBe('reverted');
      expect((await saved(a, tag)).services).toBe(0);
    });

    it('sin su salida: la fila lo dice, el ítem queda y deshacer lo retira', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'services', rows: plans(tag, 2) }]);
      const spy = diesAt(ServicePlansService, 'createDeparture', 2);
      await w.load(a, run);
      spy.mockRestore();
      expect([(await saved(a, tag)).services, await departures(tag)]).toEqual([2, 1]);
      expect(await w.items(run, 'services')).toHaveLength(2);
      expect(await messages(run)).toContain('El servicio se creó, pero no su salida');
      expect(await w.undo(a, run)).toBe('reverted');
      expect((await saved(a, tag)).services).toBe(0);
    });

    it('cortado sin su salida: no se da por bueno ni se repite', async () => {
      const tag = w.uid();
      const run = await w.preview(a, [{ target: 'services', rows: plans(tag, 2) }]);
      const spy = diesAt(ServicePlansService, 'createDeparture', 2);
      await w.cut(a, run, 'services', 'after');
      spy.mockRestore();
      await w.load(a, run);
      expect((await w.rows(run)).map((row) => row.status === 'error')).toEqual([false, true]);
      expect([(await saved(a, tag)).services, await departures(tag)]).toEqual([2, 1]);
    });
  });

  describe('«Actualizar»', () => {
    const departure_date = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    const UPDATES: { target: 'services' | 'service_stations' | 'recipes'; seed(tag: string): Promise<WorldSheet['rows']>; change(row: any): WorldSheet['rows'][number]; read(tag: string): Promise<unknown> }[] = [
      {
        target: 'services',
        seed: async (tag) => services(tag, 3).map((row) => ({ ...row, plan_duration_days: 2, plan_departure_mode: 'Fija' })),
        change: (row) => ({ ...row, base_price: 50_000, departure_date, departure_capacity: 8 }),
        read: async (tag) => [
          (await w.db().products.findMany({ where: { store_id: a.store_id, sku: { startsWith: `SV-${tag}-` } }, orderBy: { id: 'asc' } })).map((p: any) => Number(p.base_price)),
          await w.db().service_plan_departures.count({ where: { store_id: a.store_id, status: { not: 'cancelled' }, product: { sku: { startsWith: `SV-${tag}-` } } } }),
        ],
      },
      {
        target: 'service_stations',
        seed: async (tag) => stations(tag, 3).map((row) => ({ ...row, target_minutes: 20 })),
        change: (row) => ({ ...row, target_minutes: 45 }),
        read: async (tag) => (await w.db().service_stations.findMany({ where: { store_id: a.store_id, name: { contains: tag } }, orderBy: { id: 'asc' } })).map((x: any) => x.target_minutes),
      },
      {
        target: 'recipes',
        seed: async (tag) => {
          const own = dishes(tag, 3);
          for (const { sku, product_name } of own) await w.product(a, { sku, name: product_name });
          return recipesOf(own, [await ingredient(a)]);
        },
        change: (row) => ({ ...row, quantity: 7 }),
        read: async (tag) =>
          (await w.db().recipe_items.findMany({ where: { recipe: { store_id: a.store_id, product: { sku: { startsWith: `PL-${tag}-` } } } }, orderBy: { recipe_id: 'asc' } })).map((x: any) => Number(x.quantity)),
      },
    ];

    it.each(UPDATES.flatMap((spec) => ([null, 'before', 'after'] as const).map((cut) => ({ ...spec, cut }))))(
      '$target (corte: $cut): cambia lo que ya había una sola vez, y deshacer lo devuelve',
      async ({ target, seed, change, read, cut }) => {
        const tag = w.uid();
        const rows = await seed(tag);
        await w.load(a, await w.preview(a, [{ target, rows }]));
        const before = await read(tag);
        const run = await w.preview(a, [{ target, rows: rows.map(change) }]);
        await asUpdate(a, run);
        expect((await w.rows(run)).map((row) => row.action)).toEqual(['update', 'update', 'update']);
        if (cut) await w.cut(a, run, target, cut);
        expect(await w.load(a, run)).toMatchObject({ status: 'completed', counters: { updated: 3, errors: 0 } });
        const changed = await read(tag);
        expect(changed).not.toEqual(before);
        if (target === 'services') expect(changed).toEqual([[50_000, 50_000, 50_000], 3]);
        else expect(changed).toEqual(target === 'recipes' ? [7, 7, 7] : [45, 45, 45]);
        expect(await w.items(run, target)).toHaveLength(3);
        expect(await w.undo(a, run)).toBe('reverted');
        expect(await read(tag)).toEqual(before);
      },
    );

    it('platos: un plato que ya está en su sección se queda como está', async () => {
      const tag = w.uid();
      const rows = dishes(tag, 2);
      await w.load(a, await w.preview(a, [{ target: 'menu_items', rows }]));
      const run = await w.preview(a, [{ target: 'menu_items', rows }]);
      await asUpdate(a, run);
      await w.load(a, run);
      expect(await w.items(run)).toEqual([]);
      expect(await saved(a, tag)).toMatchObject({ dishes: 2, placed: 2 });
    });
  });

  it('sin permiso de crear productos ni menús: Revisar lo dice en la fila y al cargar no se escribe', async () => {
    const tag = w.uid();
    const known = await w.product(a, { name: `Conocido ${tag}`, sku: `PL-${tag}-k` });
    const menu = await w.db().menus.create({ data: { store_id: a.store_id, name: `Existe ${tag}`, is_active: true } });
    const rows = [
      { menu_name: menu.name, section_name: 'Fuertes', product_name: `Nuevo ${tag}`, sku: `PL-${tag}-n`, base_price: 9_000 },
      { menu_name: `Otro ${tag}`, section_name: 'Fuertes', product_name: known.name, sku: known.sku, base_price: '' },
    ];
    const granted = ['store:imports:use', 'store:menus:update'];
    const run = await w.preview(a, [{ target: 'menu_items', rows }]);
    expect(await w.codes(run)).toEqual([['dish_will_be_created'], []]);
    const [{ id }] = await w.db().import_tables.findMany({ where: { run_id: run.id } });
    // A review the system goes on with by itself carries no permissions: it accuses nobody.
    await RequestContextService.runIsolated({ ...a, is_super_admin: false, is_owner: false, roles: [], permissions: [] } as any, () =>
      w.app.get(ImportStagingValidationService, { strict: false }).revalidateTable(run, id),
    );
    expect(await w.codes(run)).toEqual([['dish_will_be_created'], []]);
    await RequestContextService.runIsolated({ ...a, is_super_admin: false, is_owner: false, roles: ['manager'], permissions: granted } as any, () =>
      w.app.get(ImportStagingValidationService, { strict: false }).revalidateTable(run, id),
    );
    expect(await w.codes(run)).toEqual([['dish_create_not_allowed'], ['menu_create_not_allowed']]);
    w.granted.granted = granted;
    await w.load(a, run);
    expect(await w.items(run)).toEqual([]);
    expect(await w.db().products.count({ where: { store_id: a.store_id, sku: `PL-${tag}-n` } })).toBe(0);
    expect(await w.db().menus.count({ where: { store_id: a.store_id, name: `Otro ${tag}` } })).toBe(0);
  });
});

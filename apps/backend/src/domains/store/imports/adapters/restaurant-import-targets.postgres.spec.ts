/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../apply/import-apply.fakes-spec').bullmqDouble());

import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ImportWorld, type WorldCut, type WorldSheet, type WorldStore } from '../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../contracts/testing/import-scope.testing';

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
});

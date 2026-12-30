/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../../apply/import-apply.fakes-spec').bullmqDouble());

import { DefaultChartOfAccountsSeederService } from '../../../../../common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { InventoryCostingModule } from '../../../inventory/shared/inventory-costing.module';
import { ImportWorld, type WorldSheet, type WorldStore } from '../../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import type { ImportRevertRequest } from '../../revert/import-revert.service';
import { ImportStagingService } from '../../staging/import-staging.service';

/**
 * u6-07 · bodegas de un archivo (odd/tasks/importador-universal.md §18.3, §5.3.2; D21).
 *
 * Como dueño de una tienda, quiero subir un archivo con mis bodegas y lo que
 * hay en cada una, para que todo quede en su sitio sin crear bodegas a mano.
 *
 * Pasos en pantalla: Importar → subir el Excel con las hojas Bodegas,
 * Productos y Existencias → Revisar → Cargar. En Inventario → Bodegas están
 * las tres y cada producto tiene sus unidades en la suya. Subirlo otra vez
 * dice «Ya tienes esta bodega» y no crea ninguna.
 *
 * The real review, load and undo over a disposable Postgres, with the target
 * on only here (it is off until u6-31).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/locations/locations.postgres.spec.ts
 */
describeDestructiveE2E('u6-07 · bodegas en la revisión, la carga y el deshacer reales (Postgres)', () => {
  jest.setTimeout(240_000);
  useImportScope();
  const w = new ImportWorld();
  const ONLY = (...modules: string[]): ImportRevertRequest => ({ scope: 'modules', modules }) as ImportRevertRequest;

  async function booked(): Promise<WorldStore> {
    const store = await w.createStore('u607', ['retail']);
    const own = <T>(token: any): T => w.app.get(token, { strict: false });
    await own<FiscalScopeService>(FiscalScopeService).resolveAccountingEntityForFiscal(store);
    await w.inStore(store, () => own<DefaultChartOfAccountsSeederService>(DefaultChartOfAccountsSeederService).seed(store));
    return store;
  }
  const placesOf = (store: WorldStore): Promise<any[]> =>
    w.db().inventory_locations.findMany({ where: { store_id: store.store_id }, include: { addresses: true }, orderBy: { id: 'asc' } });
  const added = async (store: WorldStore) => (await placesOf(store)).filter((l) => !l.is_default);
  /** `CODE of the warehouse → units` of a product. */
  const stockOf = async (store: WorldStore, sku: string): Promise<Record<string, number>> => {
    const levels = await w.db().stock_levels.findMany({ where: { products: { store_id: store.store_id, sku } }, include: { inventory_locations: true } });
    return Object.fromEntries(levels.filter((l: any) => l.quantity_on_hand !== 0).map((l: any) => [l.inventory_locations.code, l.quantity_on_hand]));
  };
  const places = (...rows: WorldSheet['rows']): WorldSheet => ({ target: 'locations', rows });
  const products = (...skus: string[]): WorldSheet => ({ target: 'products', rows: skus.map((sku) => ({ name: `Producto ${sku}`, sku, base_price: 10_000, cost_price: 4_000 })) });
  const stock = (...rows: [string, string, number][]): WorldSheet => ({
    target: 'inventory_adjustments', movement: 'initial_stock', rows: rows.map(([sku, location, quantity]) => ({ sku, location, quantity, unit_cost: 4_000 })),
  });
  const loaded = async (store: WorldStore, run: any) => {
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    return run;
  };
  const cardOf = (run: any): Promise<any> => w.db().import_decisions.findFirst({ where: { run_id: run.id, kind: 'location', status: { not: 'obsolete' } } });

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start([InventoryCostingModule]);
  });
  afterAll(() => w.stop());

  const THREE = [
    { code: 'N1', name: 'Norte', type: 'Bodega', address_line1: 'Calle 1', city: 'Cali' },
    { code: 'S1', name: 'Sur', type: 'Tienda' },
    { code: 'C1', name: 'Centro', type: 'Averías' },
  ];

  it('3 bodegas y el stock de cada una: cada existencia queda en la suya, y repetir el archivo no duplica ninguna', async () => {
    const store = await booked();
    const [before] = await placesOf(store);
    const sku = `P-${w.uid()}`;
    // The stock names them by code, by name and with other capitals, and its sheet comes first.
    const sheets = [stock([sku, 'N1', 5], [sku, 'sur', 7], [sku, 'CENTRO', 9]), products(sku), places(...THREE)];
    const run = await w.preview(store, sheets);
    expect((await w.rows(run)).map((row) => row.action)).toEqual(Array(7).fill('create'));
    expect(await cardOf(run)).toBeNull();
    await loaded(store, run);

    const made = await added(store);
    expect(made.map((l) => [l.code, l.name, l.type, l.is_active, l.is_central_warehouse, l.organization_id])).toEqual([
      ['N1', 'Norte', 'warehouse', true, false, store.organization_id],
      ['S1', 'Sur', 'store', true, false, store.organization_id],
      ['C1', 'Centro', 'damaged_goods', true, false, store.organization_id],
    ]);
    expect(made[0].addresses).toMatchObject({ address_line1: 'Calle 1', city: 'Cali', store_id: store.store_id });
    expect(await stockOf(store, sku)).toEqual({ N1: 5, S1: 7, C1: 9 });

    const again = await w.preview(store, sheets);
    expect((await w.rows(again)).slice(-3).map((row) => [row.action, row.matched_by])).toEqual(Array(3).fill(['skip', 'code']));
    await w.load(store, again);
    expect((await added(store)).map((l) => l.id)).toEqual(made.map((l) => l.id));
    expect(await stockOf(store, sku)).toEqual({ N1: 5, S1: 7, C1: 9 });
    expect((await placesOf(store)).find((l) => l.is_default)).toEqual(before);
    expect((await w.db().stores.findUniqueOrThrow({ where: { id: store.store_id } })).default_location_id).toBeNull();
  });

  it('en dos tiendas: el mismo código se crea en la que no lo tiene y se vincula en la que sí, por código o por nombre', async () => {
    const [a, b] = [await booked(), await booked()];
    const mine = await w.db().inventory_locations.create({ data: { organization_id: a.organization_id, store_id: a.store_id, name: 'Bodega Norte', code: 'N1', type: 'warehouse', is_active: true } });
    const byName = await w.db().inventory_locations.create({ data: { organization_id: a.organization_id, store_id: a.store_id, name: 'Sur', code: 'OTRA', type: 'warehouse', is_active: true } });
    const run = await loaded(a, await w.preview(a, [places({ code: 'n1', name: 'Bodega Norte' }, { code: 'SX', name: 'SUR' })]));
    expect((await w.rows(run)).map((row) => [row.action, row.matched_by, row.existing_id])).toEqual([['skip', 'code', mine.id], ['skip', 'name', byName.id]]);
    expect((await added(a)).map((l) => [l.id, l.name, l.code])).toEqual([[mine.id, 'Bodega Norte', 'N1'], [byName.id, 'Sur', 'OTRA']]);

    await loaded(b, await w.preview(b, [places({ code: 'N1', name: 'Bodega Norte' })]));
    expect((await added(b)).map((l) => [l.code, l.store_id])).toEqual([['N1', b.store_id]]);
    expect(await added(a)).toHaveLength(2);
  });

  it('deshacer sin stock de nadie más las desactiva; el mismo archivo, otra vez, las activa sin duplicarlas', async () => {
    const store = await booked();
    const sku = `P-${w.uid()}`;
    const run = await loaded(store, await w.preview(store, [places(...THREE), products(sku), stock([sku, 'N1', 5])]));
    const ids = (await added(store)).map((l) => l.id);
    expect(await w.undo(store, run)).toBe('reverted');
    expect((await added(store)).map((l) => [l.id, l.is_active])).toEqual(ids.map((id) => [id, false]));
    expect((await placesOf(store)).filter((l) => l.is_default && l.is_active)).toHaveLength(1);
    expect(await stockOf(store, sku)).toEqual({});

    await loaded(store, await w.preview(store, [places(...THREE)]));
    expect((await added(store)).map((l) => [l.id, l.is_active])).toEqual(ids.map((id) => [id, true]));
  });

  it('una bodega con existencias de otro, o que ya es la predeterminada, no se desactiva; las demás sí', async () => {
    const store = await booked();
    const run = await loaded(store, await w.preview(store, [places(...THREE)]));
    const [north, south] = await added(store);
    const other = await w.product(store, { track_inventory: true });
    await w.db().stock_levels.create({ data: { product_id: other.id, location_id: north.id, quantity_on_hand: 3, quantity_available: 3, quantity_reserved: 0 } });
    await w.db().stores.update({ where: { id: store.store_id }, data: { default_location_id: south.id } });
    expect(await w.undo(store, run)).toBe('partially_reverted');
    expect((await added(store)).map((l) => [l.code, l.is_active])).toEqual([['N1', true], ['S1', true], ['C1', false]]);
  });

  it('deshacer solo Bodegas arrastra las existencias de las suyas, no las de otra bodega', async () => {
    const store = await booked();
    const [main] = await placesOf(store);
    const [p, q] = [`P-${w.uid()}`, `Q-${w.uid()}`];
    const run = await loaded(store, await w.preview(store, [places(THREE[0]), products(p, q), stock([p, 'N1', 5], [q, main.code, 8])]));
    await w.undo(store, run, ONLY('locations'));
    expect((await added(store)).map((l) => l.is_active)).toEqual([false]);
    expect([await stockOf(store, p), await stockOf(store, q)]).toEqual([{}, { [main.code]: 8 }]);
  });

  it('deshacer solo Bodegas no toca los seriales que están en otra', async () => {
    const store = await booked();
    const [main] = await placesOf(store);
    const phone = await w.product(store, { track_inventory: true, requires_serial_numbers: true });
    await w.db().stock_levels.create({ data: { product_id: phone.id, location_id: main.id, quantity_on_hand: 1, quantity_available: 1, quantity_reserved: 0 } });
    const serial_number = `IMEI-${w.uid()}`;
    const run = await loaded(store, await w.preview(store, [places(THREE[0]), { target: 'serial_numbers', rows: [{ sku: phone.sku, location: main.code, serial_number }] }]));
    const serials = () => w.db().inventory_serial_numbers.findMany({ where: { product_id: phone.id }, select: { serial_number: true, location_id: true } });
    expect(await serials()).toEqual([{ serial_number, location_id: main.id }]);
    await w.undo(store, run, ONLY('locations'));
    expect((await added(store)).map((l) => l.is_active)).toEqual([false]);
    expect(await serials()).toEqual([{ serial_number, location_id: main.id }]);
  });

  it('una bodega que alguien inactivó no se activa ni se duplica: la fila lo dice', async () => {
    const store = await booked();
    await w.db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Norte', code: 'N1', type: 'warehouse', is_active: false } });
    const run = await w.preview(store, [places(THREE[0])]);
    expect([(await w.rows(run)).map((row) => row.action), await w.codes(run)]).toEqual([['error'], [['inactive_in_store']]]);
  });

  describe('tarjeta «Crear esta bodega» (§5.3.2)', () => {
    const asked = async () => {
      const store = await booked();
      const sku = `P-${w.uid()}`;
      const [main] = await placesOf(store);
      const run = await w.preview(store, [products(sku), stock([sku, 'Nueva', 4], [sku, main.code, 6])]);
      return { store, sku, main, run };
    };

    it('sin respuesta la fila tiene su error; con «Crear» se crea una sola vez y recibe sus unidades', async () => {
      const { store, sku, main, run } = await asked();
      const card = await cardOf(run);
      expect(card).toMatchObject({ status: 'open', impact: 'low', options: [{ value: 'create', label: 'Crear esta bodega' }, { value: 'leave', label: 'No crearla' }] });
      expect(card.suggested).toMatchObject({ column: 'new', details: { names: ['Nueva'] } });
      expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'error', 'create']);

      await w.answer(store, run, 'location', 'create');
      expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'create', 'create']);
      expect(await cardOf(run)).toMatchObject({ id: card.id, status: 'resolved' });
      await loaded(store, run);
      expect((await added(store)).map((l) => [l.code, l.name, l.type, l.is_central_warehouse])).toEqual([['NUEVA', 'Nueva', 'warehouse', false]]);
      expect(await stockOf(store, sku)).toEqual({ NUEVA: 4, [main.code]: 6 });

      expect(await w.undo(store, run)).toBe('reverted');
      expect((await added(store)).map((l) => l.is_active)).toEqual([false]);
    });

    it('con «No crearla» su fila no entra y las demás sí', async () => {
      const { store, sku, main, run } = await asked();
      await w.answer(store, run, 'location', 'leave');
      await w.load(store, run);
      expect(await added(store)).toEqual([]);
      expect(await stockOf(store, sku)).toEqual({ [main.code]: 6 });
    });

    it('otro nombre que la persona no vio vuelve a preguntar, y sus filas dejan de darse por buenas', async () => {
      const { store, run } = await asked();
      await w.answer(store, run, 'location', 'create');
      const rows = await w.rows(run);
      const raw = { cells: rows[2].raw.cells.map((cell: string, i: number) => (i === 1 ? 'Lejana' : cell)) };
      await w.db().import_staging_rows.update({ where: { id: rows[2].id }, data: { raw } });
      await w.answer(store, run, 'nothing', '');
      expect(await cardOf(run)).toMatchObject({ status: 'open', suggested: { details: { names: ['Nueva', 'Lejana'] } } });
      expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'error', 'error']);
    });

    it('si la hoja Bodegas del archivo ya la trae, no pregunta', async () => {
      const store = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [products(sku), stock([sku, 'Nueva', 4]), places({ code: 'NV', name: 'Nueva' })]);
      expect(await cardOf(run)).toBeNull();
      await loaded(store, run);
      expect(await stockOf(store, sku)).toEqual({ NV: 4 });
    });

    it('si mientras tanto alguien la crea, al volver a abrir la importación ya no pregunta y la fila entra ahí', async () => {
      const { store, run } = await asked();
      await w.db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'nueva', code: 'NV', type: 'warehouse', is_active: true } });
      const current = await w.db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
      await w.inStore(store, () => w.app.get(ImportStagingService, { strict: false }).open(current));
      expect(await cardOf(run)).toBeNull();
      expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'create', 'create']);
    });
  });
});

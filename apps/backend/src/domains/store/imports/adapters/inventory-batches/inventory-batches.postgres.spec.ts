/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../../apply/import-apply.fakes-spec').bullmqDouble());

import { randomUUID } from 'crypto';
import { DefaultChartOfAccountsSeederService } from '../../../../../common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { InventoryCostingModule } from '../../../inventory/shared/inventory-costing.module';
import { ImportWorld, type WorldSheet, type WorldStore } from '../../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { importNotLoadedText } from '../../outcomes/import-row-outcomes.labels';
import type { ImportRevertRequest } from '../../revert/import-revert.service';
import { ImportSplitService } from '../../split/import-split.service';
import { ImportStagingService } from '../../staging/import-staging.service';
import { InventoryBatchesImportTarget } from './inventory-batches.import-target';

/**
 * u6-08 · lotes y vencimientos del inventario inicial
 * (odd/tasks/importador-universal.md §18.3, §5.3.2; D21).
 *
 * Como dueño de una tienda que vende productos con vencimiento, quiero que el
 * inventario inicial de mi archivo entre por lotes, para saber qué se vence
 * primero sin digitar cada lote.
 *
 * Pasos en pantalla: Importar → subir el Excel con Productos y sus lotes →
 * Revisar → Cargar. El producto queda con la suma de sus lotes y cada lote con
 * su vencimiento; un lote repetido en dos bodegas sale con su motivo.
 *
 * The real review, load and undo over a disposable Postgres, with the target
 * on only here (it is off until u6-31).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/inventory-batches/inventory-batches.postgres.spec.ts
 */
describeDestructiveE2E('u6-08 · lotes del inventario inicial en la revisión, la carga y el deshacer reales (Postgres)', () => {
  jest.setTimeout(240_000);
  useImportScope();
  const w = new ImportWorld();
  const ONLY = (...modules: string[]): ImportRevertRequest => ({ scope: 'modules', modules }) as ImportRevertRequest;

  async function booked(): Promise<{ store: WorldStore; main: any }> {
    const store = await w.createStore('u608', ['retail']);
    const own = <T>(token: any): T => w.app.get(token, { strict: false });
    const entity = await own<FiscalScopeService>(FiscalScopeService).resolveAccountingEntityForFiscal(store);
    await w.db().fiscal_periods.create({
      data: { organization_id: store.organization_id, accounting_entity_id: entity.id, name: 'Diciembre 2026', start_date: new Date('2026-12-01'), end_date: new Date('2026-12-31'), status: 'open' },
    });
    await w.inStore(store, () => own<DefaultChartOfAccountsSeederService>(DefaultChartOfAccountsSeederService).seed(store));
    return { store, main: await w.db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } }) };
  }
  const place = (store: WorldStore, code: string): Promise<any> =>
    w.db().inventory_locations.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: `Bodega ${code}`, code, type: 'warehouse', is_active: true } });
  const products = (...skus: string[]): WorldSheet => ({ target: 'products', rows: skus.map((sku) => ({ name: `Producto ${sku}`, sku, base_price: 10_000, cost_price: 4_000 })) });
  const batches = (...rows: WorldSheet['rows']): WorldSheet => ({ target: 'inventory_batches', movement: 'initial_stock', rows: rows.map((row) => ({ unit_cost: 4_000, ...row })) });
  const stock = (...rows: WorldSheet['rows']): WorldSheet => ({ target: 'inventory_adjustments', movement: 'initial_stock', rows: rows.map((row) => ({ unit_cost: 4_000, ...row })) });
  const two = (sku: string, location: string) => [
    { sku, batch: 'L1', location, quantity: 30, manufacturing_date: '2026-01-10', expiration_date: '2027-01-10' },
    { sku, batch: 'L2', location, quantity: 20, manufacturing_date: '2026-03-15', expiration_date: '2027-09-15' },
  ];
  /** Units of a product in the whole store. */
  const units = async (store: WorldStore, sku: string): Promise<number> =>
    (await w.db().stock_levels.findMany({ where: { products: { store_id: store.store_id, sku } } })).reduce((sum: number, level: any) => sum + level.quantity_on_hand, 0);
  const batchesOf = async (store: WorldStore, sku: string): Promise<any[]> =>
    (await w.db().inventory_batches.findMany({ where: { products: { store_id: store.store_id, sku } }, orderBy: { batch_number: 'asc' } })).map((b: any) => ({
      batch: b.batch_number, quantity: b.quantity, made: b.manufacturing_date?.toISOString().slice(0, 10) ?? null, expires: b.expiration_date?.toISOString().slice(0, 10) ?? null,
    }));
  const adjustmentsOf = (store: WorldStore, sku: string): Promise<any[]> =>
    w.db().inventory_adjustments.findMany({ where: { products: { store_id: store.store_id, sku } }, include: { inventory_batches: true }, orderBy: { id: 'asc' } });
  const cardOf = async (run: any): Promise<any> =>
    (await w.db().import_decisions.findMany({ where: { run_id: run.id, kind: 'document_total', status: { not: 'obsolete' } } })).find((d: any) => d.suggested?.column === 'batches') ?? null;
  const outcomes = async (run: any): Promise<[string, string | null][]> =>
    (await w.db().import_row_outcomes.findMany({ where: { run_id: run.id }, orderBy: [{ table_key: 'asc' }, { row_number: 'asc' }] })).map((o: any) => [o.outcome, o.failure_code]);
  const actions = async (run: any): Promise<string[]> => (await w.rows(run)).map((row) => row.action);

  /** A store whose flow approves every adjustment. */
  const govern = async (store: WorldStore): Promise<void> => {
    await w.db().stores.update({ where: { id: store.store_id }, data: { industries: ['administration'] } });
    const definition = await w.db().workflow_definitions.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, key: `govern-${w.uid()}`.slice(0, 80), created_by_user_id: store.user_id, name: 'Aprobar ajustes de inventario', status: 'active' },
    });
    const version = await w.db().workflow_versions.create({
      data: {
        store_id: store.store_id, definition_id: definition.id, version: 1, published_by_user_id: store.user_id, schema_version: 'vendix.workflow/v1',
        definition: { governs: { operation: 'inventory_adjustment.create', min_amount: 0 } }, definition_hash: 'b'.repeat(64),
      },
    });
    await w.db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
  };
  /** Cost of a product now. */
  const costOf = async (store: WorldStore, sku: string): Promise<number> =>
    Number((await w.db().products.findFirstOrThrow({ where: { store_id: store.store_id, sku } })).cost_price);
  /** Entries of the inventory of a store, once the listeners of its events are done. */
  const entriesOf = async (store: WorldStore, expected: number): Promise<any[]> => {
    const read = () => w.db().accounting_entries.findMany({ where: { organization_id: store.organization_id }, include: { accounting_entry_lines: true }, orderBy: { id: 'asc' } });
    for (let i = 0; i < 100 && (await read()).length < expected; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    return read();
  };
  const debitOf = (entry: any): number => entry.accounting_entry_lines.reduce((sum: number, line: any) => sum + Number(line.debit_amount), 0);

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start([InventoryCostingModule]);
  });
  afterAll(() => w.stop());

  it('un producto con 2 lotes de 30 y 20 queda con 50 unidades y los dos vencimientos; deshacer lo deja en 0 y «Actualizar» con el mismo archivo lo vuelve a cargar', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const sheets = [batches(...two(sku, main.code)), products(sku)];
    const run = await w.preview(store, sheets);
    expect(await actions(run)).toEqual(['create', 'create', 'create']);
    expect(await cardOf(run)).toBeNull();
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });

    const loaded = [
      { batch: 'L1', quantity: 30, made: '2026-01-10', expires: '2027-01-10' },
      { batch: 'L2', quantity: 20, made: '2026-03-15', expires: '2027-09-15' },
    ];
    expect(await units(store, sku)).toBe(50);
    expect(await batchesOf(store, sku)).toEqual(loaded);
    expect((await adjustmentsOf(store, sku)).map((a) => [a.inventory_batches?.batch_number, a.quantity_change, a.location_id])).toEqual([['L1', 30, main.id], ['L2', 20, main.id]]);
    // One row, one batch, one record of the import.
    expect(await w.items(run, 'inventory_batches')).toHaveLength(2);

    expect(await w.undo(store, run)).toBe('reverted');
    expect(await units(store, sku)).toBe(0);
    expect((await batchesOf(store, sku)).map((b) => b.quantity)).toEqual([0, 0]);

    // The product the undo archived is «Ya existe»: with «Actualizar» it comes back, and its batches with it.
    const again = await w.preview(store, sheets);
    expect(await actions(again)).toEqual(['error', 'error', 'skip']);
    const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: again.id, target_key: 'products' } });
    const { revision } = await w.db().import_runs.findUniqueOrThrow({ where: { id: again.id } });
    await w.inStore(store, () => w.app.get(ImportStagingService, { strict: false }).setExistingChoices(again.public_id, table.id, { revision, choice: 'update' }));
    expect((await actions(again)).slice(0, 2)).toEqual(['create', 'create']);
    expect(await w.load(store, again)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await units(store, sku)).toBe(50);
    expect(await batchesOf(store, sku)).toEqual(loaded);
  });

  it('el mismo lote en dos bodegas: entra una vez, la otra fila sale con su motivo y no se suma', async () => {
    const { store, main } = await booked();
    const north = await place(store, 'N1');
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches({ sku, batch: 'L1', location: main.code, quantity: 30 }, { sku, batch: 'L1', location: north.code, quantity: 20 })]);
    expect(await actions(run)).toEqual(['create', 'create', 'error']);
    const repeated = (await w.rows(run))[2].errors[0];
    expect(repeated).toMatchObject({ code: 'batch_repeated', field: 'batch', severity: 'error' });
    expect(repeated.message).toContain('«L1» de este producto ya viene en la fila 2');

    await w.load(store, run);
    expect(await units(store, sku)).toBe(30);
    expect(await batchesOf(store, sku)).toMatchObject([{ batch: 'L1', quantity: 30 }]);
    // What the historical file says of the row (D21).
    expect(await outcomes(run)).toEqual([['created', null], ['created', null], ['error', 'batch_repeated']]);
    expect(importNotLoadedText('error', 'batch_repeated')).toContain('escríbelo con otro número');
  });

  it('el mismo lote en dos hojas también se repite', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [
      products(sku), batches({ sku, batch: 'L1', location: main.code, quantity: 30 }), batches({ sku, batch: 'L1', location: main.code, quantity: 5 }),
    ]);
    expect(await w.codes(run)).toEqual([expect.anything(), [], ['batch_repeated']]);
    await w.load(store, run);
    expect(await units(store, sku)).toBe(30);
  });

  it('media unidad o un vencimiento anterior a la fabricación no entran, ni se redondean; el otro lote sí', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [
      products(sku),
      batches(
        { sku, batch: 'L1', location: main.code, quantity: 30, manufacturing_date: '2026-01-10', expiration_date: '2027-01-10' },
        { sku, batch: 'L2', location: main.code, quantity: 10.5, manufacturing_date: '2026-01-10', expiration_date: '2027-01-10' },
        { sku, batch: 'L3', location: main.code, quantity: 7, manufacturing_date: '2026-05-01', expiration_date: '2026-04-01' },
      ),
    ]);
    const rows = await w.rows(run);
    expect(rows.map((row) => row.action)).toEqual(['create', 'create', 'error', 'error']);
    expect(rows[2].errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'quantity', severity: 'error' })]));
    expect(rows[3].errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'expiration_date', message: expect.stringContaining('después de la fabricación') })]));
    await w.load(store, run);
    expect(await units(store, sku)).toBe(30);
    expect((await batchesOf(store, sku)).map((b) => b.batch)).toEqual(['L1']);
    expect((await outcomes(run)).map(([outcome]) => outcome)).toEqual(['created', 'created', 'error', 'error']);
  });

  describe('la suma de los lotes y la existencia', () => {
    it('si suman lo mismo, no pregunta y las unidades entran una sola vez, por sus lotes', async () => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [stock({ sku, location: main.code, quantity: 50 }), batches(...two(sku, main.code)), products(sku)]);
      expect(await cardOf(run)).toBeNull();
      expect((await w.codes(run))[0]).toEqual(['stock_in_batches']);
      await w.load(store, run);
      expect(await units(store, sku)).toBe(50);
      expect((await outcomes(run))[0]).toEqual(['excluded', 'stock_in_batches']);
    });

    const differ = async () => {
      const { store, main } = await booked();
      const [sku, other] = [`P-${w.uid()}`, `Q-${w.uid()}`];
      const run = await w.preview(store, [
        products(sku, other), stock({ sku, location: main.code, quantity: 60 }, { sku: other, location: main.code, quantity: 8 }), batches(...two(sku, main.code)),
      ]);
      const card = await cardOf(run);
      expect(card).toMatchObject({ status: 'open', impact: 'high', options: [{ value: 'batches' }, { value: 'stock' }] });
      expect(card.suggested.details).toMatchObject({ reason: 'batches_differ', differences: [{ sku, stock: 60, batches: 50 }] });
      return { store, sku, other, run };
    };

    it('si no, pregunta aunque la hoja de productos venga de última', async () => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [batches(...two(sku, main.code)), stock({ sku, location: main.code, quantity: 60 }), products(sku)]);
      expect((await cardOf(run))?.suggested.details.differences).toEqual([{ sku, stock: 60, batches: 50, moved: false }]);
    });

    it('si no, pregunta; con «Cargar los lotes» queda la suma de los lotes', async () => {
      const { store, sku, other, run } = await differ();
      await w.answer(store, run, 'document_total', 'batches');
      expect(await cardOf(run)).toMatchObject({ status: 'resolved' });
      await w.load(store, run);
      expect([await units(store, sku), await units(store, other)]).toEqual([50, 8]);
      expect(await batchesOf(store, sku)).toHaveLength(2);
    });

    it('con «Cargar la existencia sin lote» queda la existencia, y los lotes salen con su motivo', async () => {
      const { store, sku, other, run } = await differ();
      await w.answer(store, run, 'document_total', 'stock');
      expect(await cardOf(run)).toMatchObject({ status: 'resolved' });
      await w.load(store, run);
      expect([await units(store, sku), await units(store, other)]).toEqual([60, 8]);
      expect(await batchesOf(store, sku)).toEqual([]);
      expect((await outcomes(run)).slice(-2)).toEqual([['excluded', 'batch_not_chosen'], ['excluded', 'batch_not_chosen']]);
    });
  });

  describe('un producto que se vende por kg y se guarda en g (u5-60)', () => {
    const cheese = async (stocked: string) => {
      for (const [code, name, factor_to_base] of [['g', 'Gramo', 1], ['kg', 'Kilogramo', 1000]] as const) {
        await w.db().units_of_measure.upsert({ where: { code }, create: { code, name, dimension: 'mass', factor_to_base, is_base: factor_to_base === 1 }, update: {} });
      }
      const { store, main } = await booked();
      const sku = `Q-${w.uid()}`;
      const own = { sku, location: main.code, unit_cost: 21_000 };
      const run = await w.preview(store, [
        batches({ ...own, batch: 'L1', quantity: '10 kg' }, { ...own, batch: 'L2', quantity: '2,5 kg' }),
        stock({ ...own, quantity: stocked }),
        {
          target: 'products',
          rows: [
            { name: 'Queso', sku, base_price: 32_000, cost_price: 21_000, stock_quantity: '', _unit: 'kg' },
            // Its decimals are what makes the review ask how the products of the list are sold.
            { name: 'Jamón', sku: `J-${w.uid()}`, base_price: 40_000, cost_price: 30_000, stock_quantity: '2,5', _unit: 'kg' },
          ],
        },
      ]);
      const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' } });
      const column_map = table.column_map.map((entry: any) =>
        entry.field === '_unit' ? { ...entry, header: 'Unidad', field: null } : entry.field === 'stock_quantity' ? { ...entry, movement: 'initial_stock' } : entry);
      await w.db().import_tables.update({ where: { id: table.id }, data: { column_map } });
      await w.answer(store, run, 'movement', 'initial_stock');
      const measure = (await w.db().import_decisions.findMany({ where: { run_id: run.id, kind: 'format', status: 'open' } })).find((d: any) => d.suggested?.column === 'measure');
      await w.answer(store, run, 'format', measure.options[0].value);
      return { store, sku, run };
    };

    it('10 kg y 2,5 kg en lotes son la existencia de 12,5 kg: no pregunta y entran 12.500 g una sola vez', async () => {
      const { store, sku, run } = await cheese('12,5 kg');
      expect(await cardOf(run)).toBeNull();
      expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect(await units(store, sku)).toBe(12_500);
      expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 10_000], ['L2', 2_500]]);
      expect(await costOf(store, sku)).toBe(21);
    });

    it.each([['batches', 12_500], ['stock', 15_000]])('si no suman lo mismo, pregunta en g; con «%s» quedan %i g', async (answer, grams) => {
      const { store, sku, run } = await cheese('15 kg');
      expect((await cardOf(run)).suggested.details.differences).toEqual([{ sku, stock: 15_000, batches: 12_500, moved: false }]);
      await w.answer(store, run, 'document_total', answer);
      await w.load(store, run);
      expect(await units(store, sku)).toBe(grams);
    });
  });

  describe('todos los lotes de un producto con error', () => {
    const rejected = async () => {
      const { store, main } = await booked();
      const [sku, other] = [`P-${w.uid()}`, `Q-${w.uid()}`];
      const bad = { location: main.code, manufacturing_date: '2026-05-01', expiration_date: '2026-04-01' };
      const run = await w.preview(store, [
        products(sku, other), stock({ sku, location: main.code, quantity: 50 }, { sku: other, location: main.code, quantity: 8 }),
        batches({ sku, batch: 'L1', quantity: 30, ...bad }, { sku, batch: 'L2', quantity: 20, ...bad }),
      ]);
      const card = await cardOf(run);
      expect(card).toMatchObject({ status: 'open', impact: 'high' });
      expect(card.suggested.details.differences).toEqual([{ sku, stock: 50, batches: 0, moved: false }]);
      expect(card.options[0].description).toContain('queda sin existencia');
      return { store, sku, other, run };
    };

    it('su existencia no entra callada: con «Cargar los lotes» queda en 0 y cada fila dice por qué', async () => {
      const { store, sku, other, run } = await rejected();
      await w.answer(store, run, 'document_total', 'batches');
      const codes = await w.codes(run);
      expect(codes[2]).toEqual(['stock_in_batches']);
      expect(codes.slice(-2)).toEqual(Array(2).fill([expect.anything(), 'batches_only']));
      await w.load(store, run);
      expect([await units(store, sku), await units(store, other)]).toEqual([0, 8]);
      expect((await outcomes(run)).map(([outcome]) => outcome)).toEqual(['created', 'created', 'excluded', 'created', 'error', 'error']);
    });

    it('con «Cargar la existencia sin lote» entran las 50, y los lotes conservan su error', async () => {
      const { store, sku, other, run } = await rejected();
      await w.answer(store, run, 'document_total', 'stock');
      await w.load(store, run);
      expect([await units(store, sku), await units(store, other)]).toEqual([50, 8]);
      expect(await batchesOf(store, sku)).toEqual([]);
      expect((await outcomes(run)).slice(-2).map(([outcome]) => outcome)).toEqual(['error', 'error']);
    });
  });

  describe('la «Cantidad» de Productos y los lotes', () => {
    const column = async (quantity: number) => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [{ ...products(sku), rows: [{ ...products(sku).rows[0], stock_quantity: quantity }] }, batches(...two(sku, main.code))]);
      const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' } });
      const column_map = table.column_map.map((entry: any) => (entry.field === 'stock_quantity' ? { ...entry, movement: 'initial_stock' } : entry));
      await w.db().import_tables.update({ where: { id: table.id }, data: { column_map } });
      // «¿Qué es la columna Cantidad?» → stock inicial, and everything is validated again.
      await w.answer(store, run, 'movement', 'initial_stock');
      return { store, sku, run };
    };

    it('si suman lo mismo, no pregunta y las 50 entran una sola vez, por sus lotes', async () => {
      const { store, sku, run } = await column(50);
      expect(await cardOf(run)).toBeNull();
      expect(await w.load(store, run)).toMatchObject({ counters: { errors: 0 } });
      expect(await units(store, sku)).toBe(50);
      expect((await adjustmentsOf(store, sku)).map((a) => a.inventory_batches?.batch_number)).toEqual(['L1', 'L2']);
    });

    it.each<[string, number, (string | undefined)[]]>([['batches', 50, ['L1', 'L2']], ['stock', 60, [undefined]]])('si no, pregunta; con «%s» quedan %i unidades', async (answer, left, loaded) => {
      const { store, sku, run } = await column(60);
      expect((await cardOf(run)).suggested.details.differences).toEqual([{ sku, stock: 60, batches: 50, moved: false }]);
      await w.answer(store, run, 'document_total', answer);
      await w.load(store, run);
      expect(await units(store, sku)).toBe(left);
      expect((await adjustmentsOf(store, sku)).map((a) => a.inventory_batches?.batch_number)).toEqual(loaded);
    });
  });

  it('una variante nueva de un producto que ya está en la tienda: el lote que ese producto ya tiene se dice en la revisión', async () => {
    const { store, main } = await booked();
    const parent = await w.product(store, { track_inventory: true });
    await w.db().product_variants.create({ data: { product_id: parent.id, sku: `V-${w.uid()}`, name: 'Talla S' } });
    await w.db().inventory_batches.create({ data: { product_id: parent.id, batch_number: 'L1', quantity: 5, quantity_used: 0, location_id: main.id } });
    const sku = `V-${w.uid()}`;
    const run = await w.preview(store, [
      { target: 'products', rows: [{ name: 'Talla M', sku, parent_sku: parent.sku, base_price: 10_000, cost_price: 4_000, variant_size: 'M' }] },
      batches(...two(sku, main.code)),
    ]);
    // «Ya existe» until the person says «Actualizar»: then its product gets the variant.
    const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' } });
    const { revision } = await w.db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
    await w.inStore(store, () => w.app.get(ImportStagingService, { strict: false }).setExistingChoices(run.public_id, table.id, { revision, choice: 'update' }));
    const reviewed = (await w.rows(run)).slice(1).map((row) => [row.action, row.errors.map((issue: any) => `${issue.code}: ${issue.message}`)]);
    expect(reviewed).toEqual([
      ['error', ['batch_exists: El lote «L1» de este producto ya está en tu tienda: escribe otro número de lote']],
      ['create', []],
    ]);
    await w.load(store, run);
    expect((await batchesOf(store, parent.sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 5], ['L2', 20]]);
  });

  describe('con un balance que ya incluía el inventario (D17 = «Sí»)', () => {
    const included = async () => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [
        { target: 'opening_balances', movement: 'opening_balance', date: '31/12/2026', rows: [{ account_code: '143505', debit: 200_000 }, { account_code: '370505', credit: 200_000 }] },
        products(sku), batches(...two(sku, main.code)),
      ]);
      const asked = await w.db().import_decisions.findFirstOrThrow({ where: { run_id: run.id, kind: 'opening_includes_subledgers', status: 'open' } });
      expect(asked.suggested.column).toBe('stock');
      const yes = asked.options.find((option: any) => String(option.value).startsWith('yes:'));
      await w.answer(store, run, 'opening_includes_subledgers', yes.value);
      expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect(await units(store, sku)).toBe(50);
      expect((await w.effects(run)).filter((e) => e.kind === 'accounting_entry' && e.ref_status === 'skipped_by_decision')).toHaveLength(2);
      return { store, sku, run };
    };

    it('deshacer solo el balance avisa de los lotes sin asiento, y «Deshacer también» se los lleva', async () => {
      const { store, sku, run } = await included();
      const { preview } = await w.undoPreview(store, run, ONLY('opening_balances'));
      expect(preview.soft_dependencies).toEqual([expect.objectContaining({ target: 'inventory_batches', count: 2, direction: 'opening_only' })]);
      expect(preview.notices.join(' ')).toContain('sin asiento porque el balance los incluía');
      expect(await w.undo(store, run, { ...ONLY('opening_balances'), include_soft: true } as ImportRevertRequest)).toBe('partially_reverted');
      expect(await units(store, sku)).toBe(0);
    });

    it('deshacer solo los lotes avisa que el balance los sigue mostrando', async () => {
      const { store, sku, run } = await included();
      const { preview } = await w.undoPreview(store, run, ONLY('inventory_batches'));
      expect(preview.soft_dependencies).toEqual([expect.objectContaining({ target: 'opening_balances', direction: 'subledger_only', included: ['inventory_batches'] })]);
      expect(preview.notices.join(' ')).toContain('El balance seguirá mostrando este inventario por $200.000');
      await w.undo(store, run, ONLY('inventory_batches'));
      expect(await units(store, sku)).toBe(0);
    });
  });

  it('deshacer solo Lotes no toca las existencias de los demás productos', async () => {
    const { store, main } = await booked();
    const [sku, other] = [`P-${w.uid()}`, `Q-${w.uid()}`];
    const run = await w.preview(store, [products(sku, other), stock({ sku: other, location: main.code, quantity: 8 }), batches(...two(sku, main.code))]);
    await w.load(store, run);
    expect([await units(store, sku), await units(store, other)]).toEqual([50, 8]);
    await w.undo(store, run, ONLY('inventory_batches'));
    expect([await units(store, sku), await units(store, other)]).toEqual([0, 8]);
  });

  it('un lote que ya se movió no se deshace; el otro sí', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches(...two(sku, main.code))]);
    await w.load(store, run);
    await w.db().inventory_batches.updateMany({ where: { products: { store_id: store.store_id, sku }, batch_number: 'L1' }, data: { quantity_used: 5 } });
    expect(await w.undo(store, run, ONLY('inventory_batches'))).toBe('partially_reverted');
    expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 30], ['L2', 0]]);
    expect(await units(store, sku)).toBe(30);
  });

  it('tienda que aprueba los ajustes: cargar lotes no espera aprobación, y deshacerlos sí, por las unidades de cada lote', async () => {
    const { store, main } = await booked();
    await govern(store);
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches(...two(sku, main.code))]);
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await units(store, sku)).toBe(50);
    expect(await w.db().workflow_approval_gates.count({ where: { store_id: store.store_id } })).toBe(0);

    const [first] = await adjustmentsOf(store, sku);
    const dto = { product_id: first.product_id, location_id: main.id, type: 'manual_correction', quantity_after: 0 };
    const gate = (own: object): Promise<any> =>
      w.inStore(store, async () => await w.app.get(InventoryAdjustmentsService, { strict: false }).adjustmentGateInput({ ...dto, ...own } as never));
    expect((await gate({ batch_id: first.batch_id })).context).toMatchObject({ quantity_change: -30 });
    expect((await gate({})).context).toMatchObject({ quantity_change: -50 });
    expect(await gate({ batch_id: 2_000_000_000 })).toBeNull();

    // Held until somebody approves it: nothing moves, and the run stays loaded.
    expect(await w.undo(store, run, ONLY('inventory_batches'))).toBe('completed');
    expect(await units(store, sku)).toBe(50);
    expect((await w.items(run, 'inventory_batches')).map((item) => [item.action, item.revert_status])).toEqual(Array(2).fill(['stock_set', 'blocked']));
  });

  it('una hoja de existencias sin lote sigue igual que hoy: sus ajustes no llevan lote', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), stock({ sku, location: main.code, quantity: 12 })]);
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await units(store, sku)).toBe(12);
    expect((await adjustmentsOf(store, sku)).map((a) => [a.batch_id, a.quantity_before, a.quantity_after])).toEqual([[null, 0, 12]]);
    expect(await batchesOf(store, sku)).toEqual([]);
    expect(await w.undo(store, run)).toBe('reverted');
    expect(await units(store, sku)).toBe(0);
  });

  describe('una hoja que mezcla filas con lote y sin lote', () => {
    /** 30 of L1, 10 without batch and 20 of L2, in that order, with the costs given. */
    const mixed = async (costs: [number, number, number] = [4_000, 4_000, 4_000], more: (sku: string, code: string) => WorldSheet[] = () => []) => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const [l1, l2] = two(sku, main.code);
      const run = await w.preview(store, [
        products(sku), ...more(sku, main.code),
        batches({ ...l1, unit_cost: costs[0] }, { sku, location: main.code, quantity: 10, unit_cost: costs[1] }, { ...l2, unit_cost: costs[2] }),
      ]);
      return { store, main, sku, run };
    };

    it('entran las 60 unidades, solo las suyas en cada lote, y deshacer deja todo en 0', async () => {
      const { store, sku, run } = await mixed();
      expect(await actions(run)).toEqual(['create', 'create', 'create', 'create']);
      expect(await cardOf(run)).toBeNull();
      expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      expect(await units(store, sku)).toBe(60);
      expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 30], ['L2', 20]]);
      expect((await adjustmentsOf(store, sku)).map((a) => [a.inventory_batches?.batch_number ?? null, a.adjustment_type, a.quantity_before, a.quantity_change])).toEqual([
        ['L1', 'initial_load', 0, 30], [null, 'initial_load', 0, 10], ['L2', 'initial_load', 0, 20],
      ]);
      expect(await w.items(run, 'inventory_batches')).toHaveLength(3);
      expect(await outcomes(run)).toEqual(Array(4).fill(['created', null]));

      expect(await w.undo(store, run)).toBe('reverted');
      expect(await units(store, sku)).toBe(0);
      expect((await batchesOf(store, sku)).map((b) => b.quantity)).toEqual([0, 0]);
    });

    it('con costos distintos, el costo queda en el promedio y deshacer solo los lotes lo devuelve', async () => {
      const { store, sku, run } = await mixed([4_000, 7_000, 5_000]);
      await w.load(store, run);
      // (30 × 4.000 + 10 × 7.000 + 20 × 5.000) / 60
      expect(await costOf(store, sku)).toBeCloseTo(4_833.33, 1);
      await w.undo(store, run, ONLY('inventory_batches'));
      expect((await w.items(run, 'inventory_batches')).map((item) => item.revert_status)).toEqual(Array(3).fill('reverted'));
      expect(await units(store, sku)).toBe(0);
      expect(await costOf(store, sku)).toBe(4_000);
    });

    it('las unidades sin lote cuentan en la suma: 60 en la hoja de existencias no preguntan; 50 sí', async () => {
      const fits = await mixed(undefined, (sku, code) => [stock({ sku, location: code, quantity: 60 })]);
      expect(await cardOf(fits.run)).toBeNull();
      await w.load(fits.store, fits.run);
      expect(await units(fits.store, fits.sku)).toBe(60);

      const differs = await mixed(undefined, (sku, code) => [stock({ sku, location: code, quantity: 50 })]);
      expect((await cardOf(differs.run)).suggested.details.differences).toEqual([{ sku: differs.sku, stock: 50, batches: 60, moved: false }]);
      await w.answer(differs.store, differs.run, 'document_total', 'stock');
      await w.load(differs.store, differs.run);
      expect(await units(differs.store, differs.sku)).toBe(50);
      expect((await outcomes(differs.run)).slice(-3)).toEqual(Array(3).fill(['excluded', 'batch_not_chosen']));
    });

    it('un producto que solo viene sin lote entra; con fecha y sin número es error, y repetido en la misma bodega también', async () => {
      const { store, main } = await booked();
      const [plain, dated, twice] = [`A-${w.uid()}`, `B-${w.uid()}`, `C-${w.uid()}`];
      const run = await w.preview(store, [
        products(plain, dated, twice),
        batches(
          { sku: plain, batch: '', location: main.code, quantity: 7, expiration_date: '' },
          { sku: dated, batch: '', location: main.code, quantity: 5, expiration_date: '2027-01-10' },
          { sku: twice, batch: '', location: main.code, quantity: 3, expiration_date: '' },
          { sku: twice, batch: '', location: main.code, quantity: 4, expiration_date: '' },
        ),
      ]);
      expect((await w.codes(run)).slice(3)).toEqual([[], ['required'], [], ['duplicate']]);
      expect((await w.rows(run))[6].errors[0].message).toContain('sin lote en la misma bodega en la fila 4');
      await w.load(store, run);
      expect([await units(store, plain), await units(store, dated), await units(store, twice)]).toEqual([7, 0, 3]);
    });

    it('en una tienda que aprueba los ajustes, aprobar todo deshace cada fila una sola vez', async () => {
      const { store, sku, run } = await mixed();
      await govern(store);
      await w.load(store, run);
      const undo = w['undoService'];
      expect(await w.inStore(store, () => undo.requestApproval(run.public_id, ONLY('inventory_batches')))).toMatchObject({ required: 3, pending: 3 });
      await w.db().workflow_approval_gates.updateMany({ where: { store_id: store.store_id }, data: { status: 'approved' } });
      await w.undo(store, run, ONLY('inventory_batches'));
      expect(await units(store, sku)).toBe(0);
      expect((await w.items(run, 'inventory_batches')).map((item) => item.revert_status)).toEqual(Array(3).fill('reverted'));
      expect((await adjustmentsOf(store, sku)).slice(3).map((a) => [a.inventory_batches?.batch_number ?? null, a.quantity_change])).toEqual([['L2', -20], [null, -10], ['L1', -30]]);
    });
  });

  describe('deshacer con aprobación, lote por lote', () => {
    const asked = async () => {
      const { store, main } = await booked();
      await govern(store);
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [products(sku), batches(...two(sku, main.code))]);
      await w.load(store, run);
      await w.inStore(store, () => w['undoService'].requestApproval(run.public_id, ONLY('inventory_batches')));
      const gates = await w.db().workflow_approval_gates.findMany({ where: { store_id: store.store_id }, orderBy: { id: 'asc' } });
      expect(gates).toHaveLength(2);
      const l1 = (await w.db().inventory_batches.findFirstOrThrow({ where: { batch_number: 'L1', products: { store_id: store.store_id, sku } } })).id;
      return { store, sku, run, of: (first: boolean) => gates.find((gate: any) => (gate.request.args[0].batch_id === l1) === first) };
    };
    const set = (gate: any, status: string) => w.db().workflow_approval_gates.update({ where: { id: gate.id }, data: { status } });

    it('con las dos aprobadas, cada lote queda en 0 una sola vez', async () => {
      const { store, sku, run, of } = await asked();
      await set(of(true), 'approved');
      await set(of(false), 'approved');
      await w.undo(store, run, ONLY('inventory_batches'));
      expect((await batchesOf(store, sku)).map((b) => b.quantity)).toEqual([0, 0]);
      expect(await units(store, sku)).toBe(0);
      expect(await adjustmentsOf(store, sku)).toHaveLength(4);
      const spent = await w.db().workflow_approval_gates.findMany({ where: { store_id: store.store_id } });
      expect(spent.map((gate: any) => [gate.status, gate.consumed_at !== null])).toEqual(Array(2).fill(['approved', true]));
    });

    it('con L2 aprobado y L1 rechazado, sale L2 y L1 se queda', async () => {
      const { store, sku, run, of } = await asked();
      await set(of(true), 'rejected');
      await set(of(false), 'approved');
      await w.undo(store, run, ONLY('inventory_batches'));
      expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 30], ['L2', 0]]);
      expect(await units(store, sku)).toBe(30);
    });
  });

  describe('el dinero de los lotes', () => {
    it('30 y 20 a $4.000 dejan $200.000 en los asientos, y deshacer los reversa', async () => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const run = await w.preview(store, [products(sku), batches(...two(sku, main.code))]);
      await w.load(store, run);
      const loaded = await entriesOf(store, 2);
      expect(loaded.map(debitOf)).toEqual([120_000, 80_000]);
      await w.undo(store, run, ONLY('inventory_batches'));
      const all = await entriesOf(store, 4);
      expect(all).toHaveLength(4);
      expect(all.slice(2).map((entry) => entry.reversal_of_entry_id).sort()).toEqual(loaded.map((entry) => entry.id).sort());
      // Account by account, nothing is left.
      const left = new Map<number, number>();
      for (const line of all.flatMap((entry) => entry.accounting_entry_lines)) {
        left.set(line.account_id, (left.get(line.account_id) ?? 0) + Number(line.debit_amount) - Number(line.credit_amount));
      }
      expect([...left.values()].every((amount) => amount === 0)).toBe(true);
    });

    it('dos lotes con costos distintos: el producto queda en $4.400 y deshacer lo devuelve a $4.000', async () => {
      const { store, main } = await booked();
      const sku = `P-${w.uid()}`;
      const [l1, l2] = two(sku, main.code);
      const run = await w.preview(store, [products(sku), batches({ ...l1, unit_cost: 4_000 }, { ...l2, unit_cost: 5_000 })]);
      await w.load(store, run);
      expect(await costOf(store, sku)).toBe(4_400);
      await w.undo(store, run, ONLY('inventory_batches'));
      expect(await units(store, sku)).toBe(0);
      expect(await costOf(store, sku)).toBe(4_000);
    });
  });

  it('si salieron unidades del producto en una bodega, sus lotes de esa bodega se quedan; los de otra se deshacen', async () => {
    const { store, main } = await booked();
    const north = await place(store, 'N1');
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches(...two(sku, main.code), { sku, batch: 'L3', location: north.code, quantity: 5 })]);
    await w.load(store, run);
    const l1 = await w.db().inventory_batches.findFirstOrThrow({ where: { batch_number: 'L1', products: { store_id: store.store_id, sku } } });
    await w.inStore(store, () =>
      w.app.get(InventoryAdjustmentsService, { strict: false }).createAdjustment({ product_id: l1.product_id, location_id: main.id, batch_id: l1.id, type: 'damage', quantity_after: 25 } as never),
    );
    await w.undo(store, run, ONLY('inventory_batches'));
    expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L1', 25], ['L2', 20], ['L3', 0]]);
    expect((await w.items(run, 'inventory_batches')).map((item) => item.revert_reason)).toEqual(['stock_moved_after', 'stock_moved_after', null]);
  });

  it('un lote agotado (0 unidades) no es un error: queda fuera con su motivo', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches(...two(sku, main.code), { sku, batch: 'L0', location: main.code, quantity: 0 })]);
    expect((await w.rows(run)).map((row) => [row.action, row.errors.map((e: any) => e.code)]).slice(1)).toEqual([['create', []], ['create', []], ['skip', ['batch_empty']]]);
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect(await units(store, sku)).toBe(50);
    expect((await outcomes(run)).at(-1)).toEqual(['excluded', 'batch_empty']);
  });

  it('si alguien crea el mismo lote justo al escribirlo, la fila dice que ya existe y no queda nada de ella', async () => {
    const { store, main } = await booked();
    const sku = `P-${w.uid()}`;
    const run = await w.preview(store, [products(sku), batches(...two(sku, main.code))]);
    const proto = InventoryBatchesImportTarget.prototype as any;
    const real = proto.batchNumbered;
    let asked = 0;
    // The second look at L1 is the one of the write: whoever wins the race wrote it right after.
    const spy = jest.spyOn(proto, 'batchNumbered').mockImplementation(async function (this: unknown, ...args: any[]) {
      const found = await real.apply(this, args);
      if (args[3] === 'L1' && (asked += 1) === 2) {
        await args[0].inventory_batches.create({ data: { product_id: args[2], batch_number: 'L1', quantity: 0, location_id: main.id } });
      }
      return found;
    });
    try {
      await w.load(store, run);
    } finally {
      spy.mockRestore();
    }
    expect(asked).toBe(2);
    expect((await outcomes(run)).slice(-2)).toEqual([['error', 'batch_exists'], ['created', null]]);
    expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity])).toEqual([['L2', 20]]);
    expect(await units(store, sku)).toBe(20);
  });

  describe('«Dividir en 2 importaciones» (§12.1)', () => {
    /** The cut at the end of the analysis, as if the file had 50.001 rows. */
    const divide = async (store: WorldStore, run: any): Promise<[any, any]> => {
      const split = w.app.get(ImportSplitService, { strict: false });
      const split_group_id = randomUUID();
      await w.db().import_runs.update({ where: { id: run.id }, data: { status: 'analyzing', split_group_id, split_part: 1 } });
      const counts = ['stagedRows', 'loadRows'].map((count) => jest.spyOn(split as any, count).mockResolvedValue(50_001));
      try {
        expect(await w.inStore(store, () => split.closeStructure({ id: run.id }))).toMatchObject({ kind: 'split' });
      } finally {
        for (const count of counts) count.mockRestore();
      }
      await w.db().import_runs.update({ where: { id: run.id }, data: { status: 'ready' } });
      const other = await w.db().import_runs.findFirstOrThrow({ where: { split_group_id, split_part: 2 } });
      for (const part of [run, other]) {
        for (const { id } of await w.db().import_tables.findMany({ where: { run_id: part.id }, orderBy: { id: 'asc' } })) {
          await w.inStore(store, () => w['validation'].revalidateTable(part, id));
        }
      }
      return [run, other];
    };
    /** Batches 30 + 20 of each product, all of L1 first: cut by the middle, each product would be in both parts. */
    const lots = (skus: string[], code: string): WorldSheet => batches(...[0, 1].flatMap((at) => skus.map((sku) => two(sku, code)[at])));
    const partsOf = async (parts: any[]): Promise<Map<string, Set<number>>> => {
      const out = new Map<string, Set<number>>();
      for (const [at, part] of parts.entries()) {
        for (const row of await w.db().import_staging_rows.findMany({ where: { run_id: part.id, table: { is: { target_key: { not: 'products' } } } } })) {
          out.set(row.data.sku, (out.get(row.data.sku) ?? new Set()).add(at + 1));
        }
      }
      return out;
    };

    it('los lotes de un producto y su existencia van a la misma parte: nadie pregunta algo falso y entran las 50 de cada uno, por lotes', async () => {
      const { store, main } = await booked();
      const skus = Array.from({ length: 6 }, () => `P-${w.uid()}`);
      const run = await w.preview(store, [products(...skus), stock(...skus.map((sku) => ({ sku, location: main.code, quantity: 50 }))), lots(skus, main.code)]);
      const parts = await divide(store, run);
      const where = await partsOf(parts);
      expect([...where.values()].every((found) => found.size === 1)).toBe(true);
      expect(new Set([...where.values()].flatMap((found) => [...found]))).toEqual(new Set([1, 2]));
      for (const part of parts) expect(await cardOf(part)).toBeNull();
      for (const part of parts) expect(await w.load(store, part)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      for (const sku of skus) {
        expect(await units(store, sku)).toBe(50);
        expect((await batchesOf(store, sku)).map((b) => [b.batch, b.quantity, b.expires])).toEqual([['L1', 30, '2027-01-10'], ['L2', 20, '2027-09-15']]);
      }
    });

    it('con «Cantidad» en Productos, los lotes de esos productos van con ella a la parte 1 y no entran 50 sin lote', async () => {
      const { store, main } = await booked();
      const [counted, others] = [[`A-${w.uid()}`, `B-${w.uid()}`], Array.from({ length: 8 }, () => `P-${w.uid()}`)];
      const sheet = products(...counted);
      const run = await w.preview(store, [
        { ...sheet, rows: sheet.rows.map((row) => ({ ...row, stock_quantity: 50 })) }, products(...others), lots([...others, ...counted], main.code),
      ]);
      const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' }, orderBy: { id: 'asc' } });
      await w.db().import_tables.update({
        where: { id: table.id },
        data: { column_map: table.column_map.map((entry: any) => (entry.field === 'stock_quantity' ? { ...entry, movement: 'initial_stock' } : entry)) },
      });
      await w.answer(store, run, 'movement', 'initial_stock');
      const parts = await divide(store, run);
      const where = await partsOf(parts);
      for (const sku of counted) expect(where.get(sku)).toEqual(new Set([1]));
      for (const part of parts) expect(await cardOf(part)).toBeNull();
      for (const part of parts) expect(await w.load(store, part)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      for (const sku of [...counted, ...others]) {
        expect(await units(store, sku)).toBe(50);
        expect((await batchesOf(store, sku)).map((b) => b.quantity)).toEqual([30, 20]);
      }
    });
  });
});

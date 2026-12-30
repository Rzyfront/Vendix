/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../../apply/import-apply.fakes-spec').bullmqDouble());

import { DefaultChartOfAccountsSeederService } from '../../../../../common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { InventoryAdjustmentsService } from '../../../inventory/adjustments/inventory-adjustments.service';
import { InventoryCostingModule } from '../../../inventory/shared/inventory-costing.module';
import { ImportWorld, type WorldSheet, type WorldStore } from '../../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { importNotLoadedText } from '../../outcomes/import-row-outcomes.labels';
import type { ImportRevertRequest } from '../../revert/import-revert.service';
import { ImportStagingService } from '../../staging/import-staging.service';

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
});

/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../../apply/import-apply.fakes-spec').bullmqDouble());

import { DefaultChartOfAccountsSeederService } from '../../../../../common/services/default-chart-of-accounts-seeder.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { InventoryCostingModule } from '../../../inventory/shared/inventory-costing.module';
import { ImportWorld, type WorldSheet, type WorldStore } from '../../apply/import-apply.load.fakes-spec';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import type { ImportRevertRequest } from '../../revert/import-revert.service';
import { ADVANCES_KIND } from '../../staging/staging.types';
import { LAYAWAY_ADVANCE_KEY } from './layaway-opening.import-target';

/**
 * u6-10 · planes separe con lo demás del mismo archivo, por la revisión real
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, PERLA-O6 c).
 *
 * Como dueño que sube un solo archivo con clientes, productos, inventario y
 * planes separe, quiero que cada plan encuentre a su cliente y su producto
 * aunque aún no existan, y poder deshacerlo todo de una vez.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/layaway/layaway-opening.staging.postgres.spec.ts
 */
describeDestructiveE2E('u6-10 · planes separe en la revisión real (Postgres)', () => {
  jest.setTimeout(240_000);
  useImportScope();
  const w = new ImportWorld();
  const CUTOFF = '31/12/2026';

  async function booked(): Promise<WorldStore & { code: string }> {
    const store = await w.createStore('u610', ['retail']);
    const own = <T>(token: any): T => w.app.get(token, { strict: false });
    const entity = await own<FiscalScopeService>(FiscalScopeService).resolveAccountingEntityForFiscal(store);
    await w.inStore(store, () => own<DefaultChartOfAccountsSeederService>(DefaultChartOfAccountsSeederService).seed(store));
    await w.db().fiscal_periods.create({
      data: { organization_id: store.organization_id, accounting_entity_id: entity.id, name: 'Diciembre 2026', start_date: new Date('2026-12-01'), end_date: new Date('2026-12-31'), status: 'open' },
    });
    const { account_code } = (await w.inStore(store, () => own<AccountMappingService>(AccountMappingService).resolveForPosting(store.organization_id, LAYAWAY_ADVANCE_KEY, store.store_id)))!;
    return { ...store, code: account_code as string };
  }
  const plans = (...rows: WorldSheet['rows']): WorldSheet => ({
    target: 'layaway_opening', movement: 'opening_balance', date: CUTOFF, rows: rows.map((row) => ({ total: 300_000, paid: 120_000, installment_date: '30/06/2027', ...row })),
  });
  const plansOf = (store: WorldStore) => w.db().layaway_plans.findMany({ where: { store_id: store.store_id }, include: { layaway_items: true }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    assertDisposableDatabase();
    await w.start([InventoryCostingModule]);
  });
  afterAll(() => w.stop());

  it('clientes, productos, inventario y planes en un archivo: cada plan encuentra lo que trae el archivo, y deshacer todo no deja nada', async () => {
    const store = await booked();
    const [sku, document_number] = [`TV-${w.uid()}`, w.digits()];
    const run = await w.preview(store, [
      { target: 'customers', rows: [{ first_name: 'Juan', last_name: 'Pérez', document_type: 'CC', document_number, email: `j-${w.uid()}@harness.test` }] },
      { target: 'products', rows: [{ name: `Televisor ${sku}`, sku, base_price: 300_000, cost_price: 100_000 }] },
      { target: 'inventory_adjustments', movement: 'initial_stock', rows: [{ sku, quantity: 1, unit_cost: 100_000 }] },
      plans({ plan_number: 'S-1', party_tax_id: document_number, product_sku: sku }),
    ]);
    // The preview reads the store as the file will leave it: no customer missing, no stock short.
    const { id: table_id } = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'layaway_opening' } });
    expect(await w.db().import_decisions.findMany({ where: { run_id: run.id, table_id, status: 'open' } })).toEqual([]);
    expect((await w.rows(run)).map((row) => row.action)).toEqual(['create', 'create', 'create', 'create']);

    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    const [plan] = await plansOf(store);
    const product = await w.db().products.findFirstOrThrow({ where: { store_id: store.store_id, sku } });
    const customer = await w.db().users.findFirstOrThrow({ where: { document_number, organization_id: store.organization_id } });
    expect([plan.state, plan.customer_id, plan.layaway_items.map((i: any) => i.product_id), Number(plan.remaining_amount)]).toEqual(['active', customer.id, [product.id], 180_000]);
    const level = () => w.db().stock_levels.findFirst({ where: { product_id: product.id } });
    expect(await level()).toMatchObject({ quantity_on_hand: 1, quantity_reserved: 1, quantity_available: 0 });

    const { preview } = await w.undoPreview(store, run);
    expect(preview.blocked_total).toBe(0);
    expect(await w.undo(store, run)).toBe('reverted');
    expect((await plansOf(store)).map((p: any) => p.state)).toEqual(['cancelled']);
    expect((await w.items(run)).every((item) => item.revert_status === 'reverted')).toBe(true);
    const left = await level();
    expect([left?.quantity_on_hand ?? 0, left?.quantity_reserved ?? 0]).toEqual([0, 0]);
  });

  it.each([
    ['un conteo de 1 sobre 5', 'stock_count', 1, ['layaway_stock']],
    ['un conteo de 5 sobre 5', 'stock_count', 5, []],
    ['una salida de 4', 'stock_adjustment', -4, ['layaway_stock']],
    ['una entrada de 1', 'stock_adjustment', 1, []],
  ] as const)('%s en el mismo archivo: el plan de 2 unidades ve lo que quedará', async (_what, movement, quantity, asked) => {
    const store = await booked();
    const juan = await w.customer(store);
    const tv = await w.product(store, { track_inventory: true });
    const { id: location_id } = await w.db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await w.db().stock_levels.create({ data: { product_id: tv.id, location_id, quantity_on_hand: 5, quantity_available: 5, quantity_reserved: 0 } });
    const run = await w.preview(store, [
      { target: 'inventory_adjustments', movement, rows: [{ sku: tv.sku, quantity }] },
      plans({ party_tax_id: juan.document_number, product_sku: tv.sku, quantity: 2 }),
    ]);
    const cards = await w.db().import_decisions.findMany({ where: { run_id: run.id, status: 'open', kind: 'layaway_stock' } });
    expect(cards.map((c: any) => c.kind)).toEqual(asked);
  });

  it('u6-39 · producto nuevo con Cantidad 3 y un conteo de 5 en el mismo archivo: hay 5, no 5 y otros 3', async () => {
    const store = await booked();
    const juan = await w.customer(store);
    const sku = `TV-${w.uid()}`;
    const run = await w.preview(store, [
      { target: 'products', rows: [{ name: `Televisor ${sku}`, sku, base_price: 300_000, cost_price: 100_000, stock_quantity: 3 }] },
      { target: 'inventory_adjustments', movement: 'stock_count', rows: [{ sku, quantity: 5 }] },
      plans({ plan_number: 'S-1', party_tax_id: juan.document_number, product_sku: sku, quantity: 5 }, { plan_number: 'S-2', party_tax_id: juan.document_number, product_sku: sku, quantity: 3 }),
    ]);
    const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' } });
    await w.db().import_tables.update({ where: { id: table.id }, data: { column_map: table.column_map.map((c: any) => (c.field === 'stock_quantity' ? { ...c, movement: 'initial_stock' } : c)) } });
    const counts = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'inventory_adjustments' } });
    await w.answer(store, run, 'column_movement', 'initial_stock');
    // As the target reads the staging, whatever the count sheet still asks.
    await w.db().import_staging_rows.updateMany({ where: { table_id: counts.id }, data: { action: 'update', status: 'valid', errors: [], data: { sku, quantity: 5 } } });
    const plansTable = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'layaway_opening' } });
    const cards = await w.inStore(store, () => (w.registry.require('layaway_opening') as any).decisionCards({ table_id: String(plansTable.id), decisions: {}, pass: new Map() }));
    const short = (cards as any[]).filter((c) => c.kind === 'layaway_stock');
    expect(short.map((c) => c.details.count)).toEqual([1]);
    expect(short[0].message).toContain('aparta 3 de');
    expect(short[0].message).toContain('hay 0 en una bodega de venta');
  });

  it('u6-39 · producto nuevo con Cantidad 3 y sus lotes de 2 y 1 en el mismo archivo: hay 3, no 6', async () => {
    const store = await booked();
    const juan = await w.customer(store);
    const sku = `TV-${w.uid()}`;
    const { code: location } = await w.db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    const run = await w.preview(store, [
      { target: 'products', rows: [{ name: `Televisor ${sku}`, sku, base_price: 300_000, cost_price: 100_000, stock_quantity: 3 }] },
      { target: 'inventory_batches', movement: 'initial_stock', rows: [{ sku, batch: 'L1', location, quantity: 2, unit_cost: 100_000 }, { sku, batch: 'L2', location, quantity: 1, unit_cost: 100_000 }] },
      plans({ plan_number: 'S-1', party_tax_id: juan.document_number, product_sku: sku, quantity: 4 }),
    ]);
    const table = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'products' } });
    await w.db().import_tables.update({ where: { id: table.id }, data: { column_map: table.column_map.map((c: any) => (c.field === 'stock_quantity' ? { ...c, movement: 'initial_stock' } : c)) } });
    await w.answer(store, run, 'column_movement', 'initial_stock');
    expect((await w.rows(run)).map((row) => row.action).slice(0, 3)).toEqual(['create', 'create', 'create']);
    const plansTable = await w.db().import_tables.findFirstOrThrow({ where: { run_id: run.id, target_key: 'layaway_opening' } });
    const cards = await w.inStore(store, () => (w.registry.require('layaway_opening') as any).decisionCards({ table_id: String(plansTable.id), decisions: {}, pass: new Map() }));
    const short = (cards as any[]).filter((c) => c.kind === 'layaway_stock');
    expect(short.map((c) => c.details.count)).toEqual([1]);
    expect(short[0].message).toContain('aparta 4 de');
    expect(short[0].message).toContain('hay 3 en una bodega de venta');
  });

  it('u6-39 · dos hojas de planes: la segunda ve lo que deja la primera con la respuesta de los anticipos', async () => {
    const store = await booked();
    const juan = await w.customer(store);
    const tv = await w.product(store, { track_inventory: true });
    const { id: location_id } = await w.db().inventory_locations.findFirstOrThrow({ where: { store_id: store.store_id } });
    await w.db().stock_levels.create({ data: { product_id: tv.id, location_id, quantity_on_hand: 1, quantity_available: 1, quantity_reserved: 0 } });
    const of = (plan_number: string, more: WorldSheet['rows'][number] = {}) => plans({ plan_number, party_tax_id: juan.document_number, product_sku: tv.sku, ...more });
    const run = await w.preview(store, [
      { target: 'opening_balances', movement: 'opening_balance', date: CUTOFF, rows: [{ account_code: '110505', debit: 120_000 }, { account_code: store.code, credit: 120_000 }] },
      of('S-1', { start_date: '05/01/2027' }),
      of('S-2'),
    ]);
    const open = async (): Promise<string[]> => (await w.db().import_decisions.findMany({ where: { run_id: run.id, status: 'open', kind: 'layaway_stock' } })).map((d: any) => d.kind);
    // Not answered yet, both would load and there is one unit.
    expect((await open()).length).toBe(1);
    await w.answer(store, run, ADVANCES_KIND, 'layaway');
    expect(await open()).toEqual([]);
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect((await plansOf(store)).map((p: any) => p.internal_notes.split('\n')[0])).toEqual(['Número original: S-2']);
  });

  describe('el inventario que aparta un plan del mismo archivo', () => {
    /** `known`: the store already had the product, so nothing else of the file ties its stock to the plan. */
    async function loaded(known = false) {
      const store = await booked();
      const juan = await w.customer(store);
      const sku = `TV-${w.uid()}`;
      if (known) await w.product(store, { sku, track_inventory: true, cost_price: 100_000 });
      const run = await w.preview(store, [
        ...(known ? [] : [{ target: 'products' as const, rows: [{ name: `Televisor ${sku}`, sku, base_price: 300_000, cost_price: 100_000 }] }]),
        { target: 'inventory_adjustments', movement: known ? 'stock_count' : 'initial_stock', rows: [{ sku, quantity: 1, unit_cost: 100_000 }] },
        plans({ party_tax_id: juan.document_number, product_sku: sku }),
      ]);
      expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
      const [plan] = await plansOf(store);
      const { id: product_id } = await w.db().products.findFirstOrThrow({ where: { store_id: store.store_id, sku } });
      const now = async () => {
        const level = await w.db().stock_levels.findFirst({ where: { product_id } });
        return [level?.quantity_on_hand, level?.quantity_reserved, (await plansOf(store))[0].state];
      };
      expect(await now()).toEqual([1, 1, 'active']);
      return { store, run, plan, now };
    }
    const only: ImportRevertRequest = { scope: 'modules', modules: ['inventory_adjustments'] };

    it('deshacer solo el inventario se bloquea y nombra el plan; nunca queda un plan sin su reserva', async () => {
      const { store, run, plan, now } = await loaded();
      const { preview } = await w.undoPreview(store, run, only, ['store:layaway:read']);
      expect([preview.to_revert, preview.blocked[0]?.revert_reason]).toEqual([0, 'stock_moved_after']);
      expect(preview.blocked_records?.map((r: { message?: string }) => r.message)).toEqual([expect.stringContaining(`Está apartado en el plan separe ${plan.plan_number}`)]);
      // Who cannot open Planes separe is not told which one.
      const { preview: unnamed } = await w.undoPreview(store, run, only);
      expect(unnamed.blocked_records?.map((r: { message?: string }) => r.message)).toEqual([expect.stringMatching(/^Está apartado en un plan separe:/)]);
      await w.undo(store, run, only).catch(() => undefined);
      expect(await now()).toEqual([1, 1, 'active']);
    });

    it.each(([
      ['tiene un abono', async (store: WorldStore, plan: any) => {
        const { layaways } = (w.registry.require('layaway_opening') as any).deps;
        const system = await w.db().system_payment_methods.create({ data: { name: `efectivo-${w.uid()}`, display_name: 'Efectivo', type: 'cash', provider: 'system' } });
        const { id: store_payment_method_id } = await w.db().store_payment_methods.create({ data: { store_id: store.store_id, system_payment_method_id: system.id } });
        await w.inStore(store, () => layaways.makePayment(plan.id, { amount: 10_000, store_payment_method_id }));
      }],
      ['tiene su mes cerrado', (store: WorldStore) => w.db().fiscal_periods.updateMany({ where: { organization_id: store.organization_id }, data: { status: 'closed' } })],
      ['su asiento está conciliado', async (store: WorldStore, plan: any) => {
        const { id: accounting_entry_id } = await w.db().accounting_entries.findFirstOrThrow({ where: { organization_id: store.organization_id, source_type: 'import_opening_layaway', source_id: plan.id } });
        const bank = await w.db().bank_accounts.create({ data: { organization_id: store.organization_id, store_id: store.store_id, name: 'Banco', bank_name: 'Banco', account_number: w.digits() } });
        const { id: reconciliation_id } = await w.db().bank_reconciliations.create({ data: { bank_account_id: bank.id, period_start: new Date('2026-12-01'), period_end: new Date('2026-12-31'), opening_balance: 0, statement_balance: 0 } });
        await w.db().bank_reconciliation_adjustments.create({ data: { reconciliation_id, concept: 'comision', status: 'approved', amount: 1, accounting_entry_id } });
      }],
    ] as [string, (store: WorldStore, plan: any) => Promise<unknown>][]).flatMap(([what, hold]) => [false, true].map((known) => [what, known ? 'que ya existía' : 'del mismo archivo', known, hold] as const)))('si el plan no se puede deshacer porque %s, el inventario de su producto %s tampoco sale, y la vista previa lo anuncia igual', async (_what, _where, known, hold) => {
      const { store, run, plan, now } = await loaded(known);
      await hold(store, plan);
      const { preview } = await w.undoPreview(store, run);
      await w.undo(store, run).catch(() => undefined);
      expect(await now()).toEqual([1, 1, 'active']);
      const items = await w.items(run);
      expect(preview.to_revert).toBe(items.filter((i) => i.revert_status === 'reverted').length);
      expect(preview.blocked_total).toBe(items.filter((i) => i.revert_status === 'blocked').length);
      expect(items.filter((i) => ['inventory_adjustments', 'layaway_opening'].includes(i.entity)).map((i) => i.revert_status)).toEqual(['blocked', 'blocked']);
    });
  });

  it('balance de $170.000 con $50.000 en saldos y $120.000 en planes: una sola tarjeta, recomendada «los dos», y nada se cuenta dos veces', async () => {
    const store = await booked();
    const juan = await w.customer(store);
    const tv = await w.product(store, { track_inventory: false });
    const run = await w.preview(store, [
      { target: 'opening_balances', movement: 'opening_balance', date: CUTOFF, rows: [{ account_code: '110505', debit: 170_000 }, { account_code: store.code, credit: 170_000 }] },
      { target: 'wallets_opening', movement: 'opening_balance', date: CUTOFF, rows: [{ party_tax_id: juan.document_number, balance: 50_000 }] },
      plans({ party_tax_id: juan.document_number, product_sku: tv.sku }),
    ]);
    const asked = await w.db().import_decisions.findMany({ where: { run_id: run.id, kind: ADVANCES_KIND } });
    expect(asked.map((d: any) => [d.status, d.table_id, d.suggested.value, d.suggested.details.wallets, d.suggested.details.layaway])).toEqual([['open', null, 'both', 50_000, 120_000]]);
    await w.answer(store, run, ADVANCES_KIND, 'both');
    expect(await w.load(store, run)).toMatchObject({ status: 'completed', counters: { errors: 0 } });
    expect((await plansOf(store)).length).toBe(1);
    expect((await w.db().accounting_entries.findMany({ where: { organization_id: store.organization_id } })).map((e: any) => e.source_type)).toEqual([expect.stringMatching(/^(?!import_opening_(wallet|layaway))/)]);
  });
});

import { balanceBeforeItsStock } from './import-apply-order';

/** u5-61 · con «Sí», el balance se carga antes que el inventario que ya incluye (PERLA-ASIENTOS 4). */
describe('orden del balance y su inventario', () => {
  const table = (target_key: string, extra: object = {}) => ({ target_key, status: 'ready', movement: null, column_movements: [], ...extra }) as any;
  const stock = (target_key = 'inventory_adjustments', extra: object = {}) => table(target_key, { movement: 'initial_stock', ...extra });
  const order = async (tables: any[], value: string | undefined = 'yes:60.00:60.00') =>
    (await balanceBeforeItsStock(tables, async () => ({ 'opening_includes_subledgers:stock': value }))).map((t) => t.target_key);

  it('los clientes y proveedores que el balance busca siguen antes; la columna «Cantidad» de Productos también cuenta', async () => {
    const usual = [table('suppliers'), table('customers'), table('products', { column_movements: ['initial_stock'] }), stock(), table('opening_balances'), table('journal_entries')];
    expect(await order(usual)).toEqual(['suppliers', 'customers', 'opening_balances', 'products', 'inventory_adjustments', 'journal_entries']);
  });

  it.each(['inventory_batches', 'org_inventory_adjustments'])('también para %s', async (target) => {
    expect(await order([table('products'), stock(target), table('opening_balances')])).toEqual(['products', 'opening_balances', target]);
  });

  it('las cuentas del balance van con él', async () => {
    expect(await order([stock(), table('chart_of_accounts'), table('opening_balances')])).toEqual(['chart_of_accounts', 'opening_balances', 'inventory_adjustments']);
  });

  it.each([
    ['«No»', [stock(), table('opening_balances')], 'no'],
    ['sin respuesta', [stock(), table('opening_balances')], ''],
    ['un conteo', [stock('inventory_adjustments', { movement: 'stock_count' }), table('opening_balances')], undefined],
    ['sin balance', [stock(), table('journal_entries')], undefined],
    ['el balance ya terminó', [stock(), table('opening_balances', { status: 'failed' })], undefined],
    ['el inventario ya terminó', [stock('inventory_adjustments', { status: 'applied' }), table('opening_balances')], undefined],
  ])('%s: el orden no cambia', async (_name, tables, value) => {
    expect(await balanceBeforeItsStock(tables, async () => ({ 'opening_includes_subledgers:stock': value ?? 'yes:60.00:60.00' }))).toBe(tables);
  });
});

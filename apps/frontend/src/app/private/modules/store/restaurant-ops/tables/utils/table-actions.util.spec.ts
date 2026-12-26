import type { Table } from '../interfaces';
import {
  accountStateFromSummary,
  allowedAccountActions,
  buildTableAccountActions,
  buildTableStateActions,
  permissionCheck,
  TableAccountState,
  tablesWithActions,
} from './table-actions.util';

const state = (patch: Partial<TableAccountState> = {}): TableAccountState => ({
  checkoutEnabled: true,
  canChargeToRoom: true,
  hasItems: true,
  canPrint: true,
  pendingFire: 2,
  split: false,
  settled: false,
  paidReason: 'La cuenta ya está pagada',
  pendingBalance: 0,
  addItemsBlockedReason: null,
  hasCustomer: false,
  ...patch,
});
const table = (patch: Partial<Table> = {}): Table =>
  ({ id: 1, name: 'Mesa 1', status: 'available', active_session: null, ...patch }) as Table;
const occupied = (patch: object = {}): Table =>
  table({
    status: 'occupied',
    active_session: {
      id: 10, order_id: 100, opened_by: 1, waiter: null, opened_at: '', closed_at: null, guest_count: 1,
      account: {
        item_count: 3, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
        money: { grand_total: 100, balance_due: 100, payment_state: 'unpaid' },
        ...patch,
      },
    },
  });
const all = () => true;
const ids = (actions: { id: string }[]) => actions.map((a) => a.id);
const reason = (patch: Partial<TableAccountState>, id: string) => {
  const action = buildTableAccountActions(state(patch)).find((a) => a.id === id)!;
  return action.disabled ? action.disabledReason : null;
};

describe('acciones de una mesa (QUI-1389)', () => {
  it('cuenta abierta: todas las acciones, en el orden del ticket', () => {
    expect(ids(buildTableAccountActions(state()))).toEqual([
      'pay', 'add-items', 'fire', 'split', 'room-charge', 'transfer', 'customer', 'print',
      'view-order', 'table-status', 'history', 'close',
    ]);
  });

  it('sin cobro en mesa ni hotelería no ofrece cobrar, dividir ni cargar a habitación', () => {
    const actions = ids(buildTableAccountActions(state({ checkoutEnabled: false, canChargeToRoom: false })));
    expect(actions).not.toContain('pay');
    expect(actions).not.toContain('split');
    expect(actions).not.toContain('room-charge');
  });

  it('toda acción apagada dice por qué', () => {
    const cases: Partial<TableAccountState>[] = [
      { hasItems: false, canPrint: false, pendingFire: 0 },
      { settled: true },
      { split: true, addItemsBlockedReason: 'Cuenta dividida' },
      { pendingBalance: 50 },
    ];
    for (const patch of cases) {
      for (const action of buildTableAccountActions(state(patch))) {
        if (action.disabled) expect(action.disabledReason).withContext(action.id).toBeTruthy();
      }
    }
    expect(reason({ hasItems: false }, 'pay')).toBe('La cuenta no tiene productos');
    expect(reason({ settled: true }, 'pay')).toBe('La cuenta ya está pagada');
    expect(reason({ split: true, settled: true }, 'split')).toBeNull();
    expect(reason({ pendingBalance: 50 }, 'room-charge')).toContain('ya tiene pagos');
    expect(reason({ pendingBalance: 50 }, 'pay')).toBeNull();
  });

  it('mesa sin cuenta: lo que corresponde a su estado', () => {
    expect(ids(buildTableStateActions(table(), all))).toEqual(['open', 'status']);
    expect(ids(buildTableStateActions(table({ status: 'occupied' }), all))).toEqual(['open', 'status']);
    expect(ids(buildTableStateActions(table({ status: 'cleaning' }), all))).toEqual(['release']);
    expect(ids(buildTableStateActions(table({ status: 'reserved', pending_bookings: [{} as never] }), all)))
      .toEqual(['seat']);
    const empty = buildTableStateActions(table({ status: 'reserved' }), all);
    expect(ids(empty)).toEqual(['seat', 'status']);
    expect(empty[0].disabledReason).toBeTruthy();
    expect(buildTableStateActions(occupied(), all)).toEqual([]);
  });

  it('cada persona ve solo lo que ya puede hacer', () => {
    const actions = buildTableAccountActions(state());
    const see = (...permissions: string[]) =>
      ids(allowedAccountActions(actions, permissionCheck(permissions, [])));
    expect(see('store:pos:access')).toEqual([]);
    expect(see('store:table_sessions:read')).toEqual(['room-charge']);
    expect(see('store:table_sessions:read', 'store:tables:update')).toEqual(['room-charge', 'table-status', 'history']);
    expect(see('store:table_sessions:read', 'store:pos:access')).toContain('pay');
    expect(see('store:table_sessions:read', 'store:table_sessions:update')).not.toContain('pay');
    expect(see('store:table_sessions:read', 'store:kitchen_fire:create')).not.toContain('fire');
    expect(see('store:table_sessions:read', 'store:kitchen_fire:create', 'store:kitchen_fire:read'))
      .toContain('fire');
    expect(allowedAccountActions(actions, permissionCheck([], ['super_admin'])).length).toBe(actions.length);
  });

  it('el «⋯» sale solo donde hay algo que hacer', () => {
    const floor = [table(), { ...occupied(), id: 2 }, table({ id: 3, status: 'cleaning' })];
    expect([...tablesWithActions(floor, all)]).toEqual([1, 2, 3]);
    expect([...tablesWithActions(floor, permissionCheck(['store:table_sessions:read'], []))]).toEqual([2]);
    expect([...tablesWithActions(floor, permissionCheck([], []))]).toEqual([]);
  });

  it('el resumen del plano da el estado provisional', () => {
    const store = { checkoutEnabled: true, canChargeToRoom: false };
    expect(accountStateFromSummary(occupied(), store)).toEqual(
      jasmine.objectContaining({ hasItems: true, settled: false, pendingFire: 0 }),
    );
    const paid = occupied({ money: { grand_total: 100, balance_due: 0, payment_state: 'paid' } });
    expect(accountStateFromSummary(paid, store).settled).toBeTrue();
    // Cocina no recibe montos: no se afirma que esté pagada.
    expect(accountStateFromSummary(occupied({ money: null }), store).settled).toBeFalse();
  });
});

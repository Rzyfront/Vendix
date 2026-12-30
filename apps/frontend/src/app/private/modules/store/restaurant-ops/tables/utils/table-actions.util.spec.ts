import type { Table } from '../interfaces';
import {
  accountStateFromSummary,
  allowedAccountActions,
  buildTableAccountActions,
  buildTableMenuActions,
  buildTableStateActions,
  permissionCheck,
  summaryIsEnough,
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
  awaitingTransfer: false,
  reportsToRegister: false,
  pendingBalance: 0,
  addItemsBlockedReason: null,
  hasCustomer: false,
  ...patch,
});
const table = (patch: Partial<Table> = {}): Table =>
  ({ id: 1, name: 'Mesa 1', status: 'available', active_session: null, ...patch }) as Table;
const occupied = (patch: object = {}, sessionPatch: object = {}): Table =>
  table({
    status: 'occupied',
    active_session: {
      id: 10, order_id: 100, opened_by: 1, waiter: null, opened_at: '', closed_at: null, guest_count: 1,
      account: {
        item_count: 3, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
        money: { grand_total: 100, balance_due: 100, payment_state: 'unpaid' },
        ...patch,
      },
      ...sessionPatch,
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

  it('QUI-1519: sin cobro en mesa ofrece «Registrar pago» solo si hay avisos por registrar', () => {
    const offered = (patch: Partial<TableAccountState>) =>
      ids(buildTableMenuActions(state({ checkoutEnabled: false, reportsToRegister: true, ...patch }), all)).includes('register-payment');
    expect(offered({})).toBeTrue();
    for (const patch of [
      { reportsToRegister: false }, { checkoutEnabled: true }, { split: true }, { settled: true },
      { awaitingTransfer: true }, { hasItems: false },
    ]) {
      expect(offered(patch)).withContext(JSON.stringify(patch)).toBeFalse();
    }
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

  it('QUI-1488: con la transferencia por verificar no se cobra, divide ni carga a la habitación', () => {
    for (const id of ['pay', 'split', 'room-charge']) {
      expect(reason({ awaitingTransfer: true }, id)).withContext(id).toBe('Transferencia por verificar en Pagos');
    }
    expect(reason({ awaitingTransfer: true }, 'close')).toBeNull();
    expect(ids(buildTableMenuActions(state({ awaitingTransfer: true }), all))).not.toContain('pay');
  });

  it('mesa sin cuenta: lo que corresponde a su estado', () => {
    // T144: libre u ocupada por un QR sin cuenta, basta tocarla: no hay menú.
    expect(buildTableStateActions(table(), all)).toEqual([]);
    expect(buildTableStateActions(table({ status: 'occupied' }), all)).toEqual([]);
    expect(ids(buildTableStateActions(table({ status: 'cleaning' }), all))).toEqual(['release']);
    expect(ids(buildTableStateActions(table({ status: 'reserved', pending_bookings: [{} as never] }), all)))
      .toEqual(['seat']);
    expect(ids(buildTableStateActions(table({ status: 'reserved' }), all))).toEqual(['release']);
    expect(buildTableStateActions(occupied(), all)).toEqual([]);
  });

  it('cada persona ve solo lo que ya puede hacer', () => {
    const actions = buildTableAccountActions(state());
    const see = (...permissions: string[]) =>
      ids(allowedAccountActions(actions, permissionCheck(permissions, [])));
    expect(see('store:pos:access')).toEqual([]);
    expect(see('store:table_sessions:read')).toEqual(['room-charge']);
    expect(see('store:table_sessions:read', 'store:pos:access')).toContain('pay');
    expect(see('store:table_sessions:read', 'store:table_sessions:update')).not.toContain('pay');
    expect(see('store:table_sessions:read', 'store:kitchen_fire:create')).not.toContain('fire');
    expect(see('store:table_sessions:read', 'store:kitchen_fire:create', 'store:kitchen_fire:read'))
      .toContain('fire');
    expect(allowedAccountActions(actions, permissionCheck([], ['super_admin'])).length).toBe(actions.length - 2);
  });

  it('el «⋯» sale solo donde hay algo que hacer', () => {
    const floor = [
      table(),
      { ...occupied(), id: 2 },
      table({ id: 3, status: 'cleaning' }),
      table({ id: 4, status: 'occupied' }),
      table({ id: 5, status: 'reserved' }),
      table({ id: 6, status: 'reserved', pending_bookings: [{} as never] }),
    ];
    expect([...tablesWithActions(floor, all)]).toEqual([2, 3, 5, 6]);
    const see = (tables: Table[], ...permissions: string[]) =>
      [...tablesWithActions(tables, permissionCheck(permissions, []))];
    // Leer la cuenta no basta: el menú saldría vacío.
    expect(see(floor, 'store:table_sessions:read')).toEqual([]);
    expect(see(floor, 'store:table_sessions:read', 'store:tables:update')).toEqual([3, 5]);
    expect(see(floor, 'store:table_sessions:read', 'store:orders:read')).toEqual([2]);
    // Un cajero no tiene nada que hacer con una cuenta vacía.
    expect(see([occupied()], 'store:table_sessions:read', 'store:pos:access')).toEqual([1]);
    expect(see([occupied({ item_count: 0 })], 'store:table_sessions:read', 'store:pos:access')).toEqual([]);
    const booked = table({ status: 'reserved', pending_bookings: [{} as never] });
    expect(see([booked], 'store:tables:update')).toEqual([]);
    expect(see([booked], 'store:reservations:update')).toEqual([1]);
    expect([...tablesWithActions(floor, permissionCheck([], []))]).toEqual([]);
  });

  describe('menú «⋯» (T138)', () => {
    const menu = (patch: Partial<TableAccountState> = {}) => buildTableMenuActions(state(patch), all);
    const labels = (patch: Partial<TableAccountState> = {}) => menu(patch).map((a) => a.label);
    const PAID = { settled: true, addItemsBlockedReason: 'La cuenta ya se cobró', pendingFire: 0 };
    const EMPTY = { hasItems: false, canPrint: false, pendingFire: 0 };
    const SPLIT = { split: true, addItemsBlockedReason: 'Cuenta dividida' };

    it('nunca lleva opciones apagadas ni motivos, ni estado ni historial', () => {
      for (const patch of [{}, PAID, EMPTY, SPLIT, { ...SPLIT, ...PAID }, { pendingBalance: 50 }]) {
        for (const action of menu(patch)) {
          expect(action.disabled).withContext(action.id).toBeFalsy();
          expect(action.disabledReason).withContext(action.id).toBeUndefined();
          expect(['table-status', 'history']).not.toContain(action.id);
        }
      }
    });

    it('con platos por enviar ofrece «Enviar todo a cocina»; sin ellos no sale', () => {
      expect(labels({ pendingFire: 1 })).toContain('Enviar todo a cocina');
      expect(ids(menu({ pendingFire: 0 }))).not.toContain('fire');
    });

    it('cuenta cobrada: solo lo que sirve; dividida conserva «Ver cuentas»', () => {
      const customer = { hasCustomer: true };
      expect(labels({ ...PAID, ...customer })).toEqual(['Cambiar de mesa', 'Imprimir ticket', 'Ver orden', 'Cerrar mesa']);
      // Cobrada con la orden todavía en borrador: tampoco se agregan productos.
      expect(ids(menu({ ...PAID, addItemsBlockedReason: null }))).not.toContain('add-items');
      expect(labels({ ...PAID, ...SPLIT, ...customer }))
        .toEqual(['Ver cuentas', 'Cambiar de mesa', 'Imprimir ticket', 'Ver orden', 'Cerrar mesa']);
    });

    it('cuenta vacía o con todo cancelado: no se cobra, divide, imprime ni carga', () => {
      const expected = ['add-items', 'transfer', 'customer', 'view-order', 'close'];
      expect(ids(menu(EMPTY))).toEqual(expected);
      expect(ids(menu({ canPrint: false, pendingFire: 0 }))).toEqual(expected);
    });

    it('sin cliente ofrece «Asignar cliente»; con cliente o alias, nada', () => {
      expect(labels()).toContain('Asignar cliente');
      expect(ids(menu({ hasCustomer: true }))).not.toContain('customer');
    });

    it('respeta los permisos', () => {
      const can = permissionCheck(['store:table_sessions:read', 'store:orders:read'], []);
      expect(ids(buildTableMenuActions(state({ canChargeToRoom: false }), can))).toEqual(['print', 'view-order']);
    });

    it('el resumen solo basta con la cuenta vacía y sin cobrar', () => {
      const empty = occupied({ item_count: 0 });
      expect(summaryIsEnough(empty)).toBeTrue();
      const shown = accountStateFromSummary(empty, { checkoutEnabled: true, canChargeToRoom: true });
      expect(ids(buildTableMenuActions(shown, all))).toEqual(ids(menu(EMPTY)));
      // Con productos no se sabe si está dividida; cocina no recibe si está cobrada.
      expect(summaryIsEnough(occupied())).toBeFalse();
      expect(summaryIsEnough(occupied({ item_count: 0, money: null }))).toBeFalse();
      expect(summaryIsEnough(occupied({}, { account: null }))).toBeFalse();
    });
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

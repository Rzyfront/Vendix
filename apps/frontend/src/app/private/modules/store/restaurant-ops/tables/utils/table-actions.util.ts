import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import type { Table, TableStatus } from '../interfaces';

/** El «⋯» tocado: la mesa y el botón del que cuelga el menú. */
export interface TableActionsRequest {
  table: Table;
  anchor: HTMLElement;
}

/** Una opción de un menú de mesa. */
export interface TableAction<Id extends string = string> {
  id: Id;
  label: string;
  icon: IconName;
  danger?: boolean;
}

/** Acciones sobre la cuenta abierta de una mesa. */
export type TableAccountActionId =
  | 'pay'
  | 'register-payment'
  | 'add-items'
  | 'fire'
  | 'split'
  | 'room-charge'
  | 'transfer'
  | 'reassign'
  | 'customer'
  | 'print'
  | 'view-order'
  | 'table-status'
  | 'history'
  | 'close';

/** Acciones de una mesa sin cuenta. Abrirla no es una: basta tocar la mesa. */
export type TableStateActionId = 'seat' | 'release';

/** Una acción de la cuenta. Apagada, siempre dice por qué. */
export interface TableAccountAction extends TableAction<TableAccountActionId> {
  disabled?: boolean;
  disabledReason?: string;
}
export type TableStateAction = TableAction<TableStateActionId>;

/** Lo que decide qué se puede hacer con una cuenta abierta. */
export interface TableAccountState {
  /** `restaurant.enable_table_checkout`: sin él, la mesa no cobra ni divide. */
  checkoutEnabled: boolean;
  canChargeToRoom: boolean;
  hasItems: boolean;
  /** Queda al menos una línea sin cancelar que imprimir. */
  canPrint: boolean;
  /** Platos preparados que aún no se envían a cocina. */
  pendingFire: number;
  split: boolean;
  /** No queda nada por cobrar. */
  settled: boolean;
  paidReason: string;
  /** QUI-1488 — ya se cobró por transferencia y falta verificarla en Pagos. */
  awaitingTransfer: boolean;
  /** QUI-1519 — hay pagos avisados y esta persona puede registrarlos. */
  reportsToRegister: boolean;
  /** Lo que falta cuando ya hay pagos; 0 si no aplica. */
  pendingBalance: number;
  addItemsBlockedReason: string | null;
  /** La cuenta tiene cliente o alias. */
  hasCustomer: boolean;
}

export const ACCOUNT_PAID_REASON = 'La cuenta ya está pagada';
export const AWAITING_TRANSFER_REASON = 'Transferencia por verificar en Pagos';
export const ACCOUNT_CHARGED_ADD_REASON =
  'La cuenta ya se cobró. Cierra la mesa y ábrela de nuevo para agregar productos.';
export const PARTIALLY_PAID_ROOM_REASON = 'La cuenta ya tiene pagos: cobra lo que falta';
const EMPTY_ACCOUNT_REASON = 'La cuenta no tiene productos';

/**
 * QUI-1389 — ÚNICA lista de acciones de una cuenta abierta, con sus condiciones.
 * La usan la pantalla de la cuenta, el plano y «Ocupadas»: una regla nueva se
 * escribe aquí y vale en los tres sitios. El menú «⋯» la recorta con
 * `buildTableMenuActions`.
 */
export function buildTableAccountActions(state: TableAccountState): TableAccountAction[] {
  const actions: TableAccountAction[] = [];
  const { split, settled } = state;
  const empty = !state.hasItems;
  const paidReason = settled
    ? state.paidReason
    : state.awaitingTransfer
      ? AWAITING_TRANSFER_REASON
      : undefined;
  const emptyReason = empty ? EMPTY_ACCOUNT_REASON : undefined;

  if (state.checkoutEnabled) {
    actions.push({
      id: 'pay',
      label: split ? 'Cobrar cuentas' : 'Cobrar',
      icon: 'credit-card',
      disabled: empty || !!paidReason,
      disabledReason: paidReason ?? emptyReason,
    });
  } else if (state.reportsToRegister && !empty && !split && !paidReason) {
    // QUI-1519: la tienda no cobra en la mesa; lo avisado se registra desde la orden.
    actions.push({ id: 'register-payment', label: 'Registrar pago', icon: 'credit-card' });
  }

  actions.push(
    {
      id: 'add-items',
      label: 'Agregar productos',
      icon: 'plus',
      disabled: !!state.addItemsBlockedReason,
      disabledReason: state.addItemsBlockedReason ?? undefined,
    },
    {
      id: 'fire',
      label: 'Enviar todo a cocina',
      icon: 'chef-hat',
      disabled: state.pendingFire === 0,
      disabledReason: state.pendingFire === 0 ? 'No hay platos por enviar' : undefined,
    },
  );

  if (state.checkoutEnabled) {
    // «Ver cuentas» sigue disponible en una división ya pagada.
    const splitPaid = !!paidReason && !split;
    actions.push({
      id: 'split',
      label: split ? 'Ver cuentas' : 'Dividir cuenta',
      icon: 'split',
      disabled: empty || splitPaid,
      disabledReason: (splitPaid ? paidReason : undefined) ?? emptyReason,
    });
  }

  // H3.6 — Hotelería: the bill goes to the folio of an in-house room.
  if (state.canChargeToRoom) {
    const partial = state.pendingBalance > 0;
    actions.push({
      id: 'room-charge',
      label: 'Cargar a habitación',
      icon: 'bed-double',
      disabled: empty || split || !!paidReason || partial,
      disabledReason:
        paidReason ??
        (partial ? PARTIALLY_PAID_ROOM_REASON : undefined) ??
        (split ? 'La cuenta está dividida' : undefined) ??
        emptyReason,
    });
  }

  actions.push(
    { id: 'transfer', label: 'Cambiar de mesa', icon: 'arrow-right-left' },
    {
      id: 'customer',
      label: state.hasCustomer ? 'Cambiar cliente' : 'Asignar cliente',
      icon: 'user-plus',
    },
    {
      id: 'print',
      label: 'Imprimir ticket',
      icon: 'printer',
      disabled: !state.canPrint,
      disabledReason: state.canPrint ? undefined : EMPTY_ACCOUNT_REASON,
    },
    { id: 'view-order', label: 'Ver orden', icon: 'file-text' },
    { id: 'table-status', label: 'Cambiar estado de mesa', icon: 'table' },
    { id: 'history', label: 'Historial de estados', icon: 'clock' },
    { id: 'close', label: 'Cerrar mesa', icon: 'lock', danger: true },
  );

  return actions;
}

/** ¿Tiene la persona al menos uno de estos permisos? */
export type CanAny = (...permissions: string[]) => boolean;

/** La misma regla del servidor: `super_admin` pasa siempre; si no, el permiso. */
export function permissionCheck(permissions: string[], roles: string[]): CanAny {
  if (roles.includes('super_admin')) return () => true;
  return (...wanted) => wanted.some((permission) => permissions.includes(permission));
}

/** Los mismos permisos que pide el servidor a cada acción (basta uno). */
const ACCOUNT_ACTION_PERMISSIONS: Partial<Record<TableAccountActionId, string[]>> = {
  pay: ['store:pos:access'],
  'register-payment': ['store:orders:read'],
  split: ['store:table_sessions:update', 'store:pos:access'],
  'add-items': ['store:table_sessions:update'],
  fire: ['store:kitchen_fire:create'],
  transfer: ['store:table_sessions:update'],
  reassign: ['store:table_sessions:update'],
  customer: ['store:table_sessions:update'],
  print: ['store:pos:access', 'store:orders:read'],
  'view-order': ['store:orders:read'],
  close: ['store:table_sessions:update'],
};

/** Viven dentro de la cuenta: el estado cambia solo al cobrar, cerrar o limpiar. */
const ACCOUNT_SCREEN_ONLY: readonly TableAccountActionId[] = ['table-status', 'history'];

/** Para el menú «⋯»: solo lo que la persona puede hacer. Sin leer la cuenta, nada. */
export function allowedAccountActions(
  actions: TableAccountAction[],
  can: CanAny,
): TableAccountAction[] {
  if (!can('store:table_sessions:read')) return [];
  return actions.filter((action) => {
    if (ACCOUNT_SCREEN_ONLY.includes(action.id)) return false;
    // Enviar consulta antes las recetas: hacen falta los dos.
    if (action.id === 'fire' && !can('store:kitchen_fire:read')) return false;
    const permissions = ACCOUNT_ACTION_PERMISSIONS[action.id];
    return !permissions || can(...permissions);
  });
}

/**
 * Menú «⋯» del plano y de «Ocupadas»: de la lista de la cuenta, solo lo que se
 * puede hacer ahora. Nada apagado ni con motivos.
 */
export function buildTableMenuActions(state: TableAccountState, can: CanAny): TableAccountAction[] {
  // Con todo cancelado tampoco hay qué cobrar ni dividir.
  const hasItems = state.hasItems && (state.canPrint || state.split);
  return allowedAccountActions(buildTableAccountActions({ ...state, hasItems }), can).filter(
    ({ id, disabled }) =>
      !disabled &&
      !(id === 'add-items' && state.settled) &&
      !(id === 'customer' && state.hasCustomer),
  );
}

const statusOf = (table: Table): TableStatus => table.effective_status ?? table.status;

/** ¿La mesa tiene una cuenta abierta? */
export function hasOpenAccount(table: Table): boolean {
  return !!table.active_session && !table.active_session.closed_at;
}

/**
 * Estado provisional con el resumen del plano, mientras llega la cuenta. Lo que
 * el resumen no trae se deja permitido: solo se muestra tal cual cuando
 * `summaryIsEnough`.
 */
export function accountStateFromSummary(
  table: Table,
  store: Pick<TableAccountState, 'checkoutEnabled' | 'canChargeToRoom'>,
): TableAccountState {
  const session = table.active_session;
  const account = session?.account;
  const hasItems = account ? account.item_count > 0 : true;
  return {
    ...store,
    hasItems,
    canPrint: hasItems,
    pendingFire: account?.to_fire_count ?? 1,
    split: false,
    settled: account?.money?.payment_state === 'paid',
    paidReason: ACCOUNT_PAID_REASON,
    awaitingTransfer: false,
    reportsToRegister: false,
    pendingBalance: account?.money?.payment_state === 'partial' ? account.money.balance_due : 0,
    addItemsBlockedReason: null,
    hasCustomer: !!session?.customer_label?.trim(),
  };
}

/**
 * ¿Basta el resumen para el menú? No dice si la cuenta está dividida, y de eso
 * dependen cobrar, agregar y dividir. Solo una cuenta vacía y sin cobrar no deja
 * dudas; con las demás se espera la cuenta.
 */
export function summaryIsEnough(table: Table): boolean {
  const account = table.active_session?.account;
  return account?.item_count === 0 && account.money?.payment_state === 'unpaid';
}

/** Mesas que muestran «⋯»: las que tienen al menos una acción permitida. */
export function tablesWithActions(tables: Table[], can: CanAny): ReadonlySet<number> {
  const store = { checkoutEnabled: true, canChargeToRoom: can('store:lodging:folio:charge') };
  return new Set(
    tables
      .filter((table) =>
        hasOpenAccount(table)
          ? buildTableMenuActions(accountStateFromSummary(table, store), can).length > 0
          : buildTableStateActions(table, can).length > 0,
      )
      .map((table) => table.id),
  );
}

/** Acciones de una mesa sin cuenta abierta, según su estado. */
export function buildTableStateActions(table: Table, can: CanAny): TableStateAction[] {
  if (hasOpenAccount(table)) return [];
  const release: TableStateAction[] = can('store:tables:update')
    ? [{ id: 'release', label: 'Dejar libre', icon: 'sparkles' }]
    : [];
  switch (statusOf(table)) {
    case 'cleaning':
      return release;
    case 'reserved':
      // Sin reserva que sentar se libera, para que no quede trabada.
      if ((table.pending_bookings?.length ?? 0) === 0) return release;
      return can('store:reservations:update')
        ? [{ id: 'seat', label: 'Sentar la reserva', icon: 'user-check' }]
        : [];
    default:
      // Libre, u «ocupada» por un QR sin cuenta: tocarla ya la abre. Sin otra
      // opción no hay menú ni «⋯».
      return [];
  }
}

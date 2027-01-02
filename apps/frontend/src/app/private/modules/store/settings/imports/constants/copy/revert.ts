import type {
  EffectKind,
  ImportRevertEntries,
  ImportRevertNode,
  ImportRevertRecords,
  ImportRevertRejection,
  RevertBlockReason,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_TARGET_LABELS, importThousands } from './common';

/** Texts of «Deshacer» (ODD §14.4, §14.9 «Motivos del deshacer»): dialog, result and history. */

const plural = (n: number, one: string, many: string): string => `${importThousands(n)} ${n === 1 ? one : many}`;

/** «1 cliente», «12 clientes»: what the person loaded, by its name. */
const RECORD_NOUNS: Readonly<Partial<Record<ImportRevertNode, readonly [string, string]>>> = {
  products: ['producto', 'productos'],
  customers: ['cliente', 'clientes'],
  suppliers: ['proveedor', 'proveedores'],
  inventory_adjustments: ['ajuste de inventario', 'ajustes de inventario'],
  org_inventory_adjustments: ['ajuste de inventario', 'ajustes de inventario'],
  inventory_batches: ['lote', 'lotes'],
  categories: ['categoría', 'categorías'],
  brands: ['marca', 'marcas'],
  membership_plans: ['plan', 'planes'],
  employees: ['empleado', 'empleados'],
  chart_of_accounts: ['cuenta', 'cuentas'],
  opening_balances: ['asiento de saldos iniciales', 'asientos de saldos iniciales'],
  journal_entries: ['asiento', 'asientos'],
  receivables_opening: ['cuenta por cobrar', 'cuentas por cobrar'],
  payables_opening: ['cuenta por pagar', 'cuentas por pagar'],
  wallets_opening: ['saldo a favor', 'saldos a favor'],
  layaway_opening: ['plan separe', 'planes separe'],
  purchase_orders: ['orden de compra', 'órdenes de compra'],
  expenses: ['gasto', 'gastos'],
};

export function importRevertRecordText({ target, sizes }: Pick<ImportRevertRecords, 'target' | 'sizes'>, n: number): string {
  if (sizes) return plural(n, 'talla o variante', 'tallas o variantes');
  const noun = RECORD_NOUNS[target];
  return noun ? plural(n, ...noun) : `${plural(n, 'registro', 'registros')} de ${IMPORT_REVERT_NODE_LABELS[target]}`;
}

/** «a», «a y b», «a, b y c». */
export const importRevertList = (parts: readonly string[]): string =>
  parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;

export const IMPORT_REVERT_COPY = {
  // Entry points
  action: 'Deshacer importación',
  actionOf: (n: number): string => `Deshacer importación #${n}`,
  until: (date: string): string => `Puedes deshacer hasta el ${date}`,
  partialUntil: (date: string): string => `Lo que cargues ahora también se podrá deshacer hasta el ${date}`,

  // Dialog
  title: (n: number): string => `Deshacer la importación #${n}`,
  available: (date: string): string => `Disponible hasta el ${date}`,
  question: '¿Qué quieres deshacer?',
  loaded: (n: number): string => plural(n, 'fila cargada', 'filas cargadas'),
  includedWith: (parent: string): string => `Se incluye con ${parent}`,
  draggedWith: (n: number, parent: string): string =>
    `${plural(n, 'registro se incluye', 'registros se incluyen')} con ${parent}`,
  /** What falls with the chart of accounts; `what` = how much, when it is known. */
  includedByAccounts: (what: string): string =>
    what ? `${what} · se incluye porque usa esas cuentas` : 'Se incluye porque usa esas cuentas',
  entries: (n: number): string => plural(n, 'asiento', 'asientos'),
  needsPermission: (module: string): string => `Necesitas permiso para deshacer ${module}`,
  missingPermission: (modules: string): string =>
    `Necesitas permiso para deshacer ${modules}, que se incluye en tu selección`,
  chooseOne: 'Elige al menos un módulo',
  nothing: 'No hay nada que deshacer en esta selección',
  toRevert: (n: number): string => `${n === 1 ? 'Se deshará' : 'Se desharán'} ${plural(n, 'registro', 'registros')}`,
  toRevertText: (what: string, n: number): string => `${n === 1 ? 'Se deshará' : 'Se desharán'} ${what}`,
  /** Categories, brands and plans: what the load created on the way. */
  extra: (what: string): string => `También lo que se creó con la carga: ${what}`,
  /** The stock of the products: of the only module, or of one among others. */
  itsStock: (alone: boolean): string => (alone ? ' y su inventario' : ' con su inventario'),
  already: (n: number): string => plural(n, 'ya no existe o ya se deshizo', 'ya no existen o ya se deshicieron'),
  unavailable: (n: number, module: string): string =>
    `${module}: ${plural(n, 'registro no se puede deshacer desde aquí y se queda', 'registros no se pueden deshacer desde aquí y se quedan')}`,
  unrecognised: (n: number): string =>
    `La carga se interrumpió: ${plural(n, 'fila queda', 'filas quedan')} para revisar a mano en tu tienda`,
  cancel: 'Cancelar',
  confirm: (n: number): string => `Deshacer ${plural(n, 'registro', 'registros')}`,
  confirmText: (what: string): string => `Deshacer ${what}`,
  loading: 'Calculando qué se puede deshacer',
  loadError: 'No pudimos calcular qué se puede deshacer; intenta de nuevo',
  startError: 'No pudimos empezar a deshacer; intenta de nuevo',
  retry: 'Reintentar',

  // Accounting (D17, §9.5)
  /** Undoing only the balance: what it already included stays without entry. */
  softOpening: (stock: boolean, portfolio: boolean): string => {
    const many = stock && portfolio;
    const what = many ? 'El stock y la cartera' : stock ? 'El stock' : 'La cartera';
    const it = many ? 'los' : stock ? 'lo' : 'la';
    return `${what} de esta importación se ${many ? 'cargaron' : 'cargó'} sin asiento porque tu balance ya ${it} incluía: si deshaces solo los saldos iniciales, ${many ? 'quedarán' : 'quedará'} sin su contrapartida contable`;
  },
  /** Undoing only what the balance included. */
  softSubledger: (stock: boolean, portfolio: boolean): string => {
    if (stock && portfolio) {
      return 'Tus saldos iniciales incluyen este inventario y esta cartera: si los deshaces solos, la contabilidad seguirá mostrándolos';
    }
    return stock
      ? 'Tus saldos iniciales incluyen este inventario: si lo deshaces solo, la contabilidad seguirá mostrándolo'
      : 'Tus saldos iniciales incluyen esta cartera: si la deshaces sola, la contabilidad seguirá mostrándola';
  },
  /** Balances in favour of customers and layaway plans, on their own or with the rest (§18.6.1). */
  softOpeningAdvances: (balances: number, plans: number, others: boolean): string => {
    const one = balances + plans === 1 && !others;
    const names = [
      ...(balances > 0 ? [balances === 1 ? '1 saldo a favor de un cliente' : `${importThousands(balances)} saldos a favor de clientes`] : []),
      ...(plans > 0 ? [plural(plans, 'plan separe', 'planes separe')] : []),
    ].join(' y ');
    const what = `${others ? 'Lo que se cargó sin asiento, con ' : ''}${names}`;
    return others
      ? `${what}, ya estaba en tu balance: si deshaces solo los saldos iniciales, quedará sin su contrapartida contable`
      : `${what} de esta importación se ${one ? 'cargó' : 'cargaron'} sin asiento porque tu balance ya ${one ? 'lo' : 'los'} incluía: si deshaces solo los saldos iniciales, ${one ? 'quedará' : 'quedarán'} sin su contrapartida contable`;
  },
  softSubledgerAdvances: (balances: boolean, plans: boolean, others: boolean): string => {
    if (others || (balances && plans)) {
      return 'Tus saldos iniciales incluyen lo que vas a deshacer: si lo deshaces solo, la contabilidad seguirá mostrándolo';
    }
    return plans
      ? 'Tus saldos iniciales incluyen lo que tus clientes ya pagaron de estos planes separe: si los deshaces solos, la contabilidad seguirá mostrándolo'
      : 'Tus saldos iniciales incluyen estos saldos a favor de clientes: si los deshaces solos, la contabilidad seguirá mostrándolos';
  },
  softBalances: (n: number): string => `Saldos a favor (${importThousands(n)})`,
  softPlans: (n: number): string => `Planes separe (${importThousands(n)})`,
  softStock: (n: number): string => `Stock inicial (${importThousands(n)})`,
  softPortfolio: (n: number): string => `Cartera (${importThousands(n)})`,
  softBalance: (n: number): string => `Saldos iniciales (${plural(n, 'asiento', 'asientos')})`,
  softAlso: (what: string): string => `Deshacer también ${what}`,
  /** «Se creará la reversión de AE-2026-000451 con la misma fecha». */
  reversal: ({ total, first, same_date }: ImportRevertEntries): string => {
    const more = total - first.length;
    const names = importRevertList([
      ...first.map(({ number }) => number),
      ...(more > 0 ? [`${plural(more, 'asiento', 'asientos')}${first.length > 0 ? ' más' : ''}`] : []),
    ]);
    if (total === 1) return `Se creará la reversión de ${names} ${same_date ? 'con la misma fecha' : 'en el mes actual, porque el suyo está cerrado'}`;
    return `Se creará la reversión de ${names}${same_date ? ' con sus mismas fechas' : '; la de un mes cerrado queda en el mes actual'}`;
  },
  accountsHeld: (why: string): string => `Las cuentas no se pueden desactivar: el saldo inicial ${why}`,

  // Blocked
  blocked: (n: number): string => plural(n, 'no se puede deshacer', 'no se pueden deshacer'),
  blockedText: (what: string, n: number): string => `${what} no se ${n === 1 ? 'puede' : 'pueden'} deshacer`,
  blockedExtra: (what: string): string => `También se queda lo que usan: ${what}`,
  blockedShow: 'Ver cuáles',
  blockedHide: 'Ocultar',
  blockedAll: (n: number): string => `Ver los ${importThousands(n)} en un archivo:`,
  blockedMore: (n: number): string => `Ver ${importThousands(n)} más`,
  blockedRest: (n: number): string => `y ${importThousands(n)} más`,
  blockedDownload: 'Descargar bloqueados',
  blockedFile: (n: number): string => `importacion-${n}-bloqueados.xlsx`,
  blockedFileWithout: (n: number): string =>
    `El archivo no incluye ${n === 1 ? 'el fallido, que sigue' : `los ${importThousands(n)} fallidos, que siguen`} en tu tienda`,
  blockedDownloadError: 'No pudimos descargar los bloqueados; intenta de nuevo',

  // Approval
  approvalNeeded: (n: number): string =>
    plural(n, 'ajuste necesita aprobación para deshacerse', 'ajustes necesitan aprobación para deshacerse'),
  approvalHolds: (what: string, n: number): string => `Mientras tanto se ${n === 1 ? 'queda' : 'quedan'} ${what}`,
  approvalWaiting: (done: number, total: number): string =>
    `Esperando aprobación · ${importThousands(done)} de ${importThousands(total)}`,
  approvalRejected: (n: number): string =>
    plural(n, 'aprobación rechazada: ese ajuste se queda', 'aprobaciones rechazadas: esos ajustes se quedan'),
  /** «Rechazada por Marta Ruiz: El conteo ya se cerró». */
  approvalRejectedBy: ({ by, reason, count }: ImportRevertRejection): string => {
    const who = by ? `${count === 1 ? 'Rechazada' : `${importThousands(count)} rechazadas`} por ${by}` : '';
    const head = who || plural(count, 'aprobación rechazada', 'aprobaciones rechazadas');
    return reason ? `${head}: ${reason}` : head;
  },
  approvalAction: 'Solicitar aprobación de la reversión',
  approvalError: 'No pudimos solicitar la aprobación; intenta de nuevo',

  // Undoing
  progressLabel: 'Avance del deshacer',
  undoing: (module: string): string => `Deshaciendo ${module}`,
  canLeave: 'Puedes salir: el deshacer sigue solo',

  // Result
  sectionTitle: 'Deshacer',
  reverted: (n: number): string => (n === 1 ? 'Se deshizo 1 registro' : `Se deshicieron ${importThousands(n)} registros`),
  revertedText: (what: string, n: number): string => `Se ${n === 1 ? 'deshizo' : 'deshicieron'} ${what}`,
  revertedAll: 'Todo lo que cargó esta importación se deshizo',
  revertedPart: 'Lo demás sigue en tu tienda',
  records: (n: number): string => plural(n, 'registro', 'registros'),
  revertedNone: 'No se deshizo ningún registro',
  resultBlocked: (n: number): string => plural(n, 'bloqueado', 'bloqueados'),
  resultApproval: (n: number): string => plural(n, 'espera aprobación', 'esperan aprobación'),
  /** Approved since: the buttons say what can be done. */
  resultSettled: (n: number): string => plural(n, 'ya no espera aprobación', 'ya no esperan aprobación'),
  resultGone: (n: number): string => plural(n, 'ya no existía', 'ya no existían'),
  resultFailed: (n: number): string => plural(n, 'fallido', 'fallidos'),
  retryBlocked: 'Reintentar los bloqueados',
  retryFailed: 'Reintentar los fallidos',
  rest: 'Deshacer lo que queda',
  /** What an undo wrote instead of deleting. */
  documents: {
    adjustment: {
      title: (n: number): string => (n === 1 ? 'Ajuste que devolvió el inventario:' : 'Ajustes que devolvieron el inventario:'),
      link: (id: number): string => `Ajuste #${id}`,
      more: (n: number): string => `y ${importThousands(n)} más en Ajustes`,
    },
    entry: {
      title: (n: number): string => (n === 1 ? 'Asiento de reversión:' : 'Asientos de reversión:'),
      link: (id: number, number: string | null): string => number ?? `Asiento #${id}`,
      more: (n: number): string => `y ${importThousands(n)} más en Asientos`,
    },
  },
  stats: {
    reverted: 'Deshechos',
    revertedHint: 'registros',
    blocked: 'Bloqueados',
    blockedHint: 'siguen en tu tienda',
    waiting: 'Esperan aprobación',
    waitingHint: 'siguen en tu tienda',
    settled: 'Ya no esperan aprobación',
  },
  /** Why it ended before finishing (`ImportRevertStop`). */
  stops: {
    forbidden: 'Se detuvo porque ya no tienes permiso para deshacer alguno de los módulos',
    lock_wait_exhausted: 'No pudo empezar porque otra importación ocupaba la tienda. Intenta de nuevo en unos minutos',
    lock_lost: 'Se detuvo porque otra operación ocupó la tienda. Intenta de nuevo en unos minutos',
    job_deadline: 'No pudo empezar a tiempo. Intenta de nuevo en unos minutos',
    enqueue_failed: 'No pudo empezar por un problema de nuestro lado. Intenta de nuevo en unos minutos',
    abandoned: 'Se detuvo por un problema de nuestro lado. Intenta de nuevo en unos minutos',
  },
} as const;

/** Modules as the undo names them: the ones of the import plus what a load creates on the way. */
export const IMPORT_REVERT_NODE_LABELS: Readonly<Record<ImportRevertNode, string>> = {
  ...IMPORT_TARGET_LABELS,
  inventory_adjustments: 'Inventario cargado',
  inventory_batches: 'Lotes cargados',
  categories: 'Categorías',
  brands: 'Marcas',
  membership_plans: 'Planes',
};

export const IMPORT_REVERT_REASONS: Readonly<Record<RevertBlockReason, string>> = {
  used_downstream: 'Ya se usa en otros registros',
  changed_after_import: 'Cambió después de la carga',
  stock_moved_after: 'El inventario tuvo movimientos después (ventas, traslados o ajustes)',
  cost_layer_consumed: 'Ese stock ya se vendió o se usó',
  payment_registered: 'Ya tiene pagos registrados',
  period_closed: 'Su periodo contable está cerrado',
  declaration_presented: 'Ya está en una declaración presentada',
  entry_reconciled: 'El asiento ya está conciliado',
  entry_pending: 'El asiento todavía se está procesando; intenta en unos minutos',
  payroll_settled: 'Ya está en una nómina liquidada',
  user_logged_in_after_import: 'La persona ya entró a Vendix con ese acceso',
  approval_required: 'Necesita aprobación antes de deshacerse',
  window_expired: 'Pasaron los 7 días para deshacer',
  key_taken: 'Su código o documento ya lo tiene otro registro',
  tax_not_approved: 'Cambia su impuesto: lo deshace el dueño o el contador',
  location_store_changed: 'Su bodega cambió de tienda mientras se deshacía; intenta de nuevo',
  not_found: 'Ya no existe',
  already_reverted: 'Ya se había deshecho',
};

/** Why the opening balance stays, inside a sentence. */
export const IMPORT_REVERT_OPENING_HELD: Readonly<Partial<Record<RevertBlockReason, string>>> = {
  declaration_presented: 'ya está en una declaración',
  period_closed: 'es de un periodo cerrado',
  entry_reconciled: 'ya está conciliado',
};

export const importRevertReasonText = (reason: RevertBlockReason, effect?: EffectKind): string =>
  reason === 'changed_after_import' && effect === 'cost_price_change'
    ? 'El costo cambió después de la carga'
    : IMPORT_REVERT_REASONS[reason];

import type { EffectKind, ImportRevertNode, RevertBlockReason } from '../contracts/imports-contract';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';

/** The stock is set aside in a layaway plan that stays: its `ref` is the plan. */
export const LAYAWAY_RESERVED_KEY = 'imports.revert.stock.layaway_reserved';
/** `number` = «LAY-00012», for who may read the plans. */
export function importRevertLayawayText(number: string | null): string {
  return `Está apartado en ${number ? `el plan separe ${number}` : 'un plan separe'}: deshaz también ese plan o cancélalo desde Planes separe`;
}

/** Another store of the organization uses the record: its `ref` is that store. */
export const USED_IN_OTHER_STORE_KEY = 'imports.revert.used_in_other_store';
export const importRevertOtherStoreText = (name: string | null): string =>
  `No se puede deshacer: se usa en otra tienda${name ? ` «${name}»` : ''}`;

/**
 * Words of the undo that leave the server (§14.9): the file of what stays and
 * the messages the adapters store as a key. Same texts as the screen
 * (`constants/copy/revert.ts`), so the file and the list say the same.
 */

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

export const importRevertReasonText = (reason: RevertBlockReason, effect?: EffectKind | string): string =>
  reason === 'changed_after_import' && effect === 'cost_price_change'
    ? 'El costo cambió después de la carga'
    : IMPORT_REVERT_REASONS[reason];

/**
 * Historical entries that move inventory and the initial stock they replaced
 * (PERLA-U311 Q5, N1): the block says how to go on. The `ref` of the block is
 * the entry whose month, number and value the text names.
 */
export const IMPORT_REVERT_ENTRY_KEYS = {
  /** The entry only goes out in its own month, and it is closed. */
  own_month: 'imports.revert.entry.own_month_closed',
  /** Somebody voided it with the date of another month: that voiding goes first. */
  displaced: 'imports.revert.entry.voided_elsewhere',
  stock_period_closed: 'imports.revert.entry.stock_period_closed',
  stock_declaration_presented: 'imports.revert.entry.stock_declaration_presented',
  stock_entry_reconciled: 'imports.revert.entry.stock_entry_reconciled',
} as const;

/** Key of an initial load that cannot count again, by its reason; `undefined` = the reason is enough. */
export const importRevertStockKey = (reason: RevertBlockReason): string | undefined =>
  (IMPORT_REVERT_ENTRY_KEYS as Readonly<Record<string, string>>)[`stock_${reason}`];

/** What the texts of {@link IMPORT_REVERT_ENTRY_KEYS} name. */
export interface ImportRevertEntryFacts {
  entry_number: string;
  month: string;
  /** Already written: «$1.000». */
  amount: string;
}

const STOCK_FIRST = 'Deshaz primero la importación del inventario y después estos asientos';
const ENTRY_TEXTS: Readonly<Record<string, (f: ImportRevertEntryFacts) => string>> = {
  [IMPORT_REVERT_ENTRY_KEYS.own_month]: (f) =>
    `El asiento ${f.entry_number} por ${f.amount} es de ${f.month}, que está cerrado. Mueve inventario: anularlo con otra fecha lo contaría dos veces. Reabre ${f.month} en Contabilidad y vuelve a deshacer`,
  [IMPORT_REVERT_ENTRY_KEYS.displaced]: (f) =>
    `El asiento ${f.entry_number} por ${f.amount} es de ${f.month} y se anuló en Contabilidad con fecha de otro mes: entre los dos, el inventario contaría dos veces. Reabre ${f.month} si está cerrado, anula en Contabilidad esa anulación y vuelve a deshacer este mismo mes`,
  [IMPORT_REVERT_ENTRY_KEYS.stock_period_closed]: (f) =>
    `La carga inicial de inventario (asiento ${f.entry_number} por ${f.amount}) tendría que volver a contar en ${f.month}, que está cerrado. ${STOCK_FIRST}, o reabre ${f.month} en Contabilidad`,
  [IMPORT_REVERT_ENTRY_KEYS.stock_declaration_presented]: (f) =>
    `La carga inicial de inventario (asiento ${f.entry_number} por ${f.amount}) tendría que volver a contar en ${f.month}, que ya está en una declaración presentada. ${STOCK_FIRST}`,
  [IMPORT_REVERT_ENTRY_KEYS.stock_entry_reconciled]: (f) =>
    `La carga inicial de inventario (asiento ${f.entry_number} por ${f.amount}, de ${f.month}) no puede volver a contar porque está en una conciliación. ${STOCK_FIRST}`,
};
export const importRevertNamesEntry = (key: string | null | undefined): boolean => !!key && key in ENTRY_TEXTS;
export const importRevertEntryText = (key: string, facts: ImportRevertEntryFacts): string | undefined => ENTRY_TEXTS[key]?.(facts);

/** Stored keys (`revert_message`) that say more than the reason; the spec checks them against the adapters. */
const MESSAGES: Readonly<Record<string, string>> = {
  'imports.revert.purchase_orders.approved': 'Ya se aprobó; gestiónala desde Compras',
  'imports.revert.purchase_orders.received': 'Ya se recibió mercancía; gestiónala desde Compras',
  'imports.revert.purchase_orders.paid': 'Ya tiene un pago; gestiónala desde Compras',
  'imports.revert.expenses.approved': 'Ya se aprobó; anúlalo desde Gastos',
  'imports.revert.expenses.received_document': 'Ya está vinculado a un documento recibido; gestiónalo desde Gastos',
  'imports.revert.expenses.payment_registered': 'Ya se pagó; gestiónalo desde Gastos',
  'imports.revert.stock.entry_without_entity': 'Su asiento no se puede anular desde aquí; revísalo en Contabilidad',
  'imports.revert.stock.effect_incomplete': 'Falta información de la carga para devolver este inventario; ajústalo desde Inventario',
  [LAYAWAY_RESERVED_KEY]: importRevertLayawayText(null),
  [USED_IN_OTHER_STORE_KEY]: importRevertOtherStoreText(null),
  'imports.revert.stock.cost_changed': 'El costo cambió después de la carga',
  [IMPORT_REVERT_ENTRY_KEYS.own_month]: 'Mueve inventario y su mes está cerrado: reábrelo en Contabilidad y vuelve a deshacer',
  [IMPORT_REVERT_ENTRY_KEYS.displaced]: 'Mueve inventario y se anuló en Contabilidad con fecha de otro mes: reabre su mes si está cerrado, anula esa anulación y vuelve a deshacer este mismo mes',
  [IMPORT_REVERT_ENTRY_KEYS.stock_period_closed]: `La carga inicial de inventario tendría que volver a contar en un mes cerrado. ${STOCK_FIRST}, o reabre ese mes en Contabilidad`,
  [IMPORT_REVERT_ENTRY_KEYS.stock_declaration_presented]: `La carga inicial de inventario ya está en una declaración presentada. ${STOCK_FIRST}`,
  [IMPORT_REVERT_ENTRY_KEYS.stock_entry_reconciled]: `La carga inicial de inventario está en una conciliación. ${STOCK_FIRST}`,
};
/**
 * Before the first undo there is no stored key yet: the probe only says
 * «already used». For these modules that has a name and a place to go.
 */
const BEFORE_UNDO: Readonly<Partial<Record<ImportRevertNode, Partial<Record<RevertBlockReason, string>>>>> = {
  purchase_orders: { used_downstream: 'Ya se aprobó, se recibió o se pagó; gestiónala desde Compras' },
  expenses: {
    used_downstream: 'Ya se aprobó, se rechazó o está en un documento recibido; gestiónalo desde Gastos',
    payment_registered: 'Ya se pagó; gestiónalo desde Gastos',
  },
  wallets_opening: {
    used_downstream: 'El cliente ya usó parte de ese saldo o lo tiene apartado en una venta',
    changed_after_import: 'La billetera del cliente está desactivada; actívala para deshacer su saldo',
  },
  layaway_opening: {
    payment_registered: 'Ya recibió abonos en Vendix; cancélalo desde Planes separe',
    used_downstream: 'Ya se terminó o se canceló en Planes separe',
  },
};

export const importRevertTargetText = (target: ImportRevertNode, reason: RevertBlockReason): string | undefined =>
  BEFORE_UNDO[target]?.[reason];

const VARIANT_ZEROED = 'imports.revert.products.variant_zeroed';

/** Text of a stored key; `size` = the name of the size, when the person may read it. */
export function importRevertMessageText(key: string | null, size: string | null): string | undefined {
  if (key === null) return undefined;
  if (key !== VARIANT_ZEROED) return MESSAGES[key];
  return `${size ? `${size} quedó` : 'Quedó'} en 0; elimínala desde el producto si ya no la necesitas`;
}

/** Who rejected an approval and why, as far as the request says it. */
export interface ImportRevertRejected {
  by: string | null;
  reason: string | null;
}

/** «Rechazada por <quien>: <motivo>» (§14.4). */
export function importRevertRejectedText({ by, reason }: ImportRevertRejected): string {
  const head = by ? `Rechazada por ${by}` : 'La aprobación fue rechazada';
  return reason ? `${head}: ${reason}` : head;
}

const word = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

/** «XL», «Rojo M»: the options of a size, or its name or code. Like the products adapter names it. */
export function importRevertSizeName(source: Record<string, unknown> | null | undefined): string | null {
  const options = source?.attributes;
  const values =
    options && typeof options === 'object' && !Array.isArray(options)
      ? Object.values(options as Record<string, unknown>).map(word).filter(Boolean)
      : [];
  return values.join(' ') || word(source?.name) || word(source?.sku) || null;
}

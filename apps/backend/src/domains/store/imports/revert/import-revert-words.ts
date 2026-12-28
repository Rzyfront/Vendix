import type { EffectKind, ImportRevertNode, RevertBlockReason } from '../contracts/imports-contract';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';

/**
 * Words of the undo that leave the server (§14.9): the file of what stays and
 * the messages the adapters store as a key. Same texts as the screen
 * (`constants/copy/revert.ts`), so the file and the list say the same.
 */

export const IMPORT_REVERT_NODE_LABELS: Readonly<Record<ImportRevertNode, string>> = {
  ...IMPORT_TARGET_LABELS,
  inventory_adjustments: 'Inventario cargado',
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
  'imports.revert.stock.cost_changed': 'El costo cambió después de la carga',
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

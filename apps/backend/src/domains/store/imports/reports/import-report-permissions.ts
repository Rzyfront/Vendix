import type { ImportTargetKey } from '../contracts/imports-contract';

/**
 * Read permission of the module of each target (§11.1 «Descargar»): a
 * download of «lo importado» or of «filas con error» carries a table only
 * when the viewer may read that module — the same permission its own list
 * screen asks for (`@Permissions(...)` of the module's `GET`). Each entry is a
 * list of alternatives: ANY of them is enough (document lines may go to POP
 * or to dispatch notes).
 */
export const IMPORT_TARGET_READ_PERMISSIONS: Readonly<Record<ImportTargetKey, readonly string[]>> = {
  chart_of_accounts: ['store:accounting:chart_of_accounts:read'],
  locations: ['store:inventory:locations:read'],
  suppliers: ['store:inventory:suppliers:read'],
  customers: ['store:customers:read'],
  memberships: ['store:memberships:read'],
  // crm-segments.controller.ts reads segments with the customers permission.
  crm_segment_members: ['store:customers:read'],
  employees: ['store:payroll:employees:read'],
  products: ['store:products:read'],
  service_stations: ['store:reservations:read'],
  services: ['store:products:read'],
  menu_items: ['store:menus:read'],
  recipes: ['store:recipes:read'],
  price_tier_overrides: ['store:price-tiers:read'],
  serial_numbers: ['store:inventory:serial_numbers:read'],
  product_images_zip: ['store:products:read'],
  rooms: ['store:lodging:inventory:read'],
  inventory_batches: ['store:inventory:adjustments:read'],
  inventory_adjustments: ['store:inventory:adjustments:read'],
  org_inventory_adjustments: ['organization:inventory:adjustments:read'],
  purchase_orders: ['store:orders:purchase_orders:read'],
  expenses: ['store:expenses:read'],
  bank_statement: ['store:accounting:bank_reconciliation:read'],
  receivables_opening: ['store:accounts_receivable:read'],
  payables_opening: ['store:accounts_payable:read'],
  opening_balances: ['store:accounting:journal_entries:read'],
  wallets_opening: ['store:wallets:read'],
  layaway_opening: ['store:layaway:read'],
  bookings_opening: ['store:reservations:read'],
  journal_entries: ['store:accounting:journal_entries:read'],
  document_lines: ['store:orders:purchase_orders:read', 'store:dispatch_notes:read'],
  received_documents_xml: ['invoicing:received:read'],
};

/**
 * Whether the viewer may read the module of a table. A table without a
 * target (not classified yet) belongs to no module: it carries only what the
 * file itself had, which the run viewer already sees in the preview. An
 * unknown target key is denied (closed by default).
 */
export function importCanReadTarget(
  targetKey: string | null | undefined,
  granted: readonly string[],
  isSuperAdmin = false,
): boolean {
  if (targetKey === null || targetKey === undefined || targetKey === '') return true;
  const alternatives = (IMPORT_TARGET_READ_PERMISSIONS as Readonly<Record<string, readonly string[]>>)[targetKey];
  if (!alternatives || alternatives.length === 0) return false;
  if (isSuperAdmin) return true;
  return alternatives.some((permission) => granted.includes(permission));
}

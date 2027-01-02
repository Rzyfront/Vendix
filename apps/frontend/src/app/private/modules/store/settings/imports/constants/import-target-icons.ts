import type { ImportTargetKey } from '../../../../../../shared/constants/imports-contract';

/**
 * Icon of each destination module (ODD §14.10). Only keys that already exist
 * in `icons.registry.ts`; the importer registers no icon of its own.
 */
export const IMPORT_TARGET_ICONS: Readonly<Record<ImportTargetKey, string>> = {
  products: 'package',
  services: 'package',
  product_images_zip: 'package',
  customers: 'users',
  memberships: 'users',
  crm_segment_members: 'users',
  suppliers: 'truck',
  locations: 'warehouse',
  inventory_batches: 'boxes',
  inventory_adjustments: 'warehouse',
  org_inventory_adjustments: 'warehouse',
  chart_of_accounts: 'book-open',
  opening_balances: 'landmark',
  journal_entries: 'landmark',
  bank_statement: 'landmark',
  purchase_orders: 'receipt',
  expenses: 'receipt',
  document_lines: 'receipt',
  received_documents_xml: 'receipt',
  receivables_opening: 'calculator',
  payables_opening: 'calculator',
  employees: 'user-check',
  recipes: 'chef-hat',
  menu_items: 'utensils',
  price_tier_overrides: 'tag',
  service_stations: 'concierge-bell',
  serial_numbers: 'barcode',
  rooms: 'bed-double',
  wallets_opening: 'wallet',
  layaway_opening: 'package-check',
  bookings_opening: 'calendar',
};

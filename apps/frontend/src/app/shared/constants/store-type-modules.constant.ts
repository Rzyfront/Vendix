/**
 * Modules hidden per store type.
 * - physical/popup/kiosko: hide ecommerce (no online store)
 * - online: hide POS and cash registers (no physical presence)
 * - hybrid: show everything
 */
export const STORE_TYPE_HIDDEN_MODULES: Readonly<Record<string, string[]>> = {
  physical: ['ecommerce'],
  popup: ['ecommerce'],
  kiosko: ['ecommerce'],
  online: ['pos', 'settings_cash_registers'],
};

/**
 * Modules hidden by how the kitchen works. With a physical one the comandas are
 * printed, so the virtual screen («Comandas») makes no sense. Absent, `null` or
 * any other mode hides nothing; the KDS stations are another entry and stay.
 */
export const modulesHiddenByKitchen = (mode: string | null | undefined): string[] =>
  mode === 'physical' ? ['restaurant_ops_kds'] : [];

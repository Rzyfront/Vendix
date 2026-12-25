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

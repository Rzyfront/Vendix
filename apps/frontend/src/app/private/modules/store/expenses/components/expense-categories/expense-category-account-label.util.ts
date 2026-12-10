/**
 * r6 H9 — label of the expense category account for tables and cards:
 * «513530 · Arrendamientos» when the PUC knows the account, the bare code when
 * it does not (e.g. removed from the store's PUC), and «Por defecto» when the
 * category has no account of its own and uses the account mapping.
 */
export function expenseCategoryAccountLabel(category: {
  account_code?: string | null;
  account_name?: string | null;
}): string {
  const code = category.account_code?.trim();
  if (!code) return 'Por defecto';
  const name = category.account_name?.trim();
  return name ? `${code} · ${name}` : code;
}

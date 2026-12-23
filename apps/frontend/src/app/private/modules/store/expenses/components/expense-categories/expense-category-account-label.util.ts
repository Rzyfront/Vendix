import {
  accountCodeNameLabel,
  defaultAccountLabel,
  type AccountHint,
} from '../../../../../../shared/utils/account-mapping-defaults.util';

/**
 * r6 H9 — label of the expense category account for tables and cards:
 * «513530 · Arrendamientos» when the PUC knows the account, the bare code when
 * it does not (e.g. removed from the store's PUC), and, when the category has
 * no account of its own, «Por defecto: 519595 · Otros» with the account the
 * mapping applies (L46), or just «Por defecto» when that is not known.
 */
export function expenseCategoryAccountLabel(
  category: {
    account_code?: string | null;
    account_name?: string | null;
  },
  inherited?: AccountHint | null,
  blockedText: string | null = null,
): string {
  const code = category.account_code?.trim();
  if (!code) return defaultAccountLabel(inherited, blockedText);
  return accountCodeNameLabel(code, category.account_name);
}

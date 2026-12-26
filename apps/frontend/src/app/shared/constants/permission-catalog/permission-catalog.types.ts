/** Card of the panel where a permission is shown. `other` is only the fallback. */
export type PermissionModuleKey =
  | 'pos'
  | 'orders'
  | 'restaurant_ops'
  | 'manufacturing'
  | 'memberships'
  | 'hospitality'
  | 'products'
  | 'customers'
  | 'inventory'
  | 'dispatch'
  | 'ecommerce'
  | 'marketing'
  | 'finance'
  | 'reports'
  | 'documents'
  | 'flows'
  | 'help'
  | 'settings'
  | 'organization'
  | 'account'
  | 'platform'
  | 'other';

export interface PermissionEntry {
  /** `permissions.name`, exactly as in the seed. */
  readonly name: string;
  /** What the person can do with it, in plain Spanish. */
  readonly label: string;
  /** Extra everyday words the search understands. */
  readonly words: string;
  /** Reviewed by hand: it only shows things. «Solo ver» switches these on. */
  readonly viewOnly: boolean;
  /** Money, deletions, settings or sensitive data. */
  readonly sensitive: boolean;
}

export interface PermissionTheme {
  readonly module: PermissionModuleKey;
  readonly theme: string;
  readonly permissions: readonly PermissionEntry[];
}

type Entry = (name: string, label: string, words?: string) => PermissionEntry;

const entry =
  (viewOnly: boolean, sensitive: boolean): Entry =>
  (name, label, words = '') => ({ name, label, words, viewOnly, sensitive });

/** Only shows or downloads things. When in doubt it is NOT this one: use `act`. */
export const view = entry(true, false);
/** Only shows or downloads things, but salaries, bank data, health, security… */
export const viewSensitive = entry(true, true);
/** Creates, changes, sends, or a read that also does one of those. */
export const act = entry(false, false);
/** Same as `act`, and it touches money, deletes, configures or exposes data. */
export const actSensitive = entry(false, true);

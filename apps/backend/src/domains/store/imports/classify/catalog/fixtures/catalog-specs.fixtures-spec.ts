/**
 * Target specs the catalog specs classify against: the real catalog
 * (registered handlers + legacy mapper profiles), the customers adapter of
 * u3-04, the chart of accounts adapter of u3-09 and the opening balances
 * target, whose handler lands in O3.
 *
 * PLACEHOLDERS (R drops a profile mapping to a field its target does not
 * publish, silently, `rule-level.ts`):
 * - `products` comes from the legacy `bulk-column-mapper` profile until the
 *   v2 adapter of u3-03 registers;
 * - no other key is a placeholder since u3-10 published the opening balances.
 * A placeholder only fills a key the real catalog lacks. It is NOT replaced
 * automatically: `catalogForSpecs` builds the real catalog without an
 * `ImportTargetRegistry`, so a v2 handler registered later never shows up in
 * it. The tripwire is `placeholderKeysWithRealHandler` («ningún destino de
 * relleno tiene ya un handler real» in `source-profile-catalog.spec.ts`): it
 * fails as soon as production code declares a handler for a placeholder key.
 * Whoever publishes the handler keeps the keys its placeholder used (or updates
 * the Siigo / World Office profiles), then replaces the placeholder with the
 * real fields, as `CHART_OF_ACCOUNTS_SPEC` and `OPENING_BALANCES_SPEC` do.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { CHART_OF_ACCOUNTS_IMPORT_FIELDS } from '../../../adapters/accounting/chart-of-accounts.import-target';
import { OPENING_BALANCES_IMPORT_FIELDS } from '../../../adapters/accounting/opening-balances.plan';
import { CUSTOMER_IMPORT_FIELDS } from '../../../adapters/party/customers-import-target.adapter';
import {
  RegistryCascadeTargetCatalog,
  StaticCascadeTargetCatalog,
  defaultMovementImpact,
  type CascadeTargetSpec,
} from '../../cascade/target-catalog';

export const CUSTOMERS_SPEC: CascadeTargetSpec = {
  key: 'customers',
  fields: CUSTOMER_IMPORT_FIELDS,
  required_groups: [['full_name', 'first_name', 'legal_name', 'document_number']],
  movements: ['create', 'update', 'upsert'],
  impact: defaultMovementImpact,
};

/** The real fields of u3-09: the profiles are checked against them. */
export const CHART_OF_ACCOUNTS_SPEC: CascadeTargetSpec = {
  key: 'chart_of_accounts',
  fields: CHART_OF_ACCOUNTS_IMPORT_FIELDS,
  required_groups: [['code'], ['name']],
  movements: ['chart_upsert'],
  impact: () => 'high',
};

export const OPENING_BALANCES_SPEC: CascadeTargetSpec = {
  key: 'opening_balances',
  fields: OPENING_BALANCES_IMPORT_FIELDS,
  required_groups: [['account_code']],
  movements: ['opening_balance'],
  impact: () => 'high',
};

/** Targets written by this unit while their real handler does not exist. */
export const PLACEHOLDER_TARGET_SPECS: readonly CascadeTargetSpec[] = [];

/**
 * Production files (`src/`, specs and this catalog excluded) that declare an
 * import target handler for a placeholder key (`key: 'opening_balances'`,
 * `readonly key = 'opening_balances'`). Non-empty means the real target
 * exists: the placeholder must go and the profiles be checked against it.
 */
export function placeholderKeysWithRealHandler(srcRoot: string): string[] {
  // Nothing to look for: an empty list would match any empty key.
  if (PLACEHOLDER_TARGET_SPECS.length === 0) return [];
  const keys = PLACEHOLDER_TARGET_SPECS.map((s) => s.key).join('|');
  const declares = new RegExp(`\\bkey\\s*(?::|=)\\s*['"\`](${keys})['"\`]`);
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'node_modules' && path !== __dirname && path !== join(__dirname, '..')) walk(path);
      } else if (name.endsWith('.ts') && !/spec\.ts$/.test(name)) {
        const match = declares.exec(readFileSync(path, 'utf8'));
        if (match) hits.push(`${relative(srcRoot, path)}: ${match[1]}`);
      }
    }
  };
  walk(srcRoot);
  return hits;
}

/**
 * The catalog of today (handlers are NOT included: no registry is passed)
 * plus the targets above, only for the keys it lacks. A real handler for a
 * placeholder key does not replace it here: `placeholderKeysWithRealHandler`
 * is what catches that.
 */
export function catalogForSpecs(): StaticCascadeTargetCatalog {
  const base = new RegistryCascadeTargetCatalog().list();
  const missing = [CUSTOMERS_SPEC, CHART_OF_ACCOUNTS_SPEC, OPENING_BALANCES_SPEC, ...PLACEHOLDER_TARGET_SPECS].filter(
    (e) => !base.some((s) => s.key === e.key),
  );
  return new StaticCascadeTargetCatalog([...base, ...missing]);
}

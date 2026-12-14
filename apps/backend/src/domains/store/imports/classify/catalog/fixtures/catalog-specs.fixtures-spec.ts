/**
 * Target specs the catalog specs classify against: the real catalog
 * (registered handlers + legacy mapper profiles), the customers adapter of
 * u3-04 and the accounting targets whose handlers land in O3.
 *
 * PLACEHOLDERS (R drops a profile mapping to a field its target does not
 * publish, silently, `rule-level.ts`):
 * - `products` comes from the legacy `bulk-column-mapper` profile until the
 *   v2 adapter of u3-03 registers;
 * - `CHART_OF_ACCOUNTS_SPEC` follows the PUC layout until u3-09 publishes its
 *   adapter (it does not exist yet);
 * - `OPENING_BALANCES_SPEC` follows the trial-balance layout of §6.3 until
 *   u3-10 publishes its adapter.
 * A placeholder only fills a key the real catalog lacks. It is NOT replaced
 * automatically: `catalogForSpecs` builds the real catalog without an
 * `ImportTargetRegistry`, so a v2 handler registered later never shows up in
 * it. The tripwire is `placeholderKeysWithRealHandler` («ningún destino de
 * relleno tiene ya un handler real» in `source-profile-catalog.spec.ts`): it
 * fails as soon as production code declares a handler for a placeholder key.
 * Handoff to u3-09 / u3-10: publish exactly the keys these placeholders use
 * (or update the Siigo / World Office profiles), then delete the placeholder.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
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

export const CHART_OF_ACCOUNTS_SPEC: CascadeTargetSpec = {
  key: 'chart_of_accounts',
  fields: [
    { key: 'code', label: 'Código', type: 'string', required: true, synonyms: ['codigo', 'cuenta', 'codigo cuenta'] },
    { key: 'name', label: 'Nombre', type: 'string', required: true, synonyms: ['nombre', 'nombre cuenta'] },
    { key: 'account_type', label: 'Tipo', type: 'string', required: false, synonyms: ['tipo', 'clase'] },
    { key: 'nature', label: 'Naturaleza', type: 'string', required: false, synonyms: ['naturaleza'] },
    { key: 'parent_code', label: 'Cuenta padre', type: 'string', required: false, synonyms: ['cuenta padre'] },
    { key: 'accepts_entries', label: 'Acepta movimiento', type: 'boolean', required: false, synonyms: ['auxiliar', 'movimiento'] },
    { key: 'is_active', label: 'Activa', type: 'boolean', required: false, synonyms: ['activa', 'estado'] },
  ],
  required_groups: [['code'], ['name']],
  movements: ['chart_upsert'],
  impact: () => 'high',
};

export const OPENING_BALANCES_SPEC: CascadeTargetSpec = {
  key: 'opening_balances',
  fields: [
    { key: 'account_code', label: 'Cuenta', type: 'string', required: true, synonyms: ['cuenta', 'codigo cuenta'] },
    { key: 'account_name', label: 'Nombre de la cuenta', type: 'string', required: false, synonyms: ['nombre cuenta'] },
    { key: 'previous_balance', label: 'Saldo anterior', type: 'money', required: false, synonyms: ['saldo anterior', 'saldo inicial'] },
    { key: 'debit', label: 'Débito', type: 'money', required: false, synonyms: ['debito', 'debitos'] },
    { key: 'credit', label: 'Crédito', type: 'money', required: false, synonyms: ['credito', 'creditos'] },
    { key: 'final_balance', label: 'Saldo final', type: 'money', required: false, synonyms: ['saldo final', 'nuevo saldo'] },
    { key: 'third_party_tax_id', label: 'NIT del tercero', type: 'document', required: false, synonyms: ['nit'] },
    { key: 'third_party_name', label: 'Tercero', type: 'string', required: false, synonyms: ['tercero'] },
  ],
  required_groups: [['account_code']],
  movements: ['opening_balance'],
  impact: () => 'high',
};

/** Targets written by this unit while their real handler does not exist. */
export const PLACEHOLDER_TARGET_SPECS: readonly CascadeTargetSpec[] = [CHART_OF_ACCOUNTS_SPEC, OPENING_BALANCES_SPEC];

/**
 * Production files (`src/`, specs and this catalog excluded) that declare an
 * import target handler for a placeholder key (`key: 'opening_balances'`,
 * `readonly key = 'chart_of_accounts'`). Non-empty means the real target
 * exists: the placeholder must go and the profiles be checked against it.
 */
export function placeholderKeysWithRealHandler(srcRoot: string): string[] {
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
  const missing = [CUSTOMERS_SPEC, ...PLACEHOLDER_TARGET_SPECS].filter(
    (e) => !base.some((s) => s.key === e.key),
  );
  return new StaticCascadeTargetCatalog([...base, ...missing]);
}

/**
 * Target specs the catalog specs classify against: the real catalog
 * (registered handlers + legacy mapper profiles), the customers adapter of
 * u3-04 and the accounting targets whose handlers land in O3. Field keys of
 * `chart_of_accounts` are the ones of its adapter (u3-09); the ones of
 * `opening_balances` follow the trial-balance layout of §6.3 and are a
 * PLACEHOLDER until u3-10 publishes its adapter: u3-10 must replace
 * `OPENING_BALANCES_SPEC` with its real `fields` and rerun
 * `source-profile-catalog.spec.ts` («cada campo mapeado existe…»), or R
 * would drop the profile mapping of those columns silently.
 */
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

/** The catalog of today plus the targets above (they replace any same key). */
export function catalogForSpecs(): StaticCascadeTargetCatalog {
  const extra = [CUSTOMERS_SPEC, CHART_OF_ACCOUNTS_SPEC, OPENING_BALANCES_SPEC];
  const base = new RegistryCascadeTargetCatalog().list().filter((s) => !extra.some((e) => e.key === s.key));
  return new StaticCascadeTargetCatalog([...base, ...extra]);
}

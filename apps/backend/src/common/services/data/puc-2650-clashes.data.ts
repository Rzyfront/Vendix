import { getColombiaPucAccounts } from './colombia-puc.data';

/**
 * r3 H4 — codes whose Vendix PUC name means ANOTHER concept in the Decreto
 * 2650 numbering (AUDITORIA §5). Inside a plan seeded by Vendix they are
 * coherent (the name says what they hold), but they must never be created
 * with the Vendix name in a plan that follows the 2650: a contador would read
 * them with the 2650 meaning. There the engine resolves the concept by
 * meaning (single equivalent or «Partidas por Clasificar», with notice).
 *
 *   135510 / 135515 / 135517  2650: anticipo de ICA / retención en la fuente / IVA retenido
 *   138005                    2650: depositarios (r5 H5)
 *   236520 / 236525           2650: comisiones / servicios
 *   237025 / 237030 / 237035  2650: embargos / libranzas / sindicatos
 *   251005                    2650: ley laboral anterior
 *   414010                    2650: campamento y otros tipos de hospedaje (r7 H19)
 *   425005                    2650: recuperaciones, no utilidad en venta de PPE (r7 H19)
 *   5105|5205|7205 68/69/70   2650: ARP / EPS / pensiones
 *   529505                    2650: comisiones
 *   531010                    2650: venta de cartera
 *   531520                    2650: impuestos asumidos (r5 H5)
 *
 * Mirrored in 20270310085000_account_mapping_defaults_to_auxiliaries (step
 * 1b); pinned by system-account-meanings.migration.spec.ts.
 */
export const DECRETO_2650_CLASH_CODES: readonly string[] = [
  '135510',
  '135515',
  '135517',
  '138005',
  '236520',
  '236525',
  '237025',
  '237030',
  '237035',
  '251005',
  '414010',
  '425005',
  '510568',
  '510569',
  '510570',
  '520568',
  '520569',
  '520570',
  '529505',
  '531010',
  '531520',
  '720568',
  '720569',
  '720570',
];

function plainName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when the plan follows the Vendix numbering: at least one of the clash
 * codes carries its Vendix name. Without that evidence (empty of clash codes,
 * or with 2650 names) the plan is treated as foreign: conservative.
 */
export function isVendixNumberedPlan(
  plan: ReadonlyArray<{ code: string; name: string }>,
): boolean {
  const vendix = new Map(
    getColombiaPucAccounts()
      .filter((a) => DECRETO_2650_CLASH_CODES.includes(a.code))
      .map((a) => [a.code, plainName(a.name)]),
  );
  return plan.some((a) => vendix.get(a.code) === plainName(a.name));
}

/**
 * Codes of the Vendix PUC that a forced seed must NOT create in an existing
 * plan: clash codes when the plan is not Vendix-numbered, accounts whose
 * parent in the plan receives movements or is of another type, and the
 * descendants of any skipped account. Empty plan → nothing skipped.
 */
export function forcedSeedSkips(
  accounts: ReadonlyArray<{ code: string; account_type: string; parent_code?: string | null }>,
  plan: ReadonlyArray<{ code: string; name: string; accepts_entries: boolean; account_type: string }>,
): Set<string> {
  const skips = new Set<string>();
  if (plan.length === 0) return skips;
  const vendix = isVendixNumberedPlan(plan);
  const by_code = new Map(plan.map((a) => [a.code, a]));
  for (const account of accounts) {
    if (by_code.has(account.code)) continue;
    const parent = account.parent_code ? by_code.get(account.parent_code) : undefined;
    if (
      (!vendix && DECRETO_2650_CLASH_CODES.includes(account.code)) ||
      (account.parent_code && skips.has(account.parent_code)) ||
      (parent && (parent.accepts_entries || parent.account_type !== account.account_type))
    ) {
      skips.add(account.code);
    }
  }
  return skips;
}

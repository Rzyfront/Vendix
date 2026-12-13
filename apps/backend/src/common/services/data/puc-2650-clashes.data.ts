import { getColombiaPucAccounts } from './colombia-puc.data';
import { DEFAULT_ACCOUNT_MAPPINGS, RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from './default-account-mappings.data';

/**
 * r3 H4 — codes whose Vendix PUC name means ANOTHER concept in the Decreto
 * 2650 numbering (AUDITORIA §5). Inside a plan seeded by Vendix they are
 * coherent (the name says what they hold), but they must never be created
 * with the Vendix name in a plan that follows the 2650: a contador would read
 * them with the 2650 meaning. There the engine resolves the concept by
 * meaning (single equivalent or «Partidas por Clasificar», with notice).
 *
 *   132005                    2650: filiales (Vendix: vinculados económicos nacionales)
 *   135510 / 135515 / 135517  2650: anticipo de ICA / retención en la fuente / IVA retenido
 *   138005                    2650: depositarios (r5 H5)
 *   231505                    2650: matriz (Vendix: a compañías vinculadas)
 *   236520 / 236525           2650: comisiones / servicios
 *   237025 / 237030 / 237035  2650: embargos / libranzas / sindicatos
 *   251005                    2650: ley laboral anterior
 *   414010                    2650: campamento y otros tipos de hospedaje (r7 H19)
 *   417005                    2650: eliminación de desperdicios y aguas residuales (r8 H6)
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
  '132005',
  '135510',
  '135515',
  '135517',
  '138005',
  '231505',
  '236520',
  '236525',
  '237025',
  '237030',
  '237035',
  '251005',
  '414010',
  '417005',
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
 * codes carries its Vendix name AND none of them carries another name (r9
 * H7: a 2650 plan completed by a forced seed has both; creating the rest of
 * the clash codes there would leave two accounts for one concept, e.g.
 * 510568 «Aportes a EPS» next to the 2650's 510569 «Aportes EPS»). Without
 * that evidence the plan is treated as foreign: conservative.
 */
export function isVendixNumberedPlan(
  plan: ReadonlyArray<{ code: string; name: string }>,
): boolean {
  const vendix = new Map(
    getColombiaPucAccounts()
      .filter((a) => DECRETO_2650_CLASH_CODES.includes(a.code))
      .map((a) => [a.code, plainName(a.name)]),
  );
  const clashes = plan.filter((a) => vendix.has(a.code));
  return (
    clashes.length > 0 &&
    clashes.every((a) => vendix.get(a.code) === plainName(a.name))
  );
}

/**
 * S11 — a distinctive word (accent- and case-insensitive) of the Vendix PUC
 * name of each parent under which an auxiliary of the defaults may be
 * created in an existing plan. Same table as steps 1a/1b of
 * 20270310085000_account_mapping_defaults_to_auxiliaries (pinned by
 * system-account-meanings.migration.spec.ts). In the Decreto 2650, 2436 is
 * «De vehículos automotores» and 4245 «Utilidad en venta de PPE»: no stem
 * matches, so nothing is created under them.
 */
export const PUC_PARENT_NAME_STEMS: Readonly<Record<string, string>> = {
  '3': 'patri', '13': 'deudo', '37': 'resul',
  '1105': 'caja', '1110': 'banco', '1305': 'clien', '1320': 'vincu',
  '1330': 'antic', '1355': 'contr', '1365': 'traba', '1380': 'deudo',
  '1435': 'merca', '1520': 'maqui', '1592': 'depre', '2205': 'prove',
  '2315': 'vincu', '2335': 'costo', '2355': 'accio', '2365': 'reten',
  '2370': 'reten', '2380': 'acree', '2408': 'impue', '2412': 'indus',
  '2436': 'consu', '2505': 'salar', '2510': 'conso', '2515': 'inter',
  '2520': 'servi', '2525': 'conso', '2805': 'antic', '3105': 'suscr',
  '3705': 'utili', '4120': 'manuf', '4135': 'comer', '4170': 'servi', '4175': 'devol',
  '4245': 'inver', '4250': 'utili', '4295': 'diver', '5105': 'perso',
  '5135': 'servi', '5160': 'depre', '5195': 'diver', '5199': 'provi',
  '5205': 'perso', '5295': 'diver', '5305': 'finan', '5310': 'perdi',
  '5315': 'extra', '5395': 'diver', '6120': 'manuf', '6135': 'comer',
  '7205': 'direc',
};

/** True when `name` carries the distinctive word of the Vendix parent `code`. */
export function parentMeansVendix(code: string, name: string): boolean {
  const stem = PUC_PARENT_NAME_STEMS[code];
  return !!stem && plainName(name).includes(stem);
}

/**
 * Codes a forced seed may create in a plan that does NOT follow the Vendix
 * numbering (r8 H5): only the auxiliaries the system posts to by default
 * (mapping defaults, retefuente by `applies_to`, labor retefuente), without
 * the 2650 clash codes. Industry presets (413005, 417005, 614010…) and the
 * rest of the Vendix catalog are not created there: their numbers mean
 * other concepts in the 2650; the wizard and the engine resolve them by
 * meaning (equivalent or «Partidas por Clasificar» with notice).
 */
export function foreignPlanSeedableCodes(): ReadonlySet<string> {
  const codes = new Set<string>([
    ...Object.values(DEFAULT_ACCOUNT_MAPPINGS).map((d) => d.code),
    ...Object.values(RETEFUENTE_ACCOUNT_BY_APPLIES_TO),
    '236505',
  ]);
  for (const code of DECRETO_2650_CLASH_CODES) codes.delete(code);
  return codes;
}

/**
 * Codes of the Vendix PUC that a forced seed must NOT create in an existing
 * plan: accounts whose parent in the plan receives movements or is of
 * another type, and the descendants of any skipped account. In a plan that
 * does not follow the Vendix numbering (r8 H5, Rafael decision 10), also
 * every code outside `foreignPlanSeedableCodes`, and any code whose parent
 * is missing or does not carry the Vendix parent's distinctive word (same
 * rule as the defaults migration). Empty plan → nothing skipped.
 */
export function forcedSeedSkips(
  accounts: ReadonlyArray<{ code: string; account_type: string; parent_code?: string | null }>,
  plan: ReadonlyArray<{ code: string; name: string; accepts_entries: boolean; account_type: string }>,
): Set<string> {
  const skips = new Set<string>();
  if (plan.length === 0) return skips;
  const vendix = isVendixNumberedPlan(plan);
  const seedable = vendix ? null : foreignPlanSeedableCodes();
  const by_code = new Map(plan.map((a) => [a.code, a]));
  for (const account of accounts) {
    if (by_code.has(account.code)) continue;
    const parent = account.parent_code ? by_code.get(account.parent_code) : undefined;
    const foreignSkip =
      !!seedable &&
      (!seedable.has(account.code) ||
        !account.parent_code ||
        !parent ||
        !parentMeansVendix(account.parent_code, parent.name));
    if (
      foreignSkip ||
      (account.parent_code && skips.has(account.parent_code)) ||
      (parent && (parent.accepts_entries || parent.account_type !== account.account_type))
    ) {
      skips.add(account.code);
    }
  }
  return skips;
}

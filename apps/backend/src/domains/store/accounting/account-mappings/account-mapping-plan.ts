/**
 * D3 — reading one accounting entity's plan for the resolver
 * (`account-mapping-resolver.ts`). Plain functions over a Prisma client so the
 * Mapeos screen, the wizard proposal and the fiscal status
 * (`FiscalStatusService`, r5 H1) apply the exact same decision the posting
 * engine applies, without a dependency on `AccountMappingService`.
 */
import { Prisma } from '@prisma/client';
import {
  DEFAULT_ACCOUNT_MAPPINGS,
  mappingKeysForOrganization,
} from '../../../../common/services/data/default-account-mappings.data';
import { MatchableAccount } from '../../../../common/services/data/system-account-meanings.data';
import {
  decideMappingAccount,
  equivalentPrefix,
  MappingDecision,
  MappingOrigin,
} from './account-mapping-resolver';

export interface PlanAccount extends MatchableAccount {
  id: number;
  name: string;
  account_type: string;
  nature: string;
  is_active: boolean;
  accepts_entries: boolean;
  accounting_entity_id: number | null;
  parent_name: string | null;
}

export const PLAN_ACCOUNT_SELECT = {
  id: true,
  code: true,
  name: true,
  account_type: true,
  nature: true,
  is_active: true,
  accepts_entries: true,
  accounting_entity_id: true,
  parent: { select: { name: true } },
} as const;

/** Rows of PLAN_ACCOUNT_SELECT → by code, entity account preferred. */
export function toPlanAccountMap(
  rows: ReadonlyArray<{
    id: number;
    code: string;
    name: string;
    account_type: string;
    nature: string;
    is_active: boolean;
    accepts_entries: boolean;
    accounting_entity_id: number | null;
    parent?: { name: string } | null;
  }>,
  accounting_entity_id: number | null,
): Map<string, PlanAccount> {
  const map = new Map<string, PlanAccount>();
  for (const row of rows) {
    const current = map.get(row.code);
    if (current && current.accounting_entity_id === accounting_entity_id) continue;
    const { parent, ...rest } = row;
    map.set(row.code, { ...rest, parent_name: parent?.name ?? null });
  }
  return map;
}

/** Minimal client surface: `prisma.withoutScope()` or a transaction. */
export type PlanClient = Pick<Prisma.TransactionClient, 'chart_of_accounts'>;

/**
 * Plan accounts (with parent name) by code list or 4-digit prefix. Entity
 * accounts win over legacy organization-wide ones with the same code.
 */
export async function loadPlanAccounts(
  client: PlanClient,
  organization_id: number,
  accounting_entity_id: number | null,
  filter: { codes?: string[]; prefix?: string },
): Promise<Map<string, PlanAccount>> {
  const rows = await client.chart_of_accounts.findMany({
    where: {
      organization_id,
      ...(accounting_entity_id != null
        ? {
            OR: [{ accounting_entity_id }, { accounting_entity_id: null }],
          }
        : { accounting_entity_id: null }),
      ...(filter.codes && { code: { in: filter.codes } }),
      ...(filter.prefix && { code: { startsWith: filter.prefix } }),
    },
    select: PLAN_ACCOUNT_SELECT,
    orderBy: { accounting_entity_id: 'desc' },
  });
  return toPlanAccountMap(rows, accounting_entity_id);
}

/**
 * The resolver decision for many (key, code, origin) at once against one
 * plan: one query for the configured codes and, only when some system code
 * does not match, one query for the equivalent candidates of their PUC
 * accounts.
 */
export async function decideManyInPlan(
  client: PlanClient,
  organization_id: number,
  accounting_entity_id: number | null,
  items: ReadonlyArray<{ mapping_key: string; code: string; origin: MappingOrigin }>,
): Promise<{ plan: Map<string, PlanAccount>; decisions: MappingDecision<PlanAccount>[] }> {
  if (accounting_entity_id == null) {
    return {
      plan: new Map(),
      decisions: items.map(
        (i) => decideMappingAccount({ ...i, account: null }) as MappingDecision<PlanAccount>,
      ),
    };
  }
  const plan = await loadPlanAccounts(client, organization_id, accounting_entity_id, {
    codes: [...new Set(items.map((i) => i.code))],
  });
  const first = items.map((i) =>
    decideMappingAccount({ ...i, account: plan.get(i.code) ?? null }),
  );
  const prefixes = new Set<string>();
  items.forEach((i, idx) => {
    if (first[idx].status !== 'ok' && i.origin === 'system') {
      const p = equivalentPrefix(i.mapping_key, i.code);
      if (p) prefixes.add(p);
    }
  });
  const by_prefix = new Map<string, PlanAccount[]>();
  if (prefixes.size > 0) {
    const rows = await client.chart_of_accounts.findMany({
      where: {
        organization_id,
        OR: [{ accounting_entity_id }, { accounting_entity_id: null }],
        AND: [{ OR: [...prefixes].map((p) => ({ code: { startsWith: p } })) }],
      },
      select: PLAN_ACCOUNT_SELECT,
      orderBy: { accounting_entity_id: 'desc' },
    });
    for (const account of toPlanAccountMap(rows, accounting_entity_id).values()) {
      const p = account.code.slice(0, 4);
      if (prefixes.has(p)) by_prefix.set(p, [...(by_prefix.get(p) ?? []), account]);
    }
  }
  const decisions = items.map((i, idx) => {
    if (first[idx].status === 'ok' || i.origin === 'user') {
      return first[idx] as MappingDecision<PlanAccount>;
    }
    const p = equivalentPrefix(i.mapping_key, i.code);
    return decideMappingAccount({
      ...i,
      account: plan.get(i.code) ?? null,
      candidates: p ? by_prefix.get(p) ?? [] : [],
    });
  });
  return { plan, decisions };
}

/**
 * r5 H1 — what the engine does with every mapping key of one scope: the
 * persisted rows of that scope (store rows for fiscal STORE, organization
 * rows for fiscal ORGANIZATION) and, for the keys without a row, the system
 * default from code (D4: defaults are not seeded). `suspense_keys` are the
 * keys whose entries would go to «Partidas por Clasificar».
 */
export async function mappingCoverage(
  client: PlanClient,
  organization_id: number,
  accounting_entity_id: number | null,
  rows: ReadonlyArray<{ mapping_key: string; code: string; origin: MappingOrigin }>,
  is_platform = false,
): Promise<{ total_keys: number; suspense_keys: string[] }> {
  const row_by_key = new Map(rows.map((r) => [r.mapping_key, r]));
  // L11/L12: `saas_*` only count for the platform organization; the IVA
  // self-withholding keys count for nobody (see `mappingKeysForOrganization`).
  const items = mappingKeysForOrganization(is_platform).map(
    (mapping_key) =>
      row_by_key.get(mapping_key) ?? {
        mapping_key,
        code: DEFAULT_ACCOUNT_MAPPINGS[mapping_key].code,
        origin: 'system' as MappingOrigin,
      },
  );
  const { decisions } = await decideManyInPlan(
    client,
    organization_id,
    accounting_entity_id,
    items,
  );
  return {
    total_keys: items.length,
    suspense_keys: items
      .filter((_, idx) => !decisions[idx].account)
      .map((i) => i.mapping_key),
  };
}

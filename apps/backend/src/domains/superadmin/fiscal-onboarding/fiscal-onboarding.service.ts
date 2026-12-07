import { Injectable, Logger } from '@nestjs/common';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { PlatformOrgService } from '@common/services/platform-org.service';
import { PlanAccessService } from '../../store/subscriptions/services/plan-access.service';
import { FiscalOnboardingQueryDto } from './dto/fiscal-onboarding-query.dto';
import {
  FISCAL_ONBOARDING_STATES,
  FiscalOnboardingEnvironment,
  FiscalOnboardingState,
  OnboardingConfigSnapshot,
  OnboardingResolutionSnapshot,
  daysSince,
  deriveFiscalOnboarding,
} from './fiscal-onboarding.derivation';

export interface FiscalOnboardingPlan {
  code: string;
  name: string;
}

/** One row of the list: a store, or the organization when it files as one. */
export interface FiscalOnboardingRow {
  key: string;
  scope: 'STORE' | 'ORGANIZATION';
  organization_id: number;
  organization_name: string;
  store_id: number | null;
  store_name: string | null;
  account_type: string;
  state: FiscalOnboardingState;
  attention_reason: string | null;
  environment: FiscalOnboardingEnvironment;
  started_at: string | null;
  days_since_start: number;
  certificate_expiry: string | null;
  has_production_resolution: boolean;
  /** Plans in force (one per store; several for an organization row). */
  plans: FiscalOnboardingPlan[];
  /**
   * Same rule as the emission gate: `false` = the plan is configured NOT to
   * emit; `null` = undefined/unresolvable (never restricts) or not applicable
   * (Vendix Factura API partners, governed by their API plan).
   */
  plan_includes_emission: boolean | null;
  /** Configured electronic invoicing but the plan does not emit: upgrade. */
  upgrade_opportunity: boolean;
}

export interface FiscalOnboardingSummary {
  total: number;
  by_state: Record<FiscalOnboardingState, number>;
  upgrade_opportunity: number;
}

export interface FiscalOnboardingListResult {
  data: FiscalOnboardingRow[];
  total: number;
  page: number;
  limit: number;
  summary: FiscalOnboardingSummary;
  /** Plans present in the universe, for the plan filter. */
  plans: FiscalOnboardingPlan[];
}

interface TenantGroup {
  key: string;
  scope: 'STORE' | 'ORGANIZATION';
  organization_id: number;
  organization_name: string;
  account_type: string;
  store_id: number | null;
  store_name: string | null;
  accounting_entity_ids: Set<number>;
  configs: OnboardingConfigSnapshot[];
}

interface StoreEmission {
  plan: FiscalOnboardingPlan | null;
  enabled: boolean | null;
}

const PLAN_LOOKUP_CHUNK = 10;

/**
 * QUI-1082 — super-admin list of the fiscal onboarding across tenants.
 *
 * Universe: every store (or organization, when `fiscal_scope =
 * ORGANIZATION`) that started its fiscal configuration, i.e. has at least one
 * DIAN configuration. Since QUI-680 the onboarding is open to every plan, so
 * this is no longer "who bought a fiscal plan".
 *
 * The state is derived on every read (`deriveFiscalOnboarding`), never
 * stored. The plan signal reuses `PlanAccessService` — the same resolution the
 * emission gate uses — so "configured invoicing but the plan does not emit"
 * here means exactly "would get the plan 403 when emitting".
 *
 * Read-only. Filters apply after the derivation because the state is not a
 * column; the universe is bounded (tenants with a DIAN configuration).
 */
@Injectable()
export class FiscalOnboardingService {
  private readonly logger = new Logger(FiscalOnboardingService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly platformOrg: PlatformOrgService,
    private readonly planAccess: PlanAccessService,
  ) {}

  async list(
    query: FiscalOnboardingQueryDto,
    now: Date = new Date(),
  ): Promise<FiscalOnboardingListResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const universe = await this.buildUniverse(
      query.include_non_production === true,
      now,
    );

    const summary = this.summarize(universe);
    const plans = this.planFacets(universe);
    const filtered = this.applyFilters(universe, query);
    const start = (page - 1) * limit;

    return {
      data: filtered.slice(start, start + limit),
      total: filtered.length,
      page,
      limit,
      summary,
      plans,
    };
  }

  private async buildUniverse(
    includeNonProduction: boolean,
    now: Date,
  ): Promise<FiscalOnboardingRow[]> {
    const client = this.prisma.withoutScope();
    const platformOrgId = await this.platformOrg
      .getPlatformOrganizationId()
      .catch(() => null);

    const configs = await client.dian_configurations.findMany({
      where: {
        ...(platformOrgId ? { organization_id: { not: platformOrgId } } : {}),
        ...(includeNonProduction
          ? {}
          : { organization: { mode: 'production' } }),
      },
      select: {
        organization_id: true,
        store_id: true,
        accounting_entity_id: true,
        configuration_type: true,
        environment: true,
        enablement_status: true,
        certificate_s3_key: true,
        certificate_kms_key_id: true,
        certificate_expiry: true,
        created_at: true,
        organization: {
          select: {
            name: true,
            fiscal_scope: true,
            account_type: true,
          },
        },
        store: { select: { name: true, is_active: true } },
      },
    });

    const groups = new Map<string, TenantGroup>();
    for (const row of configs) {
      const byOrganization =
        row.organization.fiscal_scope === 'ORGANIZATION' ||
        row.store_id == null;
      // An inactive store is out of operation: it is not onboarding anymore.
      if (!byOrganization && row.store && !row.store.is_active) continue;
      const key = byOrganization
        ? `org:${row.organization_id}`
        : `store:${row.store_id}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          scope: byOrganization ? 'ORGANIZATION' : 'STORE',
          organization_id: row.organization_id,
          organization_name: row.organization.name,
          account_type: String(row.organization.account_type),
          store_id: byOrganization ? null : row.store_id,
          store_name: byOrganization ? null : (row.store?.name ?? null),
          accounting_entity_ids: new Set(),
          configs: [],
        };
        groups.set(key, group);
      }
      group.accounting_entity_ids.add(row.accounting_entity_id);
      group.configs.push({
        configuration_type: String(row.configuration_type),
        environment: String(row.environment),
        enablement_status: String(row.enablement_status),
        has_certificate: Boolean(
          row.certificate_s3_key || row.certificate_kms_key_id,
        ),
        certificate_expiry: row.certificate_expiry,
        created_at: row.created_at,
      });
    }
    if (!groups.size) return [];

    const entityIds = new Set<number>();
    for (const group of groups.values()) {
      group.accounting_entity_ids.forEach((id) => entityIds.add(id));
    }
    const resolutions = await client.invoice_resolutions.findMany({
      where: {
        accounting_entity_id: { in: [...entityIds] },
        is_active: true,
        archived_at: null,
      },
      select: {
        accounting_entity_id: true,
        prefix: true,
        document_type: true,
        is_active: true,
        valid_to: true,
      },
    });
    const resolutionsByEntity = new Map<number, OnboardingResolutionSnapshot[]>();
    for (const r of resolutions) {
      const list = resolutionsByEntity.get(r.accounting_entity_id) ?? [];
      list.push({
        prefix: r.prefix,
        document_type: String(r.document_type),
        is_active: r.is_active,
        valid_to: r.valid_to,
      });
      resolutionsByEntity.set(r.accounting_entity_id, list);
    }

    const emissions = await this.emissionByStore(groups);

    const rows: FiscalOnboardingRow[] = [];
    for (const group of groups.values()) {
      const tenantResolutions = [...group.accounting_entity_ids].flatMap(
        (id) => resolutionsByEntity.get(id) ?? [],
      );
      const derived = deriveFiscalOnboarding(
        group.configs,
        tenantResolutions,
        now,
      );
      if (!derived) continue;

      const storeIds =
        group.scope === 'STORE'
          ? [group.store_id as number]
          : emissions.storesByOrg.get(group.organization_id) ?? [];
      const perStore = storeIds
        .map((id) => emissions.byStore.get(id))
        .filter((e): e is StoreEmission => Boolean(e));
      const plans = dedupePlans(
        perStore.map((e) => e.plan).filter((p): p is FiscalOnboardingPlan => !!p),
      );
      const plan_includes_emission =
        group.account_type === 'API_PARTNER'
          ? null
          : emissionIncluded(perStore.map((e) => e.enabled));

      rows.push({
        key: group.key,
        scope: group.scope,
        organization_id: group.organization_id,
        organization_name: group.organization_name,
        store_id: group.store_id,
        store_name: group.store_name,
        account_type: group.account_type,
        state: derived.state,
        attention_reason: derived.attention_reason,
        environment: derived.environment,
        started_at: derived.started_at?.toISOString() ?? null,
        days_since_start: daysSince(derived.started_at, now),
        certificate_expiry: derived.certificate_expiry?.toISOString() ?? null,
        has_production_resolution: derived.has_production_resolution,
        plans,
        plan_includes_emission,
        upgrade_opportunity: plan_includes_emission === false,
      });
    }

    // Oldest onboarding first: what has been waiting the longest is on top.
    return rows.sort(
      (a, b) =>
        b.days_since_start - a.days_since_start || a.key.localeCompare(b.key),
    );
  }

  /**
   * Plan in force and emission switch of every store involved: the store of a
   * store row, every active store of an organization row (union rule of
   * `PlanAccessService.switchesForOrganization`). Fail-open per store, like
   * the gate: an unresolvable plan never reads as "does not emit".
   */
  private async emissionByStore(groups: Map<string, TenantGroup>): Promise<{
    byStore: Map<number, StoreEmission>;
    storesByOrg: Map<number, number[]>;
  }> {
    const storeIds = new Set<number>();
    const orgIds = new Set<number>();
    for (const group of groups.values()) {
      if (group.scope === 'STORE') storeIds.add(group.store_id as number);
      else orgIds.add(group.organization_id);
    }

    const storesByOrg = new Map<number, number[]>();
    if (orgIds.size) {
      const orgStores = await this.prisma.withoutScope().stores.findMany({
        where: { organization_id: { in: [...orgIds] }, is_active: true },
        select: { id: true, organization_id: true },
      });
      for (const store of orgStores) {
        const list = storesByOrg.get(store.organization_id) ?? [];
        list.push(store.id);
        storesByOrg.set(store.organization_id, list);
        storeIds.add(store.id);
      }
    }

    const byStore = new Map<number, StoreEmission>();
    const ids = [...storeIds];
    for (let i = 0; i < ids.length; i += PLAN_LOOKUP_CHUNK) {
      const chunk = ids.slice(i, i + PLAN_LOOKUP_CHUNK);
      const results = await Promise.all(
        chunk.map(async (id) => {
          try {
            const { current, enabled } =
              await this.planAccess.emissionForStore(id);
            return [
              id,
              {
                plan: current ? { code: current.code, name: current.name } : null,
                enabled,
              },
            ] as const;
          } catch (error) {
            this.logger.warn(
              `plan unresolved for store=${id}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            return [id, { plan: null, enabled: null }] as const;
          }
        }),
      );
      results.forEach(([id, emission]) => byStore.set(id, emission));
    }
    return { byStore, storesByOrg };
  }

  private applyFilters(
    rows: FiscalOnboardingRow[],
    query: FiscalOnboardingQueryDto,
  ): FiscalOnboardingRow[] {
    const search = query.search?.trim().toLowerCase();
    return rows.filter((row) => {
      if (query.state && row.state !== query.state) return false;
      if (query.environment && row.environment !== query.environment) {
        return false;
      }
      if (query.scope && row.scope !== query.scope) return false;
      if (query.plan && !row.plans.some((p) => p.code === query.plan)) {
        return false;
      }
      if (query.min_days != null && row.days_since_start < query.min_days) {
        return false;
      }
      if (query.max_days != null && row.days_since_start > query.max_days) {
        return false;
      }
      if (
        query.upgrade_opportunity != null &&
        row.upgrade_opportunity !== query.upgrade_opportunity
      ) {
        return false;
      }
      if (search) {
        const haystack =
          `${row.organization_name} ${row.store_name ?? ''}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });
  }

  private summarize(rows: FiscalOnboardingRow[]): FiscalOnboardingSummary {
    const by_state = Object.fromEntries(
      FISCAL_ONBOARDING_STATES.map((s) => [s, 0]),
    ) as Record<FiscalOnboardingState, number>;
    let upgrade_opportunity = 0;
    for (const row of rows) {
      by_state[row.state] += 1;
      if (row.upgrade_opportunity) upgrade_opportunity += 1;
    }
    return { total: rows.length, by_state, upgrade_opportunity };
  }

  private planFacets(rows: FiscalOnboardingRow[]): FiscalOnboardingPlan[] {
    return dedupePlans(rows.flatMap((r) => r.plans)).sort((a, b) =>
      a.name.localeCompare(b.name, 'es'),
    );
  }
}

function dedupePlans(plans: FiscalOnboardingPlan[]): FiscalOnboardingPlan[] {
  const seen = new Map<string, FiscalOnboardingPlan>();
  for (const plan of plans) if (!seen.has(plan.code)) seen.set(plan.code, plan);
  return [...seen.values()];
}

/**
 * Union rule of the emission gate: blocked (`false`) only when EVERY store has
 * the plan configured not to emit; any store that emits → `true`; otherwise
 * undefined (`null`, never restricts).
 */
export function emissionIncluded(perStore: Array<boolean | null>): boolean | null {
  if (!perStore.length) return null;
  if (perStore.every((e) => e === false)) return false;
  if (perStore.some((e) => e === true)) return true;
  return null;
}

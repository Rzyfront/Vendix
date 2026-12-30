import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  AI_FEATURE_KEYS,
  isAIFeatureKey,
} from '../../../store/subscriptions/types/access.types';
import { PlanSwitchesService } from '../../../../common/access/plan-switches.service';
import {
  CreatePlanDto,
  UpdatePlanDto,
  PlanQueryDto,
  PlanPricingDto,
} from '../dto';
import { parseWorkflowLimits } from '../../../store/workflows/limits/workflow-limits.validation';
import {
  AIEntitlement,
  legacyFlagsToAIEntitlements,
} from '../../../store/subscriptions/types/ai-capabilities';
import {
  completeAIEntitlements,
  planAIEntitlements,
  writeAIEntitlementsToLegacyFlags,
} from '../../../store/subscriptions/services/ai-entitlements.logic';
import {
  resolveTermsCreate,
  resolveTermsUpdate,
} from '../utils/plan-terms.util';
import {
  API_PLAN_AI_MESSAGE,
  ApiPlanAIInput,
  activeAIInputs,
} from '../utils/api-plan-ai.util';
import { withAIEngineDefaults } from '../../../store/subscriptions/services/ai-engine-plan-defaults';
import { defaultVoiceSecondsForTier } from '../../../store/subscriptions/types/ai-pool';
import {
  aiEntitlementRowData,
  loadPlanAIEntitlements,
  parsePlanAIEntitlements,
  rowsAfterLegacySave,
  upsertPlanAIEntitlements,
} from './plan-ai-entitlements.write';

/** T12 — AI rows and legacy JSON a save writes together (dual write). */
interface PlanAIWrite {
  flags: unknown;
  rows: AIEntitlement[];
  /** Ids rewritten on rows that already exist; omitted = all of them. */
  overwrite?: Set<string>;
}

@Injectable()
export class PlansService {
  private readonly logger = new Logger(PlansService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    // AccessModule es @Global: se resuelve sin importarlo en el módulo.
    @Optional() private readonly planSwitches?: PlanSwitchesService,
  ) {}

  /**
   * F6 — Go/no-go del plan contra el catálogo vivo del Engine.
   *
   * Reglas (todas → 400 `SUBSCRIPTION_VALIDATION`, nunca 500 crudo):
   *  1. Cada key superior de `ai_feature_flags` debe ser una categoría IA
   *     canónica (el mismo dominio que `ai_engine_applications`
   *     usa en `ai_feature_category`) o un campo conocido
   *     (`agents_allowed`; `tools_allowed` se tolera como inerte). Una key desconocida es una
   *     referencia rota: el gate nunca la evaluaría.
   *  2. Cada entrada de `agents_allowed` (nivel superior o anidada en la
   *     config de una feature, p. ej. `tool_agents.agents_allowed`) debe
   *     existir como `key` en `ai_agents`.
   *  3. `tools_allowed` ya no se valida: el plan no restringe herramientas
   *     (N4, las limita el rol), así que un valor heredado es inerte y se
   *     acepta tal cual.
   *
   * En update, los agents desconocidos que YA estaban guardadas en el
   * mismo punto (`persistedFlags`, por feature) se toleran con warn: las
   * persistió una versión anterior del catálogo/frontend y el form las
   * reenvía; solo se rechaza lo desconocido que se AÑADE. En create
   * (`persistedFlags` ausente) el rechazo es total.
   *
   * Los refs se validen estén o no habilitadas las features: un typo con el
   * switch apagado rompería igual al encenderlo. Sin tablas nuevas: solo
   * lecturas a `ai_agents`.
   */
  private async assertAIFlagsLinked(
    flags: unknown,
    persistedFlags?: unknown,
    planId?: number,
  ): Promise<void> {
    if (flags === undefined || flags === null) return;
    if (typeof flags !== 'object' || Array.isArray(flags)) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        'ai_feature_flags must be an object keyed by AI feature category',
        { field: 'ai_feature_flags' },
      );
    }

    const raw = flags as Record<string, unknown>;
    const knownCategories = new Set<string>(AI_FEATURE_KEYS as readonly string[]);
    const allowlistFields = new Set(['agents_allowed']);
    // Legacy key: accepted anywhere it used to be, never validated (inert).
    const inertFields = new Set(['tools_allowed']);

    const unknownKeys = Object.keys(raw).filter(
      (key) => !knownCategories.has(key) &&
        !allowlistFields.has(key) &&
        !inertFields.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        `Plan references unknown AI feature categories: ${unknownKeys.join(', ')}`,
        {
          field: 'ai_feature_flags',
          unknown_keys: unknownKeys,
          valid_categories: [...knownCategories],
        },
      );
    }

    const agentKeys = new Set<string>();
    // Valor ya guardado por ubicación (`path` + campo) para tolerar heredados.
    const persistedByLocation = new Map<string, Set<string>>();
    const locationsByItem = new Map<string, Set<string>>();
    const readPersisted = (holder: unknown, path: string) => {
      if (holder === null || typeof holder !== 'object' || Array.isArray(holder)) {
        return;
      }
      for (const field of allowlistFields) {
        const value = (holder as Record<string, unknown>)[field];
        if (!Array.isArray(value)) continue;
        persistedByLocation.set(
          `${path}|${field}`,
          new Set(value.filter((i): i is string => typeof i === 'string')),
        );
      }
    };
    if (
      persistedFlags !== undefined &&
      persistedFlags !== null &&
      typeof persistedFlags === 'object' &&
      !Array.isArray(persistedFlags)
    ) {
      const persistedRaw = persistedFlags as Record<string, unknown>;
      readPersisted(persistedRaw, '');
      for (const key of Object.keys(persistedRaw)) {
        if (isAIFeatureKey(key)) readPersisted(persistedRaw[key], key);
      }
    }
    const isInherited = (field: string, item: string) => {
      const locations = locationsByItem.get(`${field}|${item}`);
      if (!locations || locations.size === 0) return false;
      // Heredada solo si en CADA ubicación donde se declara ya estaba guardada.
      return [...locations].every((loc) =>
        persistedByLocation.get(`${loc}|${field}`)?.has(item),
      );
    };

    const collectAllowlist = (holder: Record<string, unknown>, path: string) => {
      for (const field of allowlistFields) {
        const value = holder[field];
        if (value === undefined) continue;
        const location = path ? `ai_feature_flags.${path}.${field}` : `ai_feature_flags.${field}`;
        if (
          !Array.isArray(value) ||
          value.some((item) => typeof item !== 'string' || item.length === 0)
        ) {
          throw new VendixHttpException(
            ErrorCodes.SUBSCRIPTION_VALIDATION,
            `Plan declares malformed '${location}': expected a non-empty string array`,
            { field: location },
          );
        }
        for (const item of value as string[]) {
          agentKeys.add(item);
          const mapKey = `${field}|${item}`;
          const locs = locationsByItem.get(mapKey) ?? new Set<string>();
          locs.add(path);
          locationsByItem.set(mapKey, locs);
        }
      }
    };

    collectAllowlist(raw, '');
    for (const key of Object.keys(raw)) {
      if (!isAIFeatureKey(key)) continue;
      const config = (raw as Record<string, unknown>)[key];
      if (config !== null && typeof config === 'object' && !Array.isArray(config)) {
        collectAllowlist(config as Record<string, unknown>, key);
      }
    }

    if (agentKeys.size > 0) {
      const wanted = [...agentKeys];
      // Prisma real siempre expone `ai_agents`; el fallback solo existe para
      // mocks unitarios incompletos: sin accessor no se puede probar el
      // enlace, así que todo lo declarado se trata como roto (fail-closed).
      // Los errores reales de DB no se tragan: propagan como 500.
      const agentAccessor = (
        this.prisma as unknown as {
          ai_agents?: {
            findMany: (args: unknown) => Promise<{ key: string }[]>;
          };
        }
      ).ai_agents;
      const rows = agentAccessor
        ? await agentAccessor.findMany({
            where: { key: { in: wanted } },
            select: { key: true },
          })
        : [];
      const existing = new Set(rows.map((row) => row.key));
      const allMissing = wanted.filter((key) => !existing.has(key));
      const inheritedMissing = allMissing.filter((key) =>
        isInherited('agents_allowed', key),
      );
      const missing = allMissing.filter((key) => !inheritedMissing.includes(key));
      if (inheritedMissing.length > 0) {
        this.logger.warn(
          JSON.stringify({
            event: 'PLAN_INHERITED_UNKNOWN_AI_REFS',
            plan_id: planId,
            feature: 'agents_allowed',
            unknown_agents: inheritedMissing,
          }),
        );
      }
      if (missing.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.SUBSCRIPTION_VALIDATION,
          `Plan references unknown AI agents: ${missing.join(', ')}`,
          { field: 'ai_feature_flags.agents_allowed', unknown_agents: missing },
        );
      }
    }
  }

  /** AI pool columns present in the DTO (cuotas-ia-planes); absent = untouched. */
  private aiPoolData(
    dto: Partial<CreatePlanDto>,
  ): Partial<
    Pick<
      Prisma.subscription_plansUncheckedCreateInput,
      'ai_tier' | 'ai_monthly_tokens'
    >
  > {
    return {
      ...(dto.ai_tier !== undefined && { ai_tier: dto.ai_tier }),
      ...(dto.ai_monthly_tokens !== undefined && {
        ai_monthly_tokens: dto.ai_monthly_tokens,
      }),
    };
  }

  private normalizeRedemptionCode(value: string | null | undefined) {
    if (value === undefined) return undefined;
    const code = String(value ?? '').trim();
    return code.length > 0 ? code : null;
  }

  private resolvePlanType(
    planType: string | undefined,
    isPromotional: boolean | undefined,
    fallback: string = 'base',
  ) {
    if (isPromotional === true) return 'promotional';
    const nextPlanType = planType ?? fallback;
    if (isPromotional === false && nextPlanType === 'promotional') return 'base';
    return nextPlanType;
  }

  /**
   * Derive the per-cycle code for a non-default member of a multi-cycle group.
   * The is_default pricing keeps the canonical `dto.code`; the rest get a
   * `${code}-${billing_cycle}` suffix.
   */
  private deriveCycleCode(baseCode: string, billingCycle: string) {
    return `${baseCode}-${billingCycle}`;
  }

  /**
   * Normalize `feature_matrix` for the WRITE path.
   *
   * Canonical shape is a plain ARRAY of "what the plan includes" items. The
   * instances produced by `@Type(() => PlanFeatureItemDto)` are class
   * instances, and those must never travel as-is to a Prisma Json column, so
   * every item is copied into a plain object carrying only the keys actually
   * sent. The legacy OBJECT shape is returned untouched (read compatibility
   * for rows created before the array contract). null/undefined means "no
   * items" and is persisted as `[]`.
   */
  private toPlainFeatureMatrix(value: unknown): Prisma.InputJsonValue {
    if (Array.isArray(value)) {
      return value.map((item: any) => ({
        key: item?.key,
        label: item?.label,
        enabled: item?.enabled,
        ...(item?.is_limited !== undefined && { is_limited: item.is_limited }),
        ...(item?.value !== undefined && { value: item.value }),
        ...(item?.limit != null && { limit: item.limit }),
        ...(item?.unit != null && { unit: item.unit }),
      })) as Prisma.InputJsonValue;
    }
    if (value && typeof value === 'object') {
      return value as Prisma.InputJsonValue;
    }
    return [] as Prisma.InputJsonValue;
  }

  /**
   * Build the subset of subscription_plans fields that are shared across every
   * row of a multi-cycle group. Excludes per-cycle fields (code, billing_cycle,
   * base_price, currency) and the group/identity fields handled by the caller.
   */
  private buildSharedCreateData(
    dto: CreatePlanDto,
    isPromotional: boolean,
    aiFlags: unknown,
  ) {
    const workflowLimits = parseWorkflowLimits(dto.workflow_limits);
    return {
      name: dto.name,
      description: dto.description || null,
      state: (dto.state as any) || 'draft',
      setup_fee: dto.is_free ? null : dto.setup_fee || null,
      is_free: dto.is_free ?? false,
      grace_period_soft_days: dto.grace_period_soft_days ?? 5,
      grace_period_hard_days: dto.grace_period_hard_days ?? 10,
      suspension_day: dto.suspension_day ?? 14,
      cancellation_day: dto.cancellation_day ?? 45,
      feature_matrix: this.toPlainFeatureMatrix(dto.feature_matrix) as any,
      ai_feature_flags: aiFlags as Prisma.InputJsonValue,
      // P7.1: omitted/null = platform defaults (the column stays NULL).
      ...(workflowLimits ? { workflow_limits: workflowLimits as Prisma.InputJsonValue } : {}),
      resellable: dto.resellable ?? !isPromotional,
      max_partner_margin_pct: dto.max_partner_margin_pct || null,
      is_promotional: isPromotional,
      promo_rules: (dto.promo_rules as any) || null,
      promo_priority: dto.promo_priority ?? 0,
      is_popular: dto.is_popular ?? false,
      is_ai_plan: dto.is_ai_plan ?? false,
      // QUI-680b: omitted = NULL ("not defined", never restricts the emission).
      electronic_emission_enabled: dto.electronic_emission_enabled ?? null,
      // QUI-1092: omitted = the column default (Vex on, automatic
      // accounting and automatic payment validation off). The AI workflow switch lives in `feature_matrix`.
      ...(typeof dto.vex_editor_enabled === 'boolean' && {
        vex_editor_enabled: dto.vex_editor_enabled,
      }),
      ...(typeof dto.auto_accounting_enabled === 'boolean' && {
        auto_accounting_enabled: dto.auto_accounting_enabled,
      }),
      ...(typeof dto.auto_payment_validation_enabled === 'boolean' && {
        auto_payment_validation_enabled: dto.auto_payment_validation_enabled,
      }),
      // QUI-1093: omitted = NULL (unlimited concurrent sessions).
      max_concurrent_sessions: dto.max_concurrent_sessions ?? null,
      // AI pool: omitted = column defaults (Esencial).
      ...this.aiPoolData(dto),
      sort_order: dto.sort_order ?? 0,
      parent_plan_id: dto.parent_plan_id || null,
      details_md: dto.details_md ?? null,
      // PR A planes: omitted = 0 % (exempt), no terms, not an API plan.
      tax_rate_pct: dto.tax_rate_pct ?? 0,
      ...resolveTermsCreate(dto.terms_text),
      is_api_plan: dto.is_api_plan ?? false,
    };
  }

  /**
   * T12 — AI rows and legacy JSON of a new plan. With `ai_entitlements`, a
   * row not sent takes the legacy translation of the flags sent (or the
   * catalog default) and the flags get the fields the rows own; without it,
   * the rows are the legacy translation of the flags (same rule as migration
   * 20261223100000), so every new plan starts with its 11 rows.
   */
  private buildAICreate(
    dto: CreatePlanDto,
    parsed: AIEntitlement[] | undefined,
  ): PlanAIWrite {
    const flags = withAIEngineDefaults(dto.ai_feature_flags);
    const tierVoiceCap =
      dto.is_api_plan === true ? null : defaultVoiceSecondsForTier(dto.ai_tier);
    const rawLegacy = legacyFlagsToAIEntitlements(flags);
    let voiceDefaulted = false;
    const legacy = rawLegacy.map((row) => {
      if (
        tierVoiceCap !== null &&
        row.capability_key === 'voice_readout' &&
        row.enabled &&
        row.cap_value === null
      ) {
        voiceDefaulted = true;
        return { ...row, cap_value: tierVoiceCap };
      }
      return row;
    });
    if (parsed === undefined) {
      const nextFlags =
        voiceDefaulted && tierVoiceCap !== null
          ? {
              ...flags,
              realtime_voice: {
                ...((flags['realtime_voice'] as Record<string, unknown>) ?? {}),
                enabled: true,
                monthly_voice_seconds_cap: tierVoiceCap,
              },
            }
          : flags;
      return { flags: nextFlags, rows: legacy };
    }
    const rows = completeAIEntitlements(parsed, legacy);
    return { flags: writeAIEntitlementsToLegacyFlags(flags, rows), rows };
  }

  /**
   * T12 — what an update writes to the AI rows of its group, or `null` when
   * the caller sent no AI field. `ai_entitlements` completes against the
   * plan's stored rows and rewrites the legacy fields they own (flags sent in
   * the same payload are the base). A legacy-only save (older callers) keeps
   * its JSON and rewrites only the rows of the features whose JSON changed, so
   * resending the same flags never undoes a per-agent setting the legacy JSON
   * cannot express.
   */
  private async resolveAIUpdate(
    dto: UpdatePlanDto,
    parsed: AIEntitlement[] | undefined,
    persistedFlags: unknown,
    loadStored: () => Promise<AIEntitlement[]>,
  ): Promise<PlanAIWrite | null> {
    if (parsed !== undefined) {
      const rows = completeAIEntitlements(parsed, await loadStored());
      return {
        flags: writeAIEntitlementsToLegacyFlags(
          dto.ai_feature_flags ?? persistedFlags,
          rows,
        ),
        rows,
      };
    }
    if (dto.ai_feature_flags !== undefined) {
      return {
        flags: dto.ai_feature_flags,
        ...rowsAfterLegacySave(
          await loadStored(),
          persistedFlags,
          dto.ai_feature_flags,
        ),
      };
    }
    return null;
  }

  /**
   * PR A planes (3A) — an API plan carries no AI. 400 with the AI inputs that
   * are still on, before any write. Callers pass the plan as it will be saved.
   */
  private assertApiPlanWithoutAI(isApiPlan: boolean, plan: ApiPlanAIInput) {
    if (!isApiPlan) return;
    const active = activeAIInputs(plan);
    if (active.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_VALIDATION,
        API_PLAN_AI_MESSAGE,
        { field: 'is_api_plan', active_ai_inputs: active },
      );
    }
  }

  async create(dto: CreatePlanDto) {
    this.assertApiPlanWithoutAI(dto.is_api_plan === true, dto);
    // F6 — el plan no se persiste si declara categorías, agentes o tools que
    // no existen en el catálogo vivo (400, antes de cualquier write).
    await this.assertAIFlagsLinked(dto.ai_feature_flags);
    // T12: unknown/repeated AI capabilities → 400 before any write.
    const ai = this.buildAICreate(
      dto,
      parsePlanAIEntitlements(dto.ai_entitlements),
    );
    // P7.1: WORKFLOW_LIMITS_INVALID before any write.
    parseWorkflowLimits(dto.workflow_limits);

    if (Array.isArray(dto.pricings) && dto.pricings.length > 0) {
      return this.createMultiCycle(dto, ai);
    }

    const existing = await this.prisma.subscription_plans.findUnique({
      where: { code: dto.code },
    });

    if (existing) {
      throw new VendixHttpException(ErrorCodes.SYS_CONFLICT_001);
    }

    const planType = this.resolvePlanType(dto.plan_type, dto.is_promotional);
    const isPromotional = planType === 'promotional';

    const created = await this.prisma.subscription_plans.create({
      data: {
        ...this.buildSharedCreateData(dto, isPromotional, ai.flags),
        // Nested create: the plan and its AI rows land in one statement.
        ai_entitlements: { create: ai.rows.map(aiEntitlementRowData) },
        code: dto.code,
        plan_type: planType as any,
        billing_cycle: (dto.billing_cycle as any) || 'monthly',
        base_price: dto.is_free ? 0 : dto.base_price,
        currency: dto.currency || 'COP',
        plan_group_code: dto.plan_group_code ?? dto.code,
        redemption_code: this.normalizeRedemptionCode(dto.redemption_code),
        is_default: dto.is_default ?? false,
        updated_at: new Date(),
      },
    });
    this.planSwitches?.invalidate();
    return created;
  }

  /**
   * Multi-cycle create: one subscription_plans row per pricing, all sharing the
   * same plan_group_code. Exactly one pricing must be is_default=true; that row
   * keeps the canonical `dto.code`, the rest get a `${code}-${cycle}` suffix.
   * Atomic: any code collision rolls back the whole group.
   */
  private async createMultiCycle(dto: CreatePlanDto, ai: PlanAIWrite) {
    const pricings = dto.pricings as PlanPricingDto[];

    const defaults = pricings.filter((p) => p.is_default === true);
    if (defaults.length !== 1) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_010,
        'Exactly one pricing must be marked as is_default=true',
      );
    }

    // Reject duplicate billing cycles within the same group.
    const cycles = new Set<string>();
    for (const p of pricings) {
      if (cycles.has(p.billing_cycle)) {
        throw new VendixHttpException(
          ErrorCodes.SYS_CONFLICT_001,
          `Duplicate billing_cycle '${p.billing_cycle}' in pricings`,
        );
      }
      cycles.add(p.billing_cycle);
    }

    const planType = this.resolvePlanType(dto.plan_type, dto.is_promotional);
    const isPromotional = planType === 'promotional';
    const groupCode = dto.plan_group_code ?? dto.code;
    const shared = this.buildSharedCreateData(dto, isPromotional, ai.flags);

    const group = await this.prisma.$transaction(
      async (tx) => {
        const created: any[] = [];

        for (const pricing of pricings) {
          const code = pricing.is_default
            ? dto.code
            : this.deriveCycleCode(dto.code, pricing.billing_cycle);

          const conflict = await tx.subscription_plans.findUnique({
            where: { code },
          });
          if (conflict) {
            throw new VendixHttpException(
              ErrorCodes.SYS_CONFLICT_001,
              `Plan code '${code}' already exists`,
            );
          }

          const row = await tx.subscription_plans.create({
            data: {
              ...shared,
              ai_entitlements: { create: ai.rows.map(aiEntitlementRowData) },
              code,
              plan_type: planType as any,
              billing_cycle: pricing.billing_cycle as any,
              base_price: dto.is_free ? 0 : pricing.price,
              currency: pricing.currency || dto.currency || 'COP',
              plan_group_code: groupCode,
              // redemption_code is @unique, so it can only live on one row.
              redemption_code: pricing.is_default
                ? this.normalizeRedemptionCode(dto.redemption_code)
                : null,
              // Row-level `is_default` is the GLOBAL "default plan" flag guarded
              // by the partial unique index (only one active row may be true).
              // The per-pricing `is_default` only marks the canonical CYCLE
              // (the row that keeps `dto.code`), it must NOT leak into the
              // global flag. Only the canonical row may carry the global flag,
              // and only when the form explicitly opted in via dto.is_default.
              is_default: pricing.is_default ? (dto.is_default ?? false) : false,
              updated_at: new Date(),
            },
          });
          created.push(row);
        }

        return {
          plan_group_code: groupCode,
          plans: created,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    this.planSwitches?.invalidate();
    return group;
  }

  async findAll(query: PlanQueryDto) {
    const {
      page = 1,
      limit = 10,
      search,
      plan_type,
      state,
      billing_cycle,
      sort_by = 'created_at',
      sort_order = 'desc',
    } = query;

    const where: Prisma.subscription_plansWhereInput = {};

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
      ];
    }

    if (plan_type) where.plan_type = plan_type as any;
    if (state) where.state = state as any;
    if (billing_cycle) where.billing_cycle = billing_cycle as any;

    // Multi-cycle plans are stored as one row PER billing cycle, all sharing a
    // plan_group_code (the canonical cycle keeps the base code; the rest carry
    // a `-${cycle}` suffix). The list must collapse each group to a SINGLE row
    // so plans are not shown duplicated. Cycles remain visible in findOne via
    // the pricings[] array.

    // 1. Resolve the candidate group keys from rows matching the filters. A
    // plan's group key is its plan_group_code (backfilled to its own code for
    // legacy single-cycle rows).
    const matches = await this.prisma.subscription_plans.findMany({
      where,
      select: { code: true, plan_group_code: true },
    });

    const groupKeys = Array.from(
      new Set(matches.map((m) => m.plan_group_code ?? m.code)),
    );

    if (groupKeys.length === 0) {
      return {
        data: [],
        meta: {
          total: 0,
          page: Number(page),
          limit: Number(limit),
          totalPages: 0,
        },
      };
    }

    // 2. Load every row of those groups to pick the canonical cycle row and
    // build the pricings[] summary per group.
    const groupRows = await this.prisma.subscription_plans.findMany({
      where: {
        OR: [
          { plan_group_code: { in: groupKeys } },
          { code: { in: groupKeys } },
        ],
      },
    });

    // 3. Bucket rows by group key.
    const grouped = new Map<string, typeof groupRows>();
    for (const row of groupRows) {
      const key = row.plan_group_code ?? row.code;
      const bucket = grouped.get(key);
      if (bucket) bucket.push(row);
      else grouped.set(key, [row]);
    }

    // 4. Collapse each group to its canonical cycle row + pricings[]. The
    // canonical CYCLE is the row whose code equals the group key; fallback to
    // the cheapest row. Same pricings mapping as findOne for consistency.
    const collapsed = Array.from(grouped.entries()).map(([key, rows]) => {
      const cheapest = [...rows].sort(
        (a, b) => Number(a.base_price) - Number(b.base_price),
      )[0];
      const canonical = rows.find((r) => r.code === key) ?? cheapest;

      const pricings = rows
        .filter((r) => r.state !== 'archived')
        .sort((a, b) => Number(a.base_price) - Number(b.base_price))
        .map((r) => ({
          id: r.id,
          code: r.code,
          billing_cycle: r.billing_cycle,
          price: r.base_price,
          currency: r.currency,
          is_default: r.code === key,
          state: r.state,
        }));

      return { ...canonical, plan_group_code: key, pricings };
    });

    // 5. Sort the collapsed groups by the requested column.
    const norm = (v: unknown): number | string | null => {
      if (v == null) return null;
      if (v instanceof Date) return v.getTime();
      if (typeof v === 'object' && typeof (v as any).toNumber === 'function') {
        return (v as any).toNumber();
      }
      return typeof v === 'number' ? v : String(v);
    };
    const dir = sort_order === 'asc' ? 1 : -1;
    collapsed.sort((a, b) => {
      const av = norm((a as any)[sort_by]);
      const bv = norm((b as any)[sort_by]);
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      let cmp: number;
      if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
      else cmp = String(av).localeCompare(String(bv));
      return cmp * dir;
    });

    // 6. Paginate over groups (not rows).
    const total = collapsed.length;
    const skip = (Number(page) - 1) * Number(limit);
    const data = collapsed.slice(skip, skip + Number(limit));

    return {
      data,
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        totalPages: Math.ceil(total / Number(limit)),
      },
    };
  }

  async findOne(id: number) {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id },
      include: {
        parent_plan: { select: { id: true, code: true, name: true } },
        partner_overrides: true,
        ai_entitlements: {
          select: {
            agent_key: true,
            capability_key: true,
            enabled: true,
            cap_value: true,
            on_limit: true,
          },
        },
      },
    });

    if (!plan) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    // Resolve the multi-cycle group. A null plan_group_code (legacy/backfill
    // edge) is treated as a single-row group keyed by its own code.
    const groupCode = plan.plan_group_code ?? plan.code;
    const groupRows = await this.prisma.subscription_plans.findMany({
      where: {
        plan_group_code: groupCode,
        state: { not: 'archived' },
      },
      orderBy: { base_price: 'asc' },
    });

    // Fallback when the group resolution returns nothing (e.g. group code only
    // set on this row but filtered out): expose the plan itself.
    const source = groupRows.length > 0 ? groupRows : [plan];

    const pricings = source.map((row) => ({
      id: row.id,
      code: row.code,
      billing_cycle: row.billing_cycle,
      price: row.base_price,
      currency: row.currency,
      // The canonical CYCLE is the row whose code equals the group code (it
      // keeps the base code; the others carry a `-${cycle}` suffix). This is
      // independent of the global `is_default` plan flag.
      is_default: row.code === groupCode,
      state: row.state,
    }));

    // T12: always the 11 catalog rows (numbers, never BIGINT), from the table
    // or, for a plan without rows yet, from the legacy translation.
    const ai = planAIEntitlements(plan.ai_feature_flags, plan.ai_entitlements);

    return {
      ...plan,
      plan_group_code: groupCode,
      pricings,
      ai_entitlements: ai.rows,
      ai_entitlements_source: ai.source,
    };
  }

  /**
   * Count how many store_subscriptions reference a plan row across any of the
   * plan-pointing columns. Used to decide archive-vs-delete when a billing
   * cycle is removed from a group: a referenced row is never hard-deleted.
   */
  private async countSubscriptionRefs(
    tx: Prisma.TransactionClient,
    planId: number,
  ) {
    const [subscriptions, termsAcceptances] = await Promise.all([
      tx.store_subscriptions.count({
        where: {
          OR: [
            { plan_id: planId },
            { paid_plan_id: planId },
            { pending_plan_id: planId },
            { scheduled_plan_id: planId },
            { promotional_plan_id: planId },
          ],
        },
      }),
      // Terms acceptances are an append-only audit log (FK RESTRICT): a row
      // someone accepted terms on is archived, never deleted.
      tx.subscription_terms_acceptances.count({ where: { plan_id: planId } }),
    ]);
    return subscriptions + termsAcceptances;
  }

  async update(id: number, dto: UpdatePlanDto) {
    const existing = await this.prisma.subscription_plans.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    // F6 — solo se valida lo que el caller envía: si no toca flags, las filas
    // legadas con refs viejas siguen editables en el resto de campos.
    if (dto.ai_feature_flags !== undefined) {
      await this.assertAIFlagsLinked(
        dto.ai_feature_flags,
        (existing as { ai_feature_flags?: unknown }).ai_feature_flags ?? {},
        id,
      );
    }
    // T12: unknown/repeated AI capabilities → 400 before any write.
    const parsedAI = parsePlanAIEntitlements(dto.ai_entitlements);

    // PR A planes (3A) — an API plan is saved with no AI. Checked on the plan
    // as it will be saved: the capability rows and legacy flags this save
    // writes (same projection the transaction uses), or the stored ones when
    // the save sends no AI field. Stored rows are re-read here: no other gate
    // turns a plan's AI capabilities off because it is an API plan.
    if ((dto.is_api_plan ?? existing.is_api_plan) === true) {
      let storedAI: AIEntitlement[] | undefined;
      const loadStoredAI = async () =>
        (storedAI ??= await loadPlanAIEntitlements(
          this.prisma,
          id,
          existing.ai_feature_flags,
        ));
      const aiWrite = await this.resolveAIUpdate(
        dto,
        parsedAI,
        existing.ai_feature_flags,
        loadStoredAI,
      );
      this.assertApiPlanWithoutAI(true, {
        is_ai_plan: dto.is_ai_plan ?? existing.is_ai_plan,
        ai_entitlements: aiWrite?.rows ?? (await loadStoredAI()),
        ai_feature_flags: (aiWrite?.flags ?? existing.ai_feature_flags) as Record<
          string,
          unknown
        > | null,
      });
    }

    // P7.1: `undefined` keeps the stored limits, `null` clears them.
    const workflowLimits = parseWorkflowLimits(dto.workflow_limits);
    const workflowLimitsData =
      workflowLimits === undefined
        ? undefined
        : workflowLimits === null
          ? Prisma.DbNull
          : (workflowLimits as Prisma.InputJsonValue);

    if (dto.code && dto.code !== existing.code) {
      const conflict = await this.prisma.subscription_plans.findUnique({
        where: { code: dto.code },
      });
      if (conflict) {
        throw new VendixHttpException(ErrorCodes.SYS_CONFLICT_001);
      }
    }

    const groupCode = existing.plan_group_code ?? existing.code;
    const nextIsFree = dto.is_free ?? existing.is_free;
    const nextPlanType = this.resolvePlanType(
      dto.plan_type,
      dto.is_promotional,
      existing.plan_type,
    );
    const nextIsPromotional = nextPlanType === 'promotional';
    const isLeavingPromotional =
      (existing.is_promotional || existing.plan_type === 'promotional') &&
      !nextIsPromotional;
    const redemptionCode = this.normalizeRedemptionCode(dto.redemption_code);
    const termsUpdate = resolveTermsUpdate(existing, dto.terms_text);

    // Fields shared by every row of a multi-cycle group. Excludes per-cycle
    // fields (code, billing_cycle, base_price, currency), the global is_default
    // flag, and the @unique redemption_code — those are handled per row below.
    const sharedData: Prisma.subscription_plansUpdateManyMutationInput = {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.description !== undefined && { description: dto.description }),
      plan_type: nextPlanType as any,
      ...(dto.state && { state: dto.state as any }),
      ...(nextIsFree
        ? { setup_fee: null }
        : dto.setup_fee !== undefined
          ? { setup_fee: dto.setup_fee }
          : {}),
      ...(dto.is_free !== undefined && { is_free: dto.is_free }),
      ...(dto.grace_period_soft_days !== undefined && {
        grace_period_soft_days: dto.grace_period_soft_days,
      }),
      ...(dto.grace_period_hard_days !== undefined && {
        grace_period_hard_days: dto.grace_period_hard_days,
      }),
      ...(dto.suspension_day !== undefined && {
        suspension_day: dto.suspension_day,
      }),
      ...(dto.cancellation_day !== undefined && {
        cancellation_day: dto.cancellation_day,
      }),
      ...(dto.feature_matrix !== undefined && {
        feature_matrix: this.toPlainFeatureMatrix(dto.feature_matrix) as any,
      }),
      // ai_feature_flags is added inside the transaction (T12 dual write).
      ...(workflowLimitsData !== undefined && { workflow_limits: workflowLimitsData }),
      ...(isLeavingPromotional
        ? { resellable: true }
        : dto.resellable !== undefined
          ? { resellable: dto.resellable }
          : {}),
      ...(dto.max_partner_margin_pct !== undefined && {
        max_partner_margin_pct: dto.max_partner_margin_pct,
      }),
      is_promotional: nextIsPromotional,
      ...(dto.promo_rules !== undefined && {
        promo_rules: dto.promo_rules as any,
      }),
      ...(dto.promo_priority !== undefined && {
        promo_priority: dto.promo_priority,
      }),
      ...(dto.is_popular !== undefined && { is_popular: dto.is_popular }),
      ...(dto.is_ai_plan !== undefined && { is_ai_plan: dto.is_ai_plan }),
      // QUI-680b: `undefined` keeps it; `null` clears it ("not defined").
      ...(dto.electronic_emission_enabled !== undefined && {
        electronic_emission_enabled: dto.electronic_emission_enabled,
      }),
      // QUI-1092: `undefined` keeps the stored value.
      ...(typeof dto.vex_editor_enabled === 'boolean' && {
        vex_editor_enabled: dto.vex_editor_enabled,
      }),
      ...(typeof dto.auto_accounting_enabled === 'boolean' && {
        auto_accounting_enabled: dto.auto_accounting_enabled,
      }),
      ...(typeof dto.auto_payment_validation_enabled === 'boolean' && {
        auto_payment_validation_enabled: dto.auto_payment_validation_enabled,
      }),
      // QUI-1093: `undefined` keeps it; `null` clears it (unlimited).
      ...(dto.max_concurrent_sessions !== undefined && {
        max_concurrent_sessions: dto.max_concurrent_sessions,
      }),
      // AI pool: `undefined` keeps each value.
      ...this.aiPoolData(dto),
      ...(dto.sort_order !== undefined && { sort_order: dto.sort_order }),
      ...(dto.parent_plan_id !== undefined && {
        parent_plan_id: dto.parent_plan_id,
      }),
      ...(dto.details_md !== undefined && { details_md: dto.details_md }),
      // PR A planes: `undefined` keeps the stored value; a changed terms text
      // bumps terms_version once for the whole group.
      ...(dto.tax_rate_pct !== undefined && { tax_rate_pct: dto.tax_rate_pct }),
      ...termsUpdate,
      ...(dto.is_api_plan !== undefined && { is_api_plan: dto.is_api_plan }),
      updated_at: new Date(),
    };

    const result = await this.prisma.$transaction(
      async (tx) => {
        // 0. Auto-heal a legacy row whose plan_group_code is NULL. `groupCode`
        //    already falls back to `existing.code`, but the row itself stays
        //    outside its own group, so the updateMany below — and every future
        //    edit — would silently skip it and the shared fields would be lost.
        if (!existing.plan_group_code) {
          await tx.subscription_plans.update({
            where: { id: existing.id },
            data: { plan_group_code: groupCode, updated_at: new Date() },
          });
        }

        // T12 — AI rows and legacy JSON are written together, read and
        // written inside this transaction.
        let storedAI: AIEntitlement[] | undefined;
        const loadStoredAI = async () =>
          (storedAI ??= await loadPlanAIEntitlements(
            tx,
            id,
            existing.ai_feature_flags,
          ));
        const aiWrite = await this.resolveAIUpdate(
          dto,
          parsedAI,
          existing.ai_feature_flags,
          loadStoredAI,
        );
        const createdIds = new Set<number>();

        // 1. Propagate shared fields to every non-archived row of the group.
        await tx.subscription_plans.updateMany({
          where: { plan_group_code: groupCode, state: { not: 'archived' } },
          data: {
            ...sharedData,
            ...(aiWrite && {
              ai_feature_flags: aiWrite.flags as Prisma.InputJsonValue,
            }),
          },
        });

        // 2. Per-cycle reconciliation when the caller sends a pricings array.
        if (Array.isArray(dto.pricings)) {
          const groupRows = await tx.subscription_plans.findMany({
            where: { plan_group_code: groupCode, state: { not: 'archived' } },
          });
          const wantedCycles = new Set(
            dto.pricings.map((p) => p.billing_cycle),
          );

          // 2a. Upsert each requested cycle.
          for (const pricing of dto.pricings) {
            const price = nextIsFree ? 0 : pricing.price;
            const currency = pricing.currency || existing.currency || 'COP';
            const row = groupRows.find(
              (r) => r.billing_cycle === (pricing.billing_cycle as any),
            );

            if (row) {
              await tx.subscription_plans.update({
                where: { id: row.id },
                data: { base_price: price, currency, updated_at: new Date() },
              });
            } else {
              // New cycle: always non-canonical (the canonical row keeps the
              // group code and is never recreated here).
              const code = this.deriveCycleCode(
                groupCode,
                pricing.billing_cycle,
              );
              const conflict = await tx.subscription_plans.findUnique({
                where: { code },
              });
              if (conflict) {
                throw new VendixHttpException(
                  ErrorCodes.SYS_CONFLICT_001,
                  `Plan code '${code}' already exists`,
                );
              }
              const createdRow = await tx.subscription_plans.create({
                data: {
                  // T12: the new cycle starts with the group's AI rows.
                  ai_entitlements: {
                    create: (aiWrite?.rows ?? (await loadStoredAI())).map(
                      aiEntitlementRowData,
                    ),
                  },
                  // Derived per-cycle code (e.g. `enterprise-monthly`). Required
                  // by the schema; omitting it makes Prisma reject the insert.
                  code,
                  name: dto.name ?? existing.name,
                  description:
                    dto.description !== undefined
                      ? dto.description
                      : existing.description,
                  plan_type: nextPlanType as any,
                  state: (dto.state as any) ?? existing.state,
                  billing_cycle: pricing.billing_cycle as any,
                  base_price: price,
                  currency,
                  setup_fee: nextIsFree
                    ? null
                    : (dto.setup_fee ?? existing.setup_fee),
                  is_free: nextIsFree,
                  grace_period_soft_days:
                    dto.grace_period_soft_days ??
                    existing.grace_period_soft_days,
                  grace_period_hard_days:
                    dto.grace_period_hard_days ??
                    existing.grace_period_hard_days,
                  suspension_day: dto.suspension_day ?? existing.suspension_day,
                  cancellation_day:
                    dto.cancellation_day ?? existing.cancellation_day,
                  feature_matrix: this.toPlainFeatureMatrix(
                    dto.feature_matrix ?? existing.feature_matrix,
                  ) as any,
                  ai_feature_flags: (aiWrite?.flags ??
                    existing.ai_feature_flags) as Prisma.InputJsonValue,
                  workflow_limits:
                    workflowLimitsData ??
                    (existing.workflow_limits as Prisma.InputJsonValue | null) ??
                    Prisma.DbNull,
                  resellable: dto.resellable ?? existing.resellable,
                  max_partner_margin_pct:
                    dto.max_partner_margin_pct ??
                    existing.max_partner_margin_pct,
                  is_promotional: nextIsPromotional,
                  promo_rules: (dto.promo_rules ?? existing.promo_rules) as any,
                  promo_priority: dto.promo_priority ?? existing.promo_priority,
                  is_popular: dto.is_popular ?? existing.is_popular,
                  is_ai_plan: dto.is_ai_plan ?? existing.is_ai_plan,
                  electronic_emission_enabled:
                    dto.electronic_emission_enabled !== undefined
                      ? dto.electronic_emission_enabled
                      : existing.electronic_emission_enabled,
                  vex_editor_enabled:
                    dto.vex_editor_enabled ?? existing.vex_editor_enabled,
                  auto_accounting_enabled:
                    dto.auto_accounting_enabled ??
                    existing.auto_accounting_enabled,
                  auto_payment_validation_enabled:
                    dto.auto_payment_validation_enabled ??
                    existing.auto_payment_validation_enabled,
                  max_concurrent_sessions:
                    dto.max_concurrent_sessions !== undefined
                      ? dto.max_concurrent_sessions
                      : existing.max_concurrent_sessions,
                  ai_tier: dto.ai_tier ?? existing.ai_tier,
                  ai_monthly_tokens:
                    dto.ai_monthly_tokens ?? existing.ai_monthly_tokens,
                  sort_order: dto.sort_order ?? existing.sort_order,
                  parent_plan_id: dto.parent_plan_id ?? existing.parent_plan_id,
                  details_md:
                    dto.details_md !== undefined
                      ? dto.details_md
                      : existing.details_md,
                  tax_rate_pct: dto.tax_rate_pct ?? existing.tax_rate_pct,
                  terms_text:
                    termsUpdate.terms_text !== undefined
                      ? termsUpdate.terms_text
                      : existing.terms_text,
                  terms_version:
                    termsUpdate.terms_version ?? existing.terms_version,
                  is_api_plan: dto.is_api_plan ?? existing.is_api_plan,
                  plan_group_code: groupCode,
                  is_default: false,
                  redemption_code: null,
                  updated_at: new Date(),
                },
              });
              if (createdRow?.id != null) createdIds.add(createdRow.id);
            }
          }

          // 2b. Cycles removed from the group: archive if referenced by any
          //     subscription, otherwise hard-delete. NEVER delete a referenced
          //     row (global rule 6 — no silent data loss).
          for (const row of groupRows) {
            if (wantedCycles.has(row.billing_cycle)) continue;
            const refs = await this.countSubscriptionRefs(tx, row.id);
            if (refs > 0) {
              await tx.subscription_plans.update({
                where: { id: row.id },
                data: {
                  state: 'archived',
                  archived_at: new Date(),
                  updated_at: new Date(),
                },
              });
            } else {
              // plan_module_rules.plan_id y plan_ai_entitlements.plan_id son
              // ON DELETE RESTRICT: sus filas se borran primero, en la misma
              // transacción. (QUI-1092: plan_module_rules ya no se lee; sus
              // filas son historia inerte y solo se limpian aquí.)
              await tx.plan_module_rules.deleteMany({
                where: { plan_id: row.id },
              });
              await tx.plan_ai_entitlements.deleteMany({
                where: { plan_id: row.id },
              });
              await tx.subscription_plans.delete({ where: { id: row.id } });
            }
          }

          // 2c. Persist the @unique redemption_code on exactly ONE surviving row
          //     of the group: the canonical cycle (code === groupCode), or the
          //     cheapest survivor when that row was archived/deleted above. This
          //     path never reaches the legacy single-row write below, so without
          //     this the code sent by the form was silently dropped (returned
          //     null) for any multi-cycle plan.
          if (redemptionCode !== undefined) {
            const survivors = await tx.subscription_plans.findMany({
              where: { plan_group_code: groupCode, state: { not: 'archived' } },
            });
            const canonical =
              survivors.find((r) => r.code === groupCode) ??
              [...survivors].sort(
                (a, b) => Number(a.base_price) - Number(b.base_price),
              )[0];
            if (canonical) {
              // Clear siblings first so setting the canonical row never trips the
              // @unique constraint within its own group.
              await tx.subscription_plans.updateMany({
                where: {
                  plan_group_code: groupCode,
                  id: { not: canonical.id },
                },
                data: { redemption_code: null },
              });
              await tx.subscription_plans.update({
                where: { id: canonical.id },
                data: {
                  redemption_code: redemptionCode,
                  updated_at: new Date(),
                },
              });
            }
          }
        } else {
          // Legacy single-row path: per-cycle fields apply to the target row.
          await tx.subscription_plans.update({
            where: { id },
            data: {
              ...(dto.code && { code: dto.code }),
              ...(dto.billing_cycle && {
                billing_cycle: dto.billing_cycle as any,
              }),
              ...(nextIsFree
                ? { base_price: 0 }
                : dto.base_price !== undefined
                  ? { base_price: dto.base_price }
                  : {}),
              ...(dto.currency && { currency: dto.currency }),
              ...(dto.is_default !== undefined && {
                is_default: dto.is_default,
              }),
              ...(redemptionCode !== undefined && {
                redemption_code: redemptionCode,
              }),
              updated_at: new Date(),
            },
          });
        }

        // 3. T12 — AI rows of every surviving row of the group, like the
        //    shared ai_feature_flags above (new cycles already got theirs).
        if (aiWrite) {
          const targets = await tx.subscription_plans.findMany({
            where: { plan_group_code: groupCode, state: { not: 'archived' } },
            select: { id: true },
          });
          for (const target of targets) {
            if (createdIds.has(target.id)) continue;
            await upsertPlanAIEntitlements(
              tx,
              target.id,
              aiWrite.rows,
              aiWrite.overwrite,
            );
          }
        }

        return tx.subscription_plans.findMany({
          where: { plan_group_code: groupCode },
          orderBy: { base_price: 'asc' },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    // La caché del plan (TTL 60 s) guarda reglas, datos públicos y la
    // emisión (QUI-680b): toda escritura de un plan la invalida, no solo el
    // borrado de un ciclo.
    this.planSwitches?.invalidate();
    return result;
  }

  async archive(id: number) {
    const existing = await this.prisma.subscription_plans.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    const archived = await this.prisma.subscription_plans.update({
      where: { id },
      data: {
        state: 'archived',
        archived_at: new Date(),
        updated_at: new Date(),
      },
    });
    // An archived plan is no longer offered in any paywall.
    this.planSwitches?.invalidate();
    return archived;
  }

  async remove(id: number) {
    const existing = await this.prisma.subscription_plans.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    // Terms acceptances are audit records and are never deleted: a plan
    // someone accepted terms on can only be archived.
    const termsAcceptances =
      await this.prisma.subscription_terms_acceptances.count({
        where: { plan_id: id },
      });
    if (termsAcceptances > 0) {
      throw new VendixHttpException(
        ErrorCodes.SYS_CONFLICT_001,
        'El plan tiene aceptaciones de términos registradas; archívalo en lugar de eliminarlo',
      );
    }

    // Las reglas de la matriz y los derechos de IA (FK RESTRICT) caen antes
    // que el plan, atómico.
    await this.prisma.$transaction(async (tx) => {
      await tx.plan_module_rules.deleteMany({ where: { plan_id: id } });
      await tx.plan_ai_entitlements.deleteMany({ where: { plan_id: id } });
      await tx.subscription_plans.delete({ where: { id } });
    });
    this.planSwitches?.invalidate();
  }

  /**
   * RNC-04 — Atomically set a plan as the unique default. Runs inside a
   * Serializable transaction:
   *  1. UPDATE subscription_plans SET is_default = false WHERE is_default = true
   *  2. UPDATE subscription_plans SET is_default = true WHERE id = :id
   *
   * Validations:
   *  - Plan must exist
   *  - Plan must be in `state='active'` (cannot promote draft/archived)
   *
   * The DB also enforces uniqueness through the partial unique index created
   * in migration 20260429000000 (`uniq_subscription_plans_only_one_default`),
   * so a race that sneaks past the read-then-write window will surface as a
   * unique-violation rather than corrupt data.
   */
  async setDefault(id: number) {
    const plan = await this.prisma.subscription_plans.findUnique({
      where: { id },
    });

    if (!plan) {
      throw new VendixHttpException(ErrorCodes.SYS_NOT_FOUND_001);
    }

    if (plan.state !== 'active') {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_010,
        'Only plans in state=active can be set as default',
      );
    }

    return this.prisma.$transaction(
      async (tx) => {
        // 1. Clear any existing default first to avoid violating the partial
        //    unique index (idx allows a single row with is_default=true).
        await tx.subscription_plans.updateMany({
          where: { is_default: true },
          data: { is_default: false, updated_at: new Date() },
        });

        // 2. Promote the requested plan.
        return tx.subscription_plans.update({
          where: { id },
          data: { is_default: true, updated_at: new Date() },
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}

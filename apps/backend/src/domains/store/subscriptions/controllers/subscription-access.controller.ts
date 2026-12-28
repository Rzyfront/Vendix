import { Controller, Get, Logger, Optional } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { SubscriptionResolverService } from '../services/subscription-resolver.service';
import { SubscriptionAccessService } from '../services/subscription-access.service';
import {
  AiPoolService,
  type AiPoolSource,
} from '../services/ai-pool.service';
import { AiPoolDetailService } from '../services/ai-pool-detail.service';
import { UserRole } from '../../../auth/enums/user-role.enum';
import type { AiPoolStatus } from '../types/ai-pool';
import { aiPoolRatesView } from '../types/ai-pool-rates';
import {
  AgentQuotaService,
  type AgentUsage,
} from '../services/agent-quota.service';
import {
  AccessCheckResponseDto,
  SubscriptionBannerLevel,
} from '../dto/access-check-response.dto';
import { store_subscription_state_enum } from '@prisma/client';
import { SkipSubscriptionGate } from '../decorators/skip-subscription-gate.decorator';
import {
  AI_USAGE_GROUPS,
  AiUsageGroup,
  USAGE_GROUP_QUOTA,
} from '../contracts/ai-usage-groups.contract';
import { FEATURE_QUOTA_CONFIG, AI_FEATURE_KEYS } from '../types/access.types';

/**
 * Single read-only endpoint used by the frontend to drive the subscription
 * banner, paywall dialogs, and conditional UI in STORE_ADMIN.
 *
 * Routed under /store/* which is covered by the global JwtAuthGuard in
 * app.module. The store context resolution happens via the shared
 * RequestContextService populated by the request-context interceptor.
 */
@SkipSubscriptionGate()
@Controller('store/subscriptions')
export class SubscriptionAccessController {
  private readonly logger = new Logger(SubscriptionAccessController.name);

  constructor(
    private readonly resolver: SubscriptionResolverService,
    private readonly access: SubscriptionAccessService,
    private readonly responseService: ResponseService,
    // T14 (N7) — barras de consumo por agente. Opcional y al final: sin él la
    // respuesta sale como antes, sin `agent_usage`.
    @Optional() private readonly agentQuota?: AgentQuotaService,
    // cuotas-ia-planes (S5) — the store's AI pool meter. Optional and last
    // like the one above: without it the response has no `ai_pool`.
    @Optional() private readonly aiPool?: AiPoolService,
    @Optional() private readonly aiPoolDetail?: AiPoolDetailService,
  ) {}

  @Get('current/access')
  async getCurrentAccess() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const resolved = await this.resolver.resolveSubscription(storeId);

    if (!resolved.found) {
      return this.responseService.success(
        {
          found: false,
          state: 'draft' as store_subscription_state_enum,
          planCode: '',
          features: {},
          currentPeriodEnd: null,
          overlayActive: false,
          overlayExpiresAt: null,
          bannerLevel: 'info' as SubscriptionBannerLevel,
        },
        'No subscription found',
      );
    }

    const dto: AccessCheckResponseDto = {
      found: true,
      state: resolved.state,
      planCode: resolved.planCode,
      features: resolved.features,
      currentPeriodEnd: resolved.currentPeriodEnd
        ? resolved.currentPeriodEnd.toISOString()
        : null,
      overlayActive: resolved.overlayActive,
      overlayExpiresAt: resolved.overlayExpiresAt
        ? resolved.overlayExpiresAt.toISOString()
        : null,
      bannerLevel: this.bannerLevel(resolved.state),
    };

    return this.responseService.success(dto, 'Subscription access retrieved');
  }

  @Get('usage')
  async getUsage() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const resolved = await this.resolver.resolveSubscription(storeId);

    // Inicio de mes UTC, coherente con la llave Redis YYYYMM.
    const now = new Date();
    const periodStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );
    const period_start = periodStart.toISOString();

    let consumptionByGroup: Record<
      AiUsageGroup,
      { calls: number; tokens: number }
    > | null = null;
    try {
      consumptionByGroup = await this.access.getAIConsumptionByGroup(
        storeId,
        periodStart,
        now,
      );
    } catch (err) {
      this.logger.error(
        `getAIConsumptionByGroup failed for store=${storeId}: ${(err as Error).message}`,
      );
    }

    if (!resolved.found) {
      return this.responseService.success(
        {
          features: {},
          period_start,
          consumption: consumptionByGroup
            ? AI_USAGE_GROUPS.map((group) => ({
                group,
                ...consumptionByGroup![group],
                quota: null,
              }))
            : null,
        },
        'Usage retrieved',
      );
    }

    const features: Record<
      string,
      { used: number; cap: number | null; period: string }
    > = {};

    for (const feature of AI_FEATURE_KEYS) {
      const quotaCfg = FEATURE_QUOTA_CONFIG[feature];
      const featureConfig = resolved.features[feature];

      if (!quotaCfg || !featureConfig) continue;

      const cap = featureConfig[quotaCfg.capField];
      const period = quotaCfg.period;

      const periodKey = this.getPeriodKey(period);
      const key = `ai:quota:${storeId}:${feature}:${periodKey}`;
      let used = 0;

      try {
        used = await this.access.getQuotaUsed(key);
      } catch {
        used = 0;
      }

      features[feature] = {
        used,
        cap: typeof cap === 'number' && cap > 0 ? cap : null,
        period,
      };
    }

    const consumption = consumptionByGroup
      ? AI_USAGE_GROUPS.map((group) => {
          const groupQuota = USAGE_GROUP_QUOTA[group];
          const f = groupQuota ? features[groupQuota.feature] : undefined;
          return {
            group,
            ...consumptionByGroup![group],
            quota:
              groupQuota && f
                ? {
                    feature: groupQuota.feature,
                    used: f.used,
                    cap: f.cap,
                    period: f.period,
                    unit: groupQuota.unit,
                  }
                : null,
          };
        })
      : null;

    // Lectura de solo consumo: un fallo deja la barra fuera, nunca el endpoint.
    let agent_usage: AgentUsage | null = null;
    if (this.agentQuota) {
      try {
        agent_usage = await this.agentQuota.getAgentUsage(storeId);
      } catch (err) {
        this.logger.warn(
          `agent_usage unavailable for store=${storeId}: ${(err as Error).message}`,
        );
      }
    }

    // cuotas-ia-planes (S5): 5 h, week and month of the store's AI pool,
    // with %, approximate messages, when each one renews, 80 % notice and
    // 100 % pause. Read-only; a failure leaves the meter out.
    // `source: 'topup'`: the plan is full but the paid top-up keeps the AI on
    // (review r2 P2-1), so the meter must not show the pause.
    let ai_pool:
      | (AiPoolStatus & {
          warning: string | null;
          source: AiPoolSource;
          topup_tokens: number;
        })
      | null = null;
    if (this.aiPool) {
      try {
        const decision = await this.aiPool.check(storeId);
        if (decision.status) {
          ai_pool = {
            ...decision.status,
            warning: decision.warning,
            source: decision.source ?? 'plan',
            topup_tokens:
              decision.source === 'topup' ? (decision.topupTokens ?? 0) : 0,
            ...(decision.message && { paused_message: decision.message }),
          };
        }
      } catch (err) {
        this.logger.warn(
          `ai_pool unavailable for store=${storeId}: ${(err as Error).message}`,
        );
      }
    }

    return this.responseService.success(
      {
        features,
        period_start,
        consumption,
        ...(agent_usage && { agent_usage }),
        ...(ai_pool && { ai_pool }),
      },
      'Usage retrieved',
    );
  }

  /** QUI-1477 — what an image, a minute of voice… take from the AI balance. */
  @Get('usage/ai-rates')
  async getAiRates() {
    if (!this.aiPool) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return this.responseService.success(
      aiPoolRatesView(await this.aiPool.rates()),
      'AI rates retrieved',
    );
  }

  /**
   * QUI-1477 — what the store spent its AI balance on this month. Same access
   * as `usage`; who spent it is only for the person who manages the plan.
   */
  @Get('usage/ai-detail')
  async getAiDetail() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId || !this.aiPoolDetail) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const detail = await this.aiPoolDetail.getDetail(storeId, {
      people: this.managesPlan(),
    });
    return this.responseService.success(detail, 'AI usage detail retrieved');
  }

  /** Same people who see the plan and its prices (`AiTopupController`). */
  private managesPlan(): boolean {
    const context = RequestContextService.getContext();
    const roles = context?.roles ?? [];
    if (roles.includes(UserRole.SUPER_ADMIN)) return true;
    return (
      roles.includes(UserRole.OWNER) &&
      (context?.permissions ?? []).includes('subscriptions:read')
    );
  }

  private getPeriodKey(period: 'daily' | 'monthly'): string {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    if (period === 'monthly') return `${y}${m}`;
    const d = String(now.getUTCDate()).padStart(2, '0');
    return `${y}${m}${d}`;
  }

  private bannerLevel(
    state: store_subscription_state_enum,
  ): SubscriptionBannerLevel {
    switch (state) {
      case 'active':
      case 'trial':
        return 'none';
      case 'grace_soft':
        return 'warning';
      case 'grace_hard':
      case 'suspended':
      case 'blocked':
      case 'cancelled':
      case 'expired':
        return 'danger';
      case 'draft':
      default:
        return 'info';
    }
  }
}

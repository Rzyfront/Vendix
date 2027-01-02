import { Injectable, Logger } from '@nestjs/common';
import { Prisma, subscription_plans as Plan } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { AI_TOPUP_REWARD_METHOD } from '../../../store/subscriptions/config/ai-topup.config';
import { AIEntitlementsResolverService } from '../../../store/subscriptions/services/ai-entitlements-resolver.service';
import { AiTopupOffersService } from '../../../store/subscriptions/services/ai-topup-offers.service';
import { SubscriptionResolverService } from '../../../store/subscriptions/services/subscription-resolver.service';
import {
  monthlyPlanPrice,
  OPEN_INVOICE_HELP,
  rewardPlanInForce,
} from '../../../store/subscriptions/types/reward-plan';
import { RewardNoticesService } from './reward-notices.service';
import { GrantRewardDto, RewardsQueryDto } from './rewards.dto';
import {
  REWARD_DAYS,
  RewardKind,
  RewardNoticeStatus,
  RewardView,
} from './rewards.types';

const DAY_MS = 86_400_000;
const STORES_LIMIT = 20;
/** The answer waits this long for the notices; they go on by themselves. */
const NOTICES_WAIT_MS = 5_000;
/** "29 de enero de 2027", as the store reads it. */
const longDate = new Intl.DateTimeFormat('es-CO', {
  dateStyle: 'long',
  timeZone: 'America/Bogota',
});
const addDays = (date: Date, days: number) =>
  new Date(date.getTime() + days * DAY_MS);

/** What the store pays for today, or nothing if it cannot get a reward. */
const SUBSCRIPTION_INCLUDE = {
  plan: true,
  paid_plan: true,
  reward_plan: true,
  store: { select: { is_active: true } },
} as const;

const REWARD_INCLUDE = {
  store: {
    select: { id: true, name: true, organizations: { select: { name: true } } },
  },
} as const;

type Subscription = Prisma.store_subscriptionsGetPayload<{
  include: typeof SUBSCRIPTION_INCLUDE;
}>;
type RewardRow = Prisma.store_subscription_rewardsGetPayload<{
  include: typeof REWARD_INCLUDE;
}>;

/** The transaction or the plain client. */
type PlanReader = Pick<
  Prisma.TransactionClient,
  'subscription_plans' | 'subscription_invoices'
>;

interface Granted {
  summary: string;
  days?: number;
  plan_id?: number;
  topup_id?: number;
  valid_until: Date | null;
  period_end?: Date | null;
  /** The same instant its dates count from. */
  created_at?: Date;
}

/**
 * QUI-1531 — rewards Vendix gives to stores with an active subscription: an AI
 * package, days of their plan or days of a better plan. Nothing is charged and
 * no invoice is written: `store_subscription_rewards` is the record.
 */
@Injectable()
export class RewardsService {
  private readonly logger = new Logger(RewardsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly offers: AiTopupOffersService,
    private readonly resolver: SubscriptionResolverService,
    private readonly entitlements: AIEntitlementsResolverService,
    private readonly notices: RewardNoticesService,
  ) {}

  async list(query: RewardsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const search = query.search?.trim();
    const where: Prisma.store_subscription_rewardsWhereInput = search
      ? {
          OR: [
            { store: { name: { contains: search, mode: 'insensitive' } } },
            {
              store: {
                organizations: { name: { contains: search, mode: 'insensitive' } },
              },
            },
            { reason: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      this.prisma.store_subscription_rewards.findMany({
        where,
        include: REWARD_INCLUDE,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.store_subscription_rewards.count({ where }),
    ]);
    return { data: await this.toViews(rows), total, page, limit };
  }

  /** Only stores that can get a reward today. */
  async stores(search?: string) {
    const text = search?.trim();
    const rows = await this.prisma.store_subscriptions.findMany({
      where: {
        state: 'active',
        paid_plan_id: { not: null },
        store: {
          is_active: true,
          ...(text
            ? {
                OR: [
                  { name: { contains: text, mode: 'insensitive' as const } },
                  {
                    organizations: {
                      name: { contains: text, mode: 'insensitive' as const },
                    },
                  },
                ],
              }
            : {}),
        },
      },
      select: {
        store: REWARD_INCLUDE.store,
        paid_plan: { select: { name: true } },
      },
      orderBy: { store: { name: 'asc' } },
      take: STORES_LIMIT,
    });
    return rows.map((row) => ({
      id: row.store.id,
      name: row.store.name,
      organization_name: row.store.organizations?.name ?? null,
      plan_name: row.paid_plan?.name ?? null,
    }));
  }

  /** What can be given to this store, and why something cannot. */
  async options(storeId: number) {
    const sub = await this.prisma.store_subscriptions.findUnique({
      where: { store_id: storeId },
      include: SUBSCRIPTION_INCLUDE,
    });
    const paid = this.requireActive(sub);
    const [ai_topups, plans, openInvoice] = await Promise.all([
      this.offers.listOnSale(),
      this.betterPlans(this.prisma, sub!, paid),
      this.openInvoiceReason(this.prisma, sub!),
    ]);
    const current = rewardPlanInForce(sub!);
    return {
      plan_name: paid.name,
      current_period_end: sub!.current_period_end,
      ai_topups: ai_topups.map(({ code, name, tokens, validity_days }) => ({
        code,
        name,
        tokens,
        validity_days,
      })),
      days: REWARD_DAYS,
      days_blocked_reason: this.noEndReason(sub!, paid) ?? openInvoice,
      plans_blocked_reason: openInvoice,
      plans: plans.map(({ id, name }) => ({ id, name })),
      reward_plan: current
        ? { id: current.id, name: current.name, until: sub!.reward_plan_until }
        : null,
    };
  }

  async grant(dto: GrantRewardDto, userId: number | null): Promise<RewardView> {
    const offer =
      dto.kind === 'ai_topup'
        ? (await this.offers.listOnSale()).find((o) => o.code === dto.offer_code)
        : undefined;
    if (dto.kind === 'ai_topup' && !offer) {
      throw new VendixHttpException(
        ErrorCodes.REWARD_002,
        'Ese paquete de IA ya no está disponible. Elige otro.',
      );
    }

    const { row, repeated } = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // One reward at a time per store: two clicks never add up.
        await tx.$queryRaw`SELECT id FROM store_subscriptions WHERE store_id = ${dto.store_id} FOR UPDATE`;
        const previous = await tx.store_subscription_rewards.findUnique({
          where: { idempotency_key: dto.idempotency_key },
          include: REWARD_INCLUDE,
        });
        if (previous) {
          if (previous.store_id !== dto.store_id) {
            throw new VendixHttpException(ErrorCodes.REWARD_002);
          }
          return { row: previous, repeated: true };
        }

        const sub = await tx.store_subscriptions.findUnique({
          where: { store_id: dto.store_id },
          include: SUBSCRIPTION_INCLUDE,
        });
        const paid = this.requireActive(sub);
        let granted: Granted;
        if (offer) {
          granted = await this.giveAi(tx, sub!, offer, dto, userId);
        } else if (dto.kind === 'plan_days') {
          granted = await this.giveDays(tx, sub!, paid, dto.days!);
        } else {
          granted = await this.giveBetterPlan(tx, sub!, paid, dto);
        }

        const created = await tx.store_subscription_rewards.create({
          data: {
            store_id: dto.store_id,
            store_subscription_id: sub!.id,
            kind: dto.kind,
            reason: dto.reason,
            granted_by_user_id: userId,
            idempotency_key: dto.idempotency_key,
            ...granted,
          },
          include: REWARD_INCLUDE,
        });
        return { row: created, repeated: false };
      },
    );

    if (!repeated) {
      await Promise.all([
        this.resolver.invalidate(dto.store_id),
        this.entitlements.invalidate(dto.store_id),
      ]);
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<object>((resolve) => {
        timer = setTimeout(() => resolve({}), NOTICES_WAIT_MS);
      });
      Object.assign(row, await Promise.race([this.notify(row), late]));
      clearTimeout(timer);
    }
    return (await this.toViews([row]))[0];
  }

  /** The reward is already given: a notice that fails is only written down. */
  private async notify(row: RewardRow) {
    try {
      // Days of its own plan: the date is the end of the plan, not of the gift.
      const until = row.kind === 'plan_days' ? 'tu plan ahora va hasta el' : 'hasta el';
      const result = await this.notices.send({
        id: row.id,
        store_id: row.store_id,
        store_name: row.store.name,
        summary: row.valid_until
          ? `${row.summary} (${until} ${longDate.format(row.valid_until)})`
          : row.summary,
        reason: row.reason,
      });
      await this.prisma.store_subscription_rewards.update({
        where: { id: row.id },
        data: result,
      });
      return result;
    } catch (error) {
      this.logger.error(
        `Reward ${row.id}: notices not recorded: ${(error as Error).message}`,
      );
      return {};
    }
  }

  private async giveAi(
    tx: Prisma.TransactionClient,
    sub: Subscription,
    offer: Awaited<ReturnType<AiTopupOffersService['listOnSale']>>[number],
    dto: GrantRewardDto,
    userId: number | null,
  ): Promise<Granted> {
    const now = new Date();
    const expires_at = addDays(now, offer.validity_days);
    const key = `reward_${dto.idempotency_key}`;
    const topup = await tx.store_ai_topups.create({
      data: {
        store_id: sub.store_id,
        store_subscription_id: sub.id,
        tokens_purchased: offer.tokens,
        amount: 0,
        currency: offer.currency,
        state: 'paid',
        idempotency_key: key,
        reference: key,
        offer_code: offer.code,
        validity_days: offer.validity_days,
        payment_method: AI_TOPUP_REWARD_METHOD,
        purchased_at: now,
        expires_at,
        metadata: { reward: { reason: dto.reason, granted_by_user_id: userId } },
      },
    });
    return {
      summary: `Paquete de IA ${offer.name} por ${offer.validity_days} días`,
      topup_id: topup.id,
      valid_until: expires_at,
    };
  }

  private async giveDays(
    tx: Prisma.TransactionClient,
    sub: Subscription,
    paid: Plan,
    days: number,
  ): Promise<Granted> {
    const blocked =
      this.noEndReason(sub, paid) ?? (await this.openInvoiceReason(tx, sub));
    if (blocked) throw new VendixHttpException(ErrorCodes.REWARD_002, blocked);

    const now = new Date();
    const dates = this.laterPeriod(sub, days, now)!;
    await tx.store_subscriptions.update({
      where: { id: sub.id },
      data: { ...dates, updated_at: now },
    });
    return {
      summary: `${days} días más del plan ${paid.name}`,
      days,
      plan_id: paid.id,
      valid_until: dates.current_period_end,
      created_at: now,
    };
  }

  /**
   * The dates of the store, `days` later: what is given is used first and its
   * own days wait. `null` when the period has no end.
   */
  private laterPeriod(sub: Subscription, days: number, now: Date) {
    if (!sub.current_period_end) return null;
    const end = addDays(
      new Date(Math.max(now.getTime(), sub.current_period_end.getTime())),
      days,
    );
    // As much as the end moved: more than `days` if the period was already over.
    const moved = end.getTime() - sub.current_period_end.getTime();
    const later = (date: Date | null) => (date ? new Date(date.getTime() + moved) : date);
    const billing = later(sub.next_billing_at);
    return {
      current_period_end: end,
      next_billing_at: billing && billing > end ? billing : end,
      // A change or cancellation waiting for the end of the period waits too.
      scheduled_cancel_at: later(sub.scheduled_cancel_at),
      scheduled_plan_change_at: later(sub.scheduled_plan_change_at),
    };
  }

  private async giveBetterPlan(
    tx: Prisma.TransactionClient,
    sub: Subscription,
    paid: Plan,
    dto: GrantRewardDto,
  ): Promise<Granted> {
    const plan = (await this.betterPlans(tx, sub, paid)).find(
      (p) => p.id === dto.plan_id,
    );
    if (!plan) {
      throw new VendixHttpException(
        ErrorCodes.REWARD_002,
        `Ese plan no es superior al que ya tiene la tienda (${
          rewardPlanInForce(sub)?.name ?? paid.name
        }).`,
      );
    }
    const blocked = await this.openInvoiceReason(tx, sub);
    if (blocked) throw new VendixHttpException(ErrorCodes.REWARD_002, blocked);

    const now = new Date();
    const dates = this.laterPeriod(sub, dto.days!, now);
    // The same plan again adds up; a better one starts now.
    const from =
      rewardPlanInForce(sub, now)?.id === plan.id ? sub.reward_plan_until! : now;
    const until = addDays(from, dto.days!);
    await tx.store_subscriptions.update({
      where: { id: sub.id },
      data: {
        ...dates,
        reward_plan_id: plan.id,
        reward_plan_until: until,
        updated_at: now,
      },
    });
    return {
      summary: `${dto.days} días del plan ${plan.name}`,
      days: dto.days,
      plan_id: plan.id,
      valid_until: until,
      period_end: dates?.current_period_end ?? null,
      created_at: now,
    };
  }

  private requireActive(sub: Subscription | null): Plan {
    if (sub?.state !== 'active' || !sub.paid_plan) {
      throw new VendixHttpException(ErrorCodes.REWARD_001);
    }
    if (!sub.store.is_active) {
      throw new VendixHttpException(
        ErrorCodes.REWARD_002,
        'Esta tienda está desactivada: no se le pueden dar recompensas.',
      );
    }
    return sub.paid_plan;
  }

  private noEndReason(sub: Subscription, paid: Plan): string | null {
    return paid.billing_cycle === 'lifetime' || !sub.current_period_end
      ? 'El plan de esta tienda no vence: no se le pueden sumar días.'
      : null;
  }

  /** Paying it restarts the period and the days that wait would be lost. */
  private async openInvoiceReason(
    db: PlanReader,
    sub: Subscription,
  ): Promise<string | null> {
    const open = await db.subscription_invoices.count({
      where: {
        store_subscription_id: sub.id,
        state: { in: ['issued', 'overdue'] },
      },
    });
    return open > 0
      ? `${OPEN_INVOICE_HELP} Después da los días.`
      : null;
  }

  /** Better plans on sale, one per plan: its cycles give the same features. */
  private async betterPlans(
    db: PlanReader,
    sub: Subscription,
    paid: Plan,
  ): Promise<Plan[]> {
    const group = (plan: Plan) => plan.plan_group_code ?? plan.code;
    const current = rewardPlanInForce(sub);
    const rows = await db.subscription_plans.findMany({
      where: {
        state: 'active',
        archived_at: null,
        plan_type: 'base',
        is_promotional: false,
        is_api_plan: false,
        is_free: false,
        billing_cycle: { not: 'lifetime' },
        currency: paid.currency,
      },
    });
    const preference = (plan: Plan) =>
      plan.id === current?.id
        ? 0
        : plan.billing_cycle === paid.billing_cycle
          ? 1
          : plan.billing_cycle === 'monthly'
            ? 2
            : 3;
    const chosen = new Map<string, Plan>();
    for (const plan of rows
      .filter((p) => group(p) !== group(paid))
      .filter((p) => monthlyPlanPrice(p) > monthlyPlanPrice(paid))
      .filter(
        (p) =>
          !current ||
          p.id === current.id ||
          (group(p) !== group(current) &&
            monthlyPlanPrice(p) > monthlyPlanPrice(current)),
      )
      .sort(
        (a, b) =>
          preference(a) - preference(b) ||
          monthlyPlanPrice(a) - monthlyPlanPrice(b),
      )) {
      if (!chosen.has(group(plan))) chosen.set(group(plan), plan);
    }
    return [...chosen.values()].sort(
      (a, b) => monthlyPlanPrice(a) - monthlyPlanPrice(b),
    );
  }

  private async toViews(rows: RewardRow[]): Promise<RewardView[]> {
    const ids = [
      ...new Set(rows.flatMap((row) => row.granted_by_user_id ?? [])),
    ];
    const users = ids.length
      ? await this.prisma.users.findMany({
          where: { id: { in: ids } },
          select: { id: true, first_name: true, last_name: true },
        })
      : [];
    const names = new Map(
      users.map((u) => [u.id, `${u.first_name} ${u.last_name}`.trim()]),
    );
    return rows.map((row) => ({
      id: row.id,
      store: {
        id: row.store.id,
        name: row.store.name,
        organization_name: row.store.organizations?.name ?? null,
      },
      kind: row.kind as RewardKind,
      summary: row.summary,
      reason: row.reason,
      valid_until: row.valid_until,
      granted_by:
        row.granted_by_user_id === null
          ? null
          : (names.get(row.granted_by_user_id) ?? null),
      created_at: row.created_at,
      admin_email_status: row.admin_email_status as RewardNoticeStatus,
      store_email_status: row.store_email_status as RewardNoticeStatus,
      whatsapp_status: row.whatsapp_status as RewardNoticeStatus,
      seen_at: row.seen_at,
    }));
  }
}

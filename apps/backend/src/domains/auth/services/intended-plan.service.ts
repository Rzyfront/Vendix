import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/** The plan chosen on the landing is remembered for 7 days. */
export const INTENDED_PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type IntendedPlanSource = 'pricing' | 'trial';

export interface IntendedPlanInput {
  plan: string;
  billing_cycle?: string | null;
  source?: IntendedPlanSource | null;
}

export interface PurchaseStore {
  id: number;
  name: string;
  slug: string;
  last_used: boolean;
}

export interface IntendedPlan {
  plan: string;
  billing_cycle: string | null;
  source: IntendedPlanSource;
  chosen_at: string;
  reminder_sent_at: string | null;
}

/** Builds the persisted shape (`user_settings.config.intended_plan`). */
export function buildIntendedPlan(
  input: IntendedPlanInput,
  now: Date = new Date(),
): IntendedPlan {
  return {
    plan: input.plan,
    billing_cycle: input.billing_cycle ?? null,
    source: input.source ?? 'pricing',
    chosen_at: now.toISOString(),
    reminder_sent_at: null,
  };
}

function isFresh(intent: any, now: Date): boolean {
  const chosen = intent?.chosen_at ? new Date(intent.chosen_at).getTime() : NaN;
  return (
    !!intent?.plan &&
    Number.isFinite(chosen) &&
    now.getTime() - chosen < INTENDED_PLAN_TTL_MS
  );
}

/** Remembers the plan a visitor picked before/while registering (S1/S5/S6). */
@Injectable()
export class IntendedPlanService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  async save(userId: number, input: IntendedPlanInput): Promise<IntendedPlan> {
    const row = await this.prisma.user_settings.findUnique({
      where: { user_id: userId },
    });
    const config = ((row?.config as Record<string, any>) ?? {}) as Record<
      string,
      any
    >;
    const next = buildIntendedPlan(input);
    const prev = config.intended_plan;
    if (
      prev &&
      isFresh(prev, new Date()) &&
      prev.plan === next.plan &&
      (prev.billing_cycle ?? null) === next.billing_cycle
    ) {
      next.chosen_at = prev.chosen_at;
      next.reminder_sent_at = prev.reminder_sent_at ?? null;
    }
    const merged = { ...config, intended_plan: next } as Prisma.InputJsonValue;
    if (row) {
      await this.prisma.user_settings.update({
        where: { user_id: userId },
        data: { config: merged },
      });
    } else {
      await this.prisma.user_settings.create({
        data: { user_id: userId, config: merged },
      });
    }
    return next;
  }

  async get(userId: number): Promise<IntendedPlan | null> {
    const row = await this.prisma.user_settings.findUnique({
      where: { user_id: userId },
    });
    const intent = (row?.config as any)?.intended_plan;
    return isFresh(intent, new Date()) ? (intent as IntendedPlan) : null;
  }

  async clear(userId: number): Promise<void> {
    const row = await this.prisma.user_settings.findUnique({
      where: { user_id: userId },
    });
    const config = (row?.config as Record<string, any>) ?? {};
    if (!('intended_plan' in config)) return;
    const { intended_plan: _drop, ...rest } = config;
    await this.prisma.user_settings.update({
      where: { user_id: userId },
      data: { config: rest as Prisma.InputJsonValue },
    });
  }
  /**
   * S8: stores the owner can buy a plan for, the last used one
   * (`users.main_store_id`) first. Served from `/auth` because a store-scoped
   * session cannot read `/organization/stores`. Non-owners get an empty list.
   */
  async listPurchaseStores(
    userId: number,
    roles: string[],
  ): Promise<PurchaseStore[]> {
    if (!roles.some((r) => String(r).toLowerCase() === 'owner')) return [];
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { organization_id: true, main_store_id: true },
    });
    if (!user?.organization_id) return [];
    const stores = await this.prisma.stores.findMany({
      where: { organization_id: user.organization_id, is_active: true },
      select: { id: true, name: true, slug: true },
      orderBy: { id: 'asc' },
    });
    return stores
      .map((s) => ({ ...s, last_used: s.id === user.main_store_id }))
      .sort((a, b) => Number(b.last_used) - Number(a.last_used));
  }
}

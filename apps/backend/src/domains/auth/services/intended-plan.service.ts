import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, store_subscription_state_enum } from '@prisma/client';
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

/** Looks up one plan matching `where` (a bound `subscription_plans.findFirst`). */
export type PlanLookup = (
  where: Prisma.subscription_plansWhereInput,
) => Promise<{ code: string } | null>;

/**
 * Resolves the plan the browser sent (code or numeric id) to an ACTIVE plan
 * and returns its canonical code. The frontend is never trusted: an unknown,
 * draft or archived plan resolves to null.
 */
export async function resolveIntendedPlanCode(
  findPlan: PlanLookup,
  ref: string | null | undefined,
): Promise<string | null> {
  const value = String(ref ?? '').trim();
  if (!value) return null;
  const asId = /^\d+$/.test(value) ? Number(value) : undefined;
  const plan = await findPlan({
    state: 'active',
    OR: [{ code: value }, ...(asId !== undefined ? [{ id: asId }] : [])],
  });
  return plan?.code ?? null;
}

/**
 * True when the chosen plan was already bought and can be forgotten: the
 * organization pays for that plan, or paid an invoice FOR THAT PLAN created
 * after choosing it (another device, or a payment confirmed later by webhook).
 * Invoices of other plans (another store, a renewal) never count, and the
 * invoice creation date is used because `updated_at` moves on any later write.
 * A purchase still in progress (`pending_payment`) is NOT a purchase: an
 * abandoned checkout must keep the plan (see `hasPurchaseInProgress`).
 */
export async function hasPurchasedIntendedPlan(
  db: Pick<GlobalPrismaService, 'store_subscriptions' | 'subscription_invoices'>,
  organizationId: number | null | undefined,
  planId: number | null,
  chosenAtIso: string | null | undefined,
): Promise<boolean> {
  if (!organizationId) return false;
  const sub =
    planId === null
      ? null
      : await db.store_subscriptions.findFirst({
          where: {
            store: { organization_id: organizationId },
            plan_id: planId,
            state: {
              in: [
                store_subscription_state_enum.active,
                store_subscription_state_enum.grace_soft,
                store_subscription_state_enum.grace_hard,
              ],
            },
          },
          select: { id: true },
        });
  if (sub) return true;
  if (planId === null) return false;
  const chosenAt = chosenAtIso ? new Date(chosenAtIso) : null;
  if (!chosenAt || Number.isNaN(chosenAt.getTime())) return false;
  const paid = await db.subscription_invoices.findFirst({
    where: {
      state: 'paid',
      store_subscription: { store: { organization_id: organizationId } },
      created_at: { gte: chosenAt },
      OR: [
        { to_plan_id: planId },
        // Invoices without a plan change bill the subscription's own plan.
        { to_plan_id: null, store_subscription: { plan_id: planId } },
      ],
    },
    select: { id: true },
  });
  return !!paid;
}

/** True while a store of the organization waits for a payment confirmation. */
export async function hasPurchaseInProgress(
  db: Pick<GlobalPrismaService, 'store_subscriptions'>,
  organizationId: number | null | undefined,
): Promise<boolean> {
  if (!organizationId) return false;
  const sub = await db.store_subscriptions.findFirst({
    where: {
      store: { organization_id: organizationId },
      state: store_subscription_state_enum.pending_payment,
    },
    select: { id: true },
  });
  return !!sub;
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
    const code = await resolveIntendedPlanCode(
      (where) =>
        this.prisma.subscription_plans.findFirst({
          where,
          select: { code: true },
        }),
      input.plan,
    );
    if (!code) {
      throw new BadRequestException('El plan elegido no está disponible');
    }
    input = { ...input, plan: code };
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
    const merged = {
      ...config,
      intended_plan: next,
    } as unknown as Prisma.InputJsonValue;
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

  /**
   * The remembered plan, or null when it expired or was already bought (then
   * it is also forgotten, so no device offers it again).
   */
  async get(userId: number): Promise<IntendedPlan | null> {
    const row = await this.prisma.user_settings.findUnique({
      where: { user_id: userId },
    });
    const intent = (row?.config as any)?.intended_plan;
    if (!isFresh(intent, new Date())) return null;
    const user = await this.prisma.users.findUnique({
      where: { id: userId },
      select: { organization_id: true },
    });
    const plan = await this.prisma.subscription_plans.findFirst({
      where: { code: String(intent.plan) },
      select: { id: true },
    });
    if (
      await hasPurchasedIntendedPlan(
        this.prisma,
        user?.organization_id,
        plan?.id ?? null,
        intent.chosen_at,
      )
    ) {
      await this.clear(userId);
      return null;
    }
    return intent as IntendedPlan;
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

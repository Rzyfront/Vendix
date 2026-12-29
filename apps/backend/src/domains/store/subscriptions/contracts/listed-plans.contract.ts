import { Prisma } from '@prisma/client';

/**
 * Plans a store sees in its catalog and can move to on its own: active,
 * resellable and not promotional. The store of a partner sees only the plans
 * the partner offers (`partnerPlanIds`); `null` = the store has no partner.
 * Single definition for the catalog and for the top-up plan notice (QUI-1475).
 */
export function listedPlansWhere(
  partnerPlanIds: number[] | null,
): Prisma.subscription_plansWhereInput {
  return {
    state: 'active',
    archived_at: null,
    resellable: true,
    is_promotional: false,
    ...(partnerPlanIds && { id: { in: partnerPlanIds } }),
  };
}

import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';

/**
 * Industries of the session's store, read by `JwtStrategy` in THIS request
 * (QUI-1396). Keyed by the `req.user` object, which is built again on every
 * request, so nothing survives from one request to the next. Kept outside
 * `req.user` so it can never reach a response.
 */
const industriesByUser = new WeakMap<object, { store_id: number; industries: string[] }>();

export function rememberSessionStoreIndustries(
  user: object,
  storeId: number,
  industries: string[],
): void {
  industriesByUser.set(user, { store_id: storeId, industries });
}

/**
 * Store row for the industry guards: what this request already read, or the
 * database when the user did not come from `JwtStrategy` (API key, tests).
 * `null` = the store does not exist.
 */
export async function loadStoreIndustries(
  prisma: Pick<GlobalPrismaService, 'stores'>,
  user: object,
  storeId: number,
): Promise<{ industries: string[] } | null> {
  const known = industriesByUser.get(user);
  if (known?.store_id === storeId) return { industries: known.industries };
  return prisma.stores.findUnique({
    where: { id: storeId },
    select: { industries: true },
  });
}

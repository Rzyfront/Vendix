import { DEFAULT_STORE_TIMEZONE, localDateString, resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import type { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/**
 * Planes que el importador cargó hoy, en el día de su tienda (u6-10). Ese día
 * los trabajos de separados marcan lo vencido pero no le escriben al cliente:
 * lo que ya venía de antes no es una novedad.
 */
export async function layawaysLoadedToday(
  prisma: Pick<GlobalPrismaService, 'import_run_items' | 'stores'>,
  plan_ids: readonly number[],
  now: Date,
): Promise<Set<number>> {
  if (plan_ids.length === 0) return new Set();
  const items = await prisma.import_run_items.findMany({
    where: {
      entity: 'layaway_opening',
      entity_id: { in: [...plan_ids] },
      // Ningún día local dura más.
      applied_at: { gte: new Date(now.getTime() - 25 * 60 * 60 * 1000) },
    },
    select: { entity_id: true, applied_at: true, store_id: true },
  });
  if (items.length === 0) return new Set();
  const stores = await prisma.stores.findMany({
    where: { id: { in: [...new Set(items.map((i) => i.store_id))] } },
    select: { id: true, timezone: true },
  });
  const zones = new Map(stores.map((s) => [s.id, resolveTimezoneCascade(s.timezone)]));
  return new Set(
    items.flatMap((item) => {
      const tz = zones.get(item.store_id) ?? DEFAULT_STORE_TIMEZONE;
      const same = localDateString(item.applied_at, tz) === localDateString(now, tz);
      return same && item.entity_id !== null ? [Number(item.entity_id)] : [];
    }),
  );
}

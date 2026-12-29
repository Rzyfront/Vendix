import { DEFAULT_STORE_TIMEZONE, localDateString, resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import type { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/**
 * Planes que el importador cargó hoy, en el día de su tienda (u6-10). Ese día
 * los trabajos de separados no los tocan: lo que ya venía vencido entró
 * vencido, y subir el archivo no le escribe a nadie.
 */
export async function layawaysLoadedToday(
  prisma: Pick<GlobalPrismaService, 'import_run_items' | 'stores'>,
  plans: readonly { id: number; store_id: number }[],
  now: Date,
): Promise<Set<number>> {
  if (plans.length === 0) return new Set();
  const items = await prisma.import_run_items.findMany({
    where: {
      store_id: { in: [...new Set(plans.map((p) => p.store_id))] },
      entity: 'layaway_opening',
      entity_id: { in: [...new Set(plans.map((p) => p.id))] },
      // Ningún día local dura más.
      applied_at: { gte: new Date(now.getTime() - 25 * 60 * 60 * 1000) },
    },
    select: { entity_id: true, applied_at: true, store_id: true },
  });
  if (items.length === 0) return new Set();
  const stores = await prisma.stores.findMany({
    where: { id: { in: [...new Set(items.map((i) => i.store_id))] } },
    select: { id: true, timezone: true, store_settings: { select: { settings: true } } },
  });
  const zones = new Map(
    stores.map((s) => {
      const settings = s.store_settings?.settings as { general?: { timezone?: string | null } } | null | undefined;
      return [s.id, resolveTimezoneCascade(s.timezone, settings?.general?.timezone)];
    }),
  );
  return new Set(
    items.flatMap((item) => {
      const tz = zones.get(item.store_id) ?? DEFAULT_STORE_TIMEZONE;
      const same = localDateString(item.applied_at, tz) === localDateString(now, tz);
      return same && item.entity_id !== null ? [Number(item.entity_id)] : [];
    }),
  );
}

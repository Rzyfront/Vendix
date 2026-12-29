import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { storeSources } from '../sources/notice-source.store';

/**
 * Desde cuándo la tienda recibe avisos del banco (QUI-1488): el asistente está
 * encendido y algún correo activo ya trajo un aviso auténtico. `null` = sin
 * conectar: las transferencias dicen «Sin verificar» y no hay alertas.
 */
export async function bankNoticesSince(
  prisma: Pick<StorePrismaService, 'payment_assistant_settings' | 'payment_notice_source_stores'>,
  storeId: number,
): Promise<Date | null> {
  const settings = await prisma.payment_assistant_settings.findFirst({
    where: { store_id: storeId },
    select: { enabled: true, notices_email_enabled: true },
  });
  if (!settings?.enabled || !settings.notices_email_enabled) return null;
  const confirmed = (await storeSources(prisma, storeId))
    .filter((source) => source.status === 'active' && source.confirmed_at)
    .map((source) => (source.confirmed_at as Date).getTime());
  return confirmed.length ? new Date(Math.min(...confirmed)) : null;
}

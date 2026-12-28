import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { localDateString, resolveLocalDateRange, resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { NotificationRecipientsService } from '../../notifications/notification-recipients.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { BlockedAttemptsReader } from './blocked-attempts.reader';
import { groupReceipts } from './blocked-receipts.util';

/** Evento de la consulta de pagos (QUI-1462). */
export const PAYMENT_ATTEMPT_BLOCKED_EVENT = 'payment_validation.attempt_blocked';

const DAY_MS = 86_400_000;
const BASELINE_DAYS = 7;
/** Menos de tres en un día no es una subida. */
const MIN_TODAY = 3;
const TIMES_NORMAL = 2;
const ONCE_TTL_SECONDS = 2 * 24 * 60 * 60;

/** Suben: tres o más hoy y al menos el doble de un día normal de la semana. */
export function attemptsAreRising(today: number, previousWeek: number): boolean {
  return today >= MIN_TODAY && today >= (previousWeek / BASELINE_DAYS) * TIMES_NORMAL;
}

/**
 * QUI-1463 — avisa a los administradores de la sede cuando hoy se frenan
 * bastantes más pagos de lo normal. Una vez al día por sede, sin acusar a nadie.
 */
@Injectable()
export class BlockedAttemptsNoticeListener {
  private readonly logger = new Logger(BlockedAttemptsNoticeListener.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly attempts: BlockedAttemptsReader,
    private readonly notifications: NotificationsService,
    private readonly recipients: NotificationRecipientsService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  @OnEvent(PAYMENT_ATTEMPT_BLOCKED_EVENT, { async: true })
  async onAttemptBlocked(event: { store_id: number }): Promise<void> {
    const storeId = Number(event?.store_id);
    if (!Number.isInteger(storeId) || storeId <= 0) return;
    try {
      await this.review(storeId);
    } catch (error) {
      this.logger.warn(`No se pudo revisar la subida de pagos frenados store=${storeId}: ${(error as Error)?.message}`);
    }
  }

  private async review(storeId: number): Promise<void> {
    // El evento puede llegar sin contexto de tienda: se lee con el id explícito.
    const db = this.prisma.withoutScope();
    const tz = await resolveStoreTimezone(db as unknown as StorePrismaService, storeId);
    const day = localDateString(new Date(), tz);
    const { startDate, endDate } = resolveLocalDateRange({ date_from: day, date_to: day }, tz);
    const rows = await this.attempts.list(storeId, new Date(startDate.getTime() - BASELINE_DAYS * DAY_MS), endDate);
    // Tres motivos del mismo comprobante no son tres pagos frenados.
    const today = groupReceipts(rows.filter((row) => row.occurred_at >= startDate));
    const week = groupReceipts(rows.filter((row) => row.occurred_at < startDate));
    if (!attemptsAreRising(today.length, week.length)) return;

    // Solo quien administra la sede: un cajero no ve este panel.
    const admins = await this.recipients.adminUserIds(storeId);
    if (!admins.length) return;
    const key = `payments:attempts-rising:${storeId}:${day}`;
    if ((await this.redis.set(key, '1', 'EX', ONCE_TTL_SECONDS, 'NX')) !== 'OK') return;
    try {
      const store = await db.stores.findUnique({ where: { id: storeId }, select: { name: true } });
      const amount = today.reduce((sum, row) => sum + row.amount, 0);
      await this.notifications.sendToUsers(
        storeId,
        admins,
        'payment_receipt_suspicious',
        'Hoy se frenaron más pagos de lo normal',
        `En ${store?.name ?? 'tu tienda'} se frenaron ${today.length} pagos por transferencia hoy, por $${Math.round(amount).toLocaleString('es-CO')}. Mira cuáles fueron en Plata protegida.`,
        { flow_variant: 'attempts_rising', route: '/admin/payments/protected' },
      );
    } catch (error) {
      // Sin aviso enviado, el siguiente intento frenado vuelve a probar.
      await this.redis.del(key);
      throw error;
    }
  }
}

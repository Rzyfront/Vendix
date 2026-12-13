import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { PaymentRequestReviewReminderEvent } from '../../../../ecommerce/payment-requests/interfaces/payment-request-events.interface';
import { LODGING_HOLD_PURPOSE_PREFIX, reservationIdFromLodgingPurpose } from './lodging-hold-purpose';

const DAY_MS = 24 * 60 * 60_000;

/**
 * QUI-1063c (decision 8, option A) — a web booking whose transfer receipt is
 * under review never expires, so the store is reminded 24 h after the receipt
 * arrived and every 24 h after that until it confirms or rejects it. Each
 * reminder day is sent once per receipt: the job looks for the notification
 * of that day (`review_reminder_day` + `submitted_at` in its data) before
 * emitting, so a restart or a failed send retries on the next hour without
 * duplicating. A resent receipt (new `transfer_submitted_at`) starts over.
 */
@Injectable()
export class BookingReviewReminderJob {
  private readonly logger = new Logger(BookingReviewReminderJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async run(now: Date = new Date()): Promise<number> {
    if (this.isRunning) return 0;
    this.isRunning = true;
    let sent = 0;
    try {
      const db = this.prisma.withoutScope();
      const waiting = await db.payment_requests.findMany({
        where: {
          status: 'awaiting_confirmation',
          purpose: { startsWith: LODGING_HOLD_PURPOSE_PREFIX },
          transfer_submitted_at: { lte: new Date(now.getTime() - DAY_MS) },
        },
        select: {
          id: true,
          store_id: true,
          purpose: true,
          description: true,
          amount: true,
          transfer_submitted_at: true,
        },
      });
      for (const request of waiting) {
        if (!request.transfer_submitted_at) continue;
        const submitted_at = request.transfer_submitted_at.toISOString();
        const days = Math.floor((now.getTime() - request.transfer_submitted_at.getTime()) / DAY_MS);
        try {
          const already = await db.notifications.findFirst({
            // QUI-1063c (P3-4) — type + created_at narrow the JSON lookup to
            // this receipt's reminders (index on store_id, created_at).
            where: {
              store_id: request.store_id,
              type: 'payment_received',
              created_at: { gte: request.transfer_submitted_at },
              AND: [
                { data: { path: ['payment_request_id'], equals: request.id } },
                { data: { path: ['review_reminder_day'], equals: days } },
                { data: { path: ['submitted_at'], equals: submitted_at } },
              ],
            },
            select: { id: true },
          });
          if (already) continue;
          // QUI-1063c (P3-7) — a hold the desk confirmed by hand is no longer
          // "waiting": the reminder must not say it never expires.
          const reservation_id = reservationIdFromLodgingPurpose(request.purpose);
          const reservation =
            reservation_id == null
              ? null
              : await db.lodging_reservations.findFirst({
                  where: { id: reservation_id, store_id: request.store_id },
                  select: { status: true },
                });
          const event: PaymentRequestReviewReminderEvent = {
            store_id: request.store_id,
            payment_request_id: request.id,
            purpose: request.purpose,
            description: request.description ?? null,
            amount: Number(request.amount),
            days,
            submitted_at,
            hold_open: reservation?.status === 'tentative',
          };
          // The listener answers with the bell it created: the count is of
          // bell reminders. With the flow off nothing went out; with the bell
          // off and the e-mail on, the e-mail is queued (once per receipt and
          // day, by its key) but has no row to count (QUI-1196).
          const delivered = await this.eventEmitter.emitAsync('payment_request.review_reminder', event);
          if (delivered.some(Boolean)) sent += 1;
        } catch (err: unknown) {
          this.logger.error(
            `Review reminder of payment request ${request.id} failed: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      if (sent > 0) this.logger.log(`BookingReviewReminderJob: ${sent} bell reminder(s) written`);
      return sent;
    } finally {
      this.isRunning = false;
    }
  }
}

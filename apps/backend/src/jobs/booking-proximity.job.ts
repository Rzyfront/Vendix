import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { bookingInterval } from '../common/utils/schedule-window.util';
import { dateOnlyString } from '../common/utils/store-timezone.util';
import { bookingStoreTimezone } from './booking-store-timezone.util';

/** Default proximity minutes when store_settings has no override. */
const DEFAULT_PROXIMITY_MINUTES = [30, 15, 5];

/**
 * El día de la tienda va de 12 h por detrás a 14 h por delante del día UTC; 1 h
 * más cubre los avisos de citas que empiezan pasada la medianoche.
 */
const HOUR_MS = 60 * 60 * 1000;
const DAYS_BEHIND_MS = 12 * HOUR_MS;
const DAYS_AHEAD_MS = 15 * HOUR_MS;

/**
 * "Tu cita está por comenzar" notifications.
 *
 * Runs every minute and emits `appointment_upcoming` events for bookings
 * that fall into one of the configured proximity windows
 * (T-60m, T-30m, T-15m, T-5m by default). The dedup table is
 * `proximity_notification_log` (one row per booking + proximity + channel)
 * so the same notification is never sent twice. Scope: only bookings
 * in `confirmed` or `arriving` state (cancellations and no-shows are
 * excluded).
 */
@Injectable()
export class BookingProximityJob {
  private readonly logger = new Logger(BookingProximityJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly event_emitter: EventEmitter2,
  ) {}

  // Run every minute: one indexed query for the nearby bookings of all stores.
  @Cron('* * * * *')
  async handleBookingProximity() {
    let total_sent = 0;

    try {
      const now = new Date();
      // QUI-1500: `date` is the store's calendar day, not the UTC one. This read
      // covers "today" in any timezone; the exact instant is checked per store.
      const day = (offsetMs: number) =>
        new Date(dateOnlyString(new Date(now.getTime() + offsetMs)));
      // QUI-1439: one read of the nearby bookings for every store. It used to load
      // the full settings of all stores and query each one, every minute.
      const candidates = await this.prisma.bookings.findMany({
        where: {
          store: { is_active: true },
          status: { in: ['confirmed', 'arriving'] as any },
          date: {
            gte: day(-DAYS_BEHIND_MS),
            lte: day(DAYS_AHEAD_MS),
          },
        },
        include: {
          customer: {
            select: {
              first_name: true,
              last_name: true,
              email: true,
              phone: true,
            },
          },
          product: { select: { name: true } },
        },
      });
      if (candidates.length === 0) return;

      const stores = await this.prisma.stores.findMany({
        where: {
          id: { in: [...new Set(candidates.map((b) => b.store_id))] },
        },
        select: {
          id: true,
          timezone: true,
          store_settings: { select: { settings: true } },
        },
      });

      for (const store of stores) {
        const settings = (store.store_settings?.settings as any)?.appointments;
        const customProximity: number[] = Array.isArray(
          settings?.proximity_minutes,
        )
          ? settings.proximity_minutes
          : DEFAULT_PROXIMITY_MINUTES;

        // Store timezone for converting local booking times to UTC
        const tz = bookingStoreTimezone(store);
        const bookings = candidates.filter((b) => b.store_id === store.id);

        for (const proximityMin of customProximity) {
          if (!Number.isFinite(proximityMin) || proximityMin <= 0) continue;

          // ±30s around the target minute (one half of the cron interval).
          const windowMs = 30 * 1000;
          const targetStart = new Date(
            now.getTime() + proximityMin * 60_000 - windowMs,
          );
          const targetEnd = new Date(
            now.getTime() + proximityMin * 60_000 + windowMs,
          );

          for (const booking of bookings) {
            const dateStr = dateOnlyString(booking.date);
            const bookingDatetimeUTC = bookingInterval(booking, tz).startAt;

            if (
              bookingDatetimeUTC < targetStart ||
              bookingDatetimeUTC > targetEnd
            ) {
              continue;
            }

            // Dedup by (booking_id, proximity_minutes, channel).
            const alreadySent =
              await this.prisma.proximity_notification_log.findFirst({
                where: {
                  booking_id: booking.id,
                  proximity_minutes: proximityMin,
                  channel: 'in_app',
                },
              });
            if (alreadySent) continue;

            // Persist the dedup row (only one channel for proximity today;
            // the channel field is here for future multi-channel expansion).
            await this.prisma.proximity_notification_log.create({
              data: {
                booking_id: booking.id,
                proximity_minutes: proximityMin,
                channel: 'in_app',
                sent_at: new Date(),
              },
            });

            // Emit the appointment_upcoming domain event. The
            // notifications-events.listener turns this into a row in
            // `notifications` and a broadcast over SSE + Web Push.
            this.event_emitter.emit('appointment.upcoming', {
              store_id: store.id,
              booking_id: booking.id,
              booking_number: booking.booking_number,
              proximity_minutes: proximityMin,
              customer_name:
                `${booking.customer?.first_name || ''} ${booking.customer?.last_name || ''}`.trim(),
              customer_email: booking.customer?.email,
              customer_phone: booking.customer?.phone,
              service_name: booking.product?.name || 'Servicio',
              date: dateStr,
              start_time: booking.start_time,
            });

            total_sent++;
            this.logger.log(
              `Proximity (${proximityMin}m) sent for booking ${booking.booking_number}`,
            );
          }
        }
      }

      if (total_sent > 0) {
        this.logger.log(
          `Sent ${total_sent} booking proximity notifications`,
        );
      }
    } catch (e) {
      this.logger.error(
        `BookingProximityJob failed: ${(e as Error).message}`,
      );
    }
  }
}

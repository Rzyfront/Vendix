import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { isDateOnlyBooking } from '../common/utils/service-rules.util';
import { bookingInterval } from '../common/utils/schedule-window.util';
import { dateOnlyString, localDateString } from '../common/utils/store-timezone.util';
import { bookingStoreTimezone } from './booking-store-timezone.util';

/** Rules closer than this make no sense for a booking without a time. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** Maps time_before strings to milliseconds */
const TIME_BEFORE_MS: Record<string, number> = {
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '48h': 48 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
};

/**
 * Margen al buscar qué tiendas tienen reservas: el filtro exacto va después. El
 * día de la tienda se aparta hasta 14 h del día UTC, más 1 h de holgura.
 */
const WINDOW_MARGIN_MS = 15 * 60 * 60 * 1000;

@Injectable()
export class BookingRemindersJob {
  private readonly logger = new Logger(BookingRemindersJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly event_emitter: EventEmitter2,
  ) {}

  // Run every 5 minutes to check for bookings that need reminders
  @Cron('*/5 * * * *')
  async handleBookingReminders() {
    this.logger.log('Running booking reminders...');

    try {
      // QUI-1439: solo las tiendas con reservas confirmadas dentro del alcance
      // de alguna regla. Antes se leían los ajustes completos de todas.
      const windowEdge = (ms: number) =>
        new Date(
          new Date(Date.now() + ms).toISOString().split('T')[0],
        );
      const reach = Object.values(TIME_BEFORE_MS);
      const withBookings = await this.prisma.bookings.groupBy({
        by: ['store_id'],
        where: {
          status: 'confirmed',
          date: {
            gte: windowEdge(Math.min(...reach) - WINDOW_MARGIN_MS),
            lte: windowEdge(Math.max(...reach) + WINDOW_MARGIN_MS),
          },
        },
      });
      if (withBookings.length === 0) return;

      const stores = await this.prisma.stores.findMany({
        where: {
          is_active: true,
          id: { in: withBookings.map((row) => row.store_id) },
        },
        select: {
          id: true,
          timezone: true,
          store_settings: { select: { settings: true } },
        },
      });

      let total_sent = 0;

      for (const store of stores) {
        // La cita guarda día y hora de la tienda, sin zona; el servidor corre en
        // UTC (QUI-1500).
        const tz = bookingStoreTimezone(store);
        const settings = (store.store_settings?.settings as any)?.reservations;
        const reminderRules = settings?.reminders;

        // If no custom settings, use default rules
        const rules =
          reminderRules && Array.isArray(reminderRules)
            ? reminderRules.filter((r: any) => r.enabled)
            : [
                {
                  time_before: '24h',
                  channels: ['email', 'push'],
                  enabled: true,
                },
                { time_before: '1h', channels: ['push'], enabled: true },
              ];

        for (const rule of rules) {
          const ms = TIME_BEFORE_MS[rule.time_before];
          if (!ms) {
            this.logger.warn(`Unknown time_before value: ${rule.time_before}`);
            continue;
          }

          // Calculate target window: ±2.5 minutes around the target time
          const now = new Date();
          const windowMs = 2.5 * 60 * 1000; // half of 5-minute cron interval
          const targetStart = new Date(now.getTime() + ms - windowMs);
          const targetEnd = new Date(now.getTime() + ms + windowMs);

          // Find confirmed bookings within the time window for this store
          const bookings = await this.prisma.bookings.findMany({
            where: {
              store_id: store.id,
              status: 'confirmed',
              date: {
                gte: new Date(localDateString(targetStart, tz)),
                lte: new Date(localDateString(targetEnd, tz)),
              },
            },
            include: {
              customer: {
                select: { first_name: true, last_name: true, email: true },
              },
              product: {
                select: {
                  name: true,
                  service_pricing_type: true,
                  service_duration_minutes: true,
                  service_duration_unit: true,
                  plan_duration_days: true,
                  booking_mode: true,
                  requires_station: true,
                  service_arrival_time: true,
                },
              },
            },
          });

          for (const booking of bookings) {
            // Build the full booking datetime to check if it falls in the window
            const dateStr = dateOnlyString(booking.date);
            const bookingDatetime = bookingInterval(booking, tz).startAt;

            if (bookingDatetime < targetStart || bookingDatetime > targetEnd) {
              continue;
            }

            // QUI-1090 (r2-P2-2): a booking by date without an arrival time is
            // stored at 00:00. Reminders closer than a day (1h, 2h, 30m) would
            // fire late the night before: skip them; the rest say «sin hora».
            // r3-P3-2: decided by the booking too — a date booking created with
            // an explicit hour (API/Vex) keeps its short reminders.
            const withoutTime =
              !!booking.product &&
              booking.start_time === '00:00' &&
              isDateOnlyBooking(booking.product) &&
              !booking.product.service_arrival_time;
            if (withoutTime && ms < DAY_MS) continue;

            // Check deduplication via booking_reminder_logs
            const alreadySent =
              await this.prisma.booking_reminder_logs.findFirst({
                where: {
                  booking_id: booking.id,
                  reminder_key: rule.time_before,
                },
              });

            if (alreadySent) continue;

            // Log the reminder to prevent duplicates — one log per channel
            for (const ch of rule.channels) {
              await this.prisma.booking_reminder_logs.create({
                data: {
                  booking_id: booking.id,
                  store_id: store.id,
                  reminder_key: rule.time_before,
                  channel: ch,
                  sent_at: new Date(),
                },
              });
            }

            // Emit reminder event
            this.event_emitter.emit('booking.reminder', {
              store_id: store.id,
              booking_id: booking.id,
              customer_id: booking.customer_id,
              booking_number: booking.booking_number,
              customer_name:
                `${booking.customer?.first_name || ''} ${booking.customer?.last_name || ''}`.trim(),
              customer_email: booking.customer?.email,
              service_name: booking.product?.name || 'Servicio',
              date: dateStr,
              start_time: withoutTime ? 'sin hora' : booking.start_time,
              without_time: withoutTime,
              time_before: rule.time_before,
              channels: rule.channels,
            });

            total_sent++;
            this.logger.log(
              `Reminder (${rule.time_before}) sent for booking ${booking.booking_number}`,
            );
          }
        }
      }

      if (total_sent > 0) {
        this.logger.log(`Sent ${total_sent} booking reminders`);
      }
    } catch (error) {
      this.logger.error('Error in booking reminders job', error);
    }
  }
}

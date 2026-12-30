/** How long before a booking each reminder goes out, by its key in the settings (`time_before`). */
export const BOOKING_REMINDER_TIMES_MS: Record<string, number> = {
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '2h': 2 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '48h': 48 * 60 * 60 * 1000,
  '1w': 7 * 24 * 60 * 60 * 1000,
};

/** Half a turn of the job, which runs every five minutes: a reminder is due this long before and after its time. */
export const BOOKING_REMINDER_WINDOW_MS = 2.5 * 60 * 1000;

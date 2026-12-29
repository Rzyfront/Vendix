import type { Prisma } from '@prisma/client';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Tiempo que tiene un navegador para decir que la hoja salió. */
export const DEVICE_LEASE_MS = 3 * MINUTE;
/** Una comanda más vieja no sale sola: la cocina ya la preguntó. */
export const TASK_TTL_MS = 30 * MINUTE;
/** Si el despacho sigue fallando a los 2 min, queda como falla visible. */
export const DISPATCH_GIVE_UP_MS = 2 * MINUTE;
/** Pendiente desde hace esto: el aviso de después de guardar se perdió. */
export const DISPATCH_RECHECK_MS = 10 * SECOND;
/** Cuánto se espera a que salga antes de avisar fuerte. */
export const ALERT_AFTER_MS = 45 * SECOND;
export const DEVICE_OFFLINE_AFTER_MS = 60 * SECOND;
export const DEVICE_SEEN_THROTTLE_MS = 20 * SECOND;
/** De a una: el plazo de una hoja no corre mientras se imprimen las anteriores. */
export const DEVICE_MAX_TASKS = 1;
/** Un programado se envía solo hasta que termina su franja, y como mínimo 2 h. */
const SCHEDULED_SEND_WINDOW_MS = 2 * 60 * MINUTE;
export const FINISHED_TASK_RETENTION_DAYS = 30;

/** Programados que ya empezaron y todavía se envían solos. */
export const dueSchedulesWhere = (now: Date) =>
  ({
    status: 'scheduled',
    scheduled_start: { lte: now },
    OR: [
      { scheduled_start: { gt: new Date(now.getTime() - SCHEDULED_SEND_WINDOW_MS) } },
      { scheduled_end: { gt: now } },
    ],
  }) satisfies Prisma.order_fulfillment_schedulesWhereInput;

/** La misma regla para un pedido ya leído: ¿se le pasó la hora de enviarse solo? */
export const scheduleSendExpired = (
  schedule: { scheduled_start: Date; scheduled_end: Date },
  now: Date,
): boolean =>
  schedule.scheduled_start.getTime() <= now.getTime() - SCHEDULED_SEND_WINDOW_MS &&
  schedule.scheduled_end <= now;

export const TASK_REASONS = {
  /** Se mandó a imprimir y nadie confirmó: pudo salir. No se repite sola. */
  UNCONFIRMED: 'unconfirmed',
  STALE: 'stale',
  DISPATCH: 'dispatch_error',
  BROWSER: 'browser_error',
  NOT_NEEDED: 'not_needed',
  DISCARDED: 'discarded',
} as const;

export const TASK_VIEW = {
  id: true,
  order_id: true,
  kitchen_ticket_id: true,
  kind: true,
  document_id: true,
  status: true,
  attempts: true,
  claim_id: true,
  error_code: true,
  error_message: true,
  print_job_ids: true,
  requested_by: true,
  queued_at: true,
  printed_at: true,
  created_at: true,
} as const satisfies Prisma.kitchen_print_tasksSelect;

export type KitchenPrintTask = Prisma.kitchen_print_tasksGetPayload<{ select: typeof TASK_VIEW }>;

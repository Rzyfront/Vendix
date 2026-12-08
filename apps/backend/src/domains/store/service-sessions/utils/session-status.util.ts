import { service_session_status_enum } from '@prisma/client';

/**
 * Statuses of an attention that is still being served (items, delivery, kitchen, void). Typed with the Prisma
 * enum so a value the enum does not have (e.g. `in_progress`, a booking status) fails to compile instead of
 * failing at query time: the scoped Prisma delegates are `any` and would not catch it.
 */
export const ACTIVE_SERVICE_SESSION_STATUSES: service_session_status_enum[] = ['open', 'paused'];

import { notification_type_enum } from '@prisma/client';

/**
 * QUI-658 — closed catalog of notification types that may reach the
 * super-admin platform feed (`notifications.scope = 'platform'`).
 *
 * Any emitter calling `PlatformNotificationsService.notifyPlatform` with a type
 * outside this list is rejected (logged, nothing written). Add a type here
 * when a new platform-level fact needs to reach super-admins — QUI-657 adds
 * its type to this list.
 */
export const PLATFORM_NOTIFICATION_TYPES = [
  'pqr_new',
  'pqr_update',
  // QUI-1083 — resumen diario interno de alertas fiscales (`FiscalAlertsJob`).
  'certificate_expiry_fiscal',
  'resolution_range_low_fiscal',
  'onboarding_stale_fiscal',
  // QUI-1503 — pregunta en una ruta de aprendizaje (`LearningCommunityService`).
  'learning_question_new',
] as const satisfies readonly notification_type_enum[];

export type PlatformNotificationType =
  (typeof PLATFORM_NOTIFICATION_TYPES)[number];

export function isPlatformNotificationType(
  type: unknown,
): type is PlatformNotificationType {
  return (
    typeof type === 'string' &&
    (PLATFORM_NOTIFICATION_TYPES as readonly string[]).includes(type)
  );
}

/**
 * Roles that receive platform notifications. Postgres compares `=`
 * case-sensitively and the canonical role (seed + `roles.service.ts`) is
 * lowercase `super_admin`; the uppercase literal is kept for legacy rows.
 */
export const PLATFORM_SUPER_ADMIN_ROLE_NAMES = ['super_admin', 'SUPER_ADMIN'];

import { Module } from '@nestjs/common';
import { NotificationFlowPolicyService } from './notification-flow-policy.service';

/**
 * QUI-1196 · Per-store notification flows. Kept apart from
 * `NotificationsModule` so senders outside the hub (PQR, accounting job,
 * blind-close email) can ask the gate without pulling the whole notifications
 * stack. Prisma and Redis come from their global modules.
 */
@Module({
  providers: [NotificationFlowPolicyService],
  exports: [NotificationFlowPolicyService],
})
export class NotificationFlowsModule {}

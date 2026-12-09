import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { EmailModule } from '../../../email/email.module';
import { PqrController } from './pqr.controller';
import { StorePqrController } from './store-pqr.controller';
import { AdminPqrController } from './admin-pqr.controller';
import { PqrService } from './pqr.service';
import { PqrEmailService } from './pqr-email.service';
import { PqrNotificationsListener } from './pqr-notifications.listener';
import { PlatformNotificationsModule } from '../../superadmin/platform-notifications/platform-notifications.module';
import { NotificationFlowsModule } from '../../store/notifications/flows/notification-flows.module';
import { NotificationsModule } from '../../store/notifications/notifications.module';
import { TemplateFlowsModule } from '../../store/template-flows/template-flows.module';

/**
 * PQR module. Exposes:
 * - `PqrController` mounted at `/pqr` (public POST + GET tracking).
 * - `StorePqrController` mounted at `/store/support/pqr` (store-admin CRUD).
 * - `AdminPqrController` mounted at `/admin/support/pqr` (org-admin oversight).
 * - `PqrEmailService` as an event listener (no controller) that sends the
 *   admin-vendix notification on `pqr.created` and requester notifications
 *   on `pqr.response_sent` / `pqr.status_changed`.
 * - `PqrNotificationsListener` for in-app (bell) notifications: store PQRs
 *   go to the owning store's admins; PQRs without store go to the
 *   super-admin platform feed through `PlatformNotificationsModule`
 *   (QUI-658; that module depends only on Prisma/Response, so no cycle).
 */
@Module({
  imports: [
    PrismaModule,
    EmailModule,
    PlatformNotificationsModule,
    NotificationFlowsModule,
    // Dispatcher: e-mail of the PQR flows when the store turns it on (QUI-1196).
    NotificationsModule,
    // QUI-1196: «PQR resuelta o cerrada» goes through the customer flow sender.
    TemplateFlowsModule,
  ],
  controllers: [PqrController, StorePqrController, AdminPqrController],
  providers: [PqrService, PqrEmailService, PqrNotificationsListener],
  exports: [PqrService],
})
export class PqrModule {}
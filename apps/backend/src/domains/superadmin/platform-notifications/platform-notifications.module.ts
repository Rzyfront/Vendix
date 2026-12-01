import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '../../../common/responses/response.module';
import { PlatformNotificationsController } from './platform-notifications.controller';
import { PlatformNotificationsService } from './platform-notifications.service';
import { PlatformNotificationsSseService } from './platform-notifications-sse.service';
import { PlatformNotificationsPushService } from './platform-notifications-push.service';

/**
 * QUI-658 — super-admin platform notification feed
 * (`notifications.scope = 'platform'`). Emitters import this module and call
 * `PlatformNotificationsService.notifyPlatform`; it depends only on Prisma and
 * ResponseModule, never on the store notifications module, so importing it
 * from any domain cannot create a module cycle.
 */
@Module({
  imports: [PrismaModule, ResponseModule],
  controllers: [PlatformNotificationsController],
  providers: [
    PlatformNotificationsService,
    PlatformNotificationsSseService,
    PlatformNotificationsPushService,
  ],
  exports: [PlatformNotificationsService],
})
export class PlatformNotificationsModule {}

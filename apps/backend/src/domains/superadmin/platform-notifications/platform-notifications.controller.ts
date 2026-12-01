import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  MessageEvent,
  Param,
  ParseIntPipe,
  Patch,
  Query,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { interval, map, merge, Observable } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../common/responses/response.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import {
  NotificationQueryDto,
  PushSubscriptionDto,
  PushUnsubscribeDto,
} from '../../store/notifications/dto';
import { PlatformNotificationsService } from './platform-notifications.service';
import { PlatformNotificationsSseService } from './platform-notifications-sse.service';
import { PlatformNotificationsPushService } from './platform-notifications-push.service';

/**
 * QUI-658 — super-admin bell. Same response shapes as `/store/notifications`
 * so the frontend bell consumes both feeds identically, but it reads only
 * `scope = 'platform'` rows and never depends on a store context.
 */
@Controller('superadmin/notifications')
@UseGuards(RolesGuard, PermissionsGuard)
@Roles(UserRole.SUPER_ADMIN)
export class PlatformNotificationsController {
  constructor(
    private readonly notifications_service: PlatformNotificationsService,
    private readonly sse_service: PlatformNotificationsSseService,
    private readonly push_service: PlatformNotificationsPushService,
    private readonly response_service: ResponseService,
  ) {}

  private requireUserId(): number {
    const user_id = RequestContextService.getContext()?.user_id;
    if (!user_id) throw new ForbiddenException('User context required');
    return user_id;
  }

  @Get()
  async findAll(@Query() query_dto: NotificationQueryDto) {
    const result = await this.notifications_service.findAll(
      this.requireUserId(),
      query_dto,
    );
    return this.response_service.success(
      result.data,
      'Notifications retrieved',
      { ...result.meta, unread_count: result.unread_count },
    );
  }

  @Get('unread-count')
  async unreadCount() {
    return this.response_service.success(
      await this.notifications_service.getUnreadCount(this.requireUserId()),
    );
  }

  @Patch('read-all')
  async markAllRead() {
    return this.response_service.success(
      await this.notifications_service.markAllRead(this.requireUserId()),
      'All notifications marked as read',
    );
  }

  @Patch(':id/read')
  async markRead(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(
      await this.notifications_service.markRead(id, this.requireUserId()),
      'Notification marked as read',
    );
  }

  @Get('push/vapid-key')
  async getVapidKey() {
    return this.response_service.success({
      key: this.push_service.getPublicKey(),
    });
  }

  @Patch('push/subscribe')
  async pushSubscribe(@Body() dto: PushSubscriptionDto) {
    const result = await this.push_service.saveSubscription(
      this.requireUserId(),
      dto.subscription,
      dto.user_agent,
    );
    return this.response_service.success(result, 'Push subscription saved');
  }

  @Patch('push/unsubscribe')
  async pushUnsubscribe(@Body() dto: PushUnsubscribeDto) {
    await this.push_service.removeSubscription(
      this.requireUserId(),
      dto.endpoint,
    );
    return this.response_service.success(null, 'Push subscription removed');
  }

  @Sse('stream')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const user_id = this.requireUserId();
    const subject = this.sse_service.getOrCreateForUser(user_id);

    req.once('close', () => {
      this.sse_service.unsubscribeUser(user_id);
    });

    const events$ = subject.pipe(
      map((payload) => ({ data: JSON.stringify(payload) }) as MessageEvent),
    );

    // Heartbeat every 30 s so proxies do not idle-close the stream and a
    // non-clean disconnect surfaces as `req.on('close')` (releases the Subject).
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ data: `: heartbeat ${Date.now()}` }) as MessageEvent),
    );

    return merge(events$, heartbeat$);
  }
}

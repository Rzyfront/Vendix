import {
  Controller,
  Get,
  Patch,
  Post,
  Body,
  Param,
  Query,
  Sse,
  Req,
  ForbiddenException,
  MessageEvent,
} from '@nestjs/common';
import { Request } from 'express';
import { Observable, concatMap, defer, interval, map, merge, filter } from 'rxjs';
import { NotificationsService } from './notifications.service';
import { NotificationsSseService } from './notifications-sse.service';
import { NotificationsPushService } from './notifications-push.service';
import { MyNotificationsService } from './my-notifications.service';
import { ResponseService } from '../../../common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  NotificationQueryDto,
  UpdateSubscriptionDto,
  PushSubscriptionDto,
  PushUnsubscribeDto,
} from './dto';
import { SkipSubscriptionGate } from '../subscriptions/decorators/skip-subscription-gate.decorator';
import { gateLiveBellEvent, isStaffBellEvent, memoizeLiveFlows } from './notification-bell-stream.filter';
import { NoticeSilenceService } from './silence/notice-silence.service';
import { NotificationFlowPolicyService } from './flows/notification-flow-policy.service';

@Controller('store/notifications')
export class NotificationsController {
  constructor(
    private readonly notifications_service: NotificationsService,
    private readonly sse_service: NotificationsSseService,
    private readonly push_service: NotificationsPushService,
    private readonly my_notifications: MyNotificationsService,
    private readonly response_service: ResponseService,
    private readonly flow_policy: NotificationFlowPolicyService,
    private readonly silence: NoticeSilenceService,
  ) {}

  /** One flow read per live signal and store, shared by every open staff panel. */
  private readonly liveFlows = memoizeLiveFlows((store_id, flow_key) =>
    this.flow_policy.resolveFlow(store_id, flow_key),
  );

  @Get()
  async findAll(@Query() query_dto: NotificationQueryDto) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    if (!user_id) throw new ForbiddenException('User context required');

    const result = await this.notifications_service.findAll(
      user_id,
      query_dto,
    );
    return this.response_service.success(
      result.data,
      'Notifications retrieved',
      {
        ...result.meta,
        unread_count: result.unread_count,
      },
    );
  }

  @Get('unread-count')
  async unreadCount() {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    if (!user_id) throw new ForbiddenException('User context required');

    const result = await this.notifications_service.getUnreadCount(user_id);
    return this.response_service.success(result);
  }

  @Get('subscriptions')
  async getSubscriptions() {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    if (!user_id) throw new ForbiddenException('User context required');

    const result =
      await this.notifications_service.initDefaultSubscriptions(user_id);
    return this.response_service.success(result);
  }

  /**
   * "Mis notificaciones": el catálogo de tipos agrupado por módulo con el
   * valor efectivo por canal (Dispositivo / Correo) del usuario actual en la
   * tienda actual — su fila guardada o el default del tipo —, más el maestro
   * de correo de la tienda y su correo enmascarado. Solo lectura: no crea
   * filas (a diferencia de `GET subscriptions`, que se mantiene igual). Sin
   * permisos de configuración: cualquier persona del panel ve las suyas.
   */
  @Get('preferences')
  async getPreferences() {
    const { user_id, store_id } = this.requireUserAndStore();
    return this.response_service.success(
      await this.my_notifications.getView(store_id, user_id),
    );
  }

  /**
   * "Enviarme una prueba": aviso al propio usuario por los canales que tenga
   * encendidos. Una prueba cada 30 s por usuario y tienda (429).
   */
  @Post('preferences/test')
  async sendTest() {
    const { user_id, store_id } = this.requireUserAndStore();
    return this.response_service.success(
      await this.my_notifications.sendTest(store_id, user_id),
      'Prueba enviada',
    );
  }

  private requireUserAndStore(): { user_id: number; store_id: number } {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    const store_id = context?.store_id;
    if (!user_id || !store_id)
      throw new ForbiddenException('User and store context required');
    return { user_id, store_id };
  }

  @Patch('subscriptions')
  async updateSubscription(@Body() dto: UpdateSubscriptionDto) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    if (!user_id) throw new ForbiddenException('User context required');

    const result = await this.notifications_service.updateSubscription(
      user_id,
      dto,
    );
    return this.response_service.success(
      result,
      'Subscription updated successfully',
    );
  }

  @Patch(':id/read')
  @SkipSubscriptionGate()
  async markRead(@Param('id') id: string) {
    const result = await this.notifications_service.markRead(+id);
    return this.response_service.success(result, 'Notification marked as read');
  }

  @Patch('read-all')
  @SkipSubscriptionGate()
  async markAllRead() {
    const result = await this.notifications_service.markAllRead();
    return this.response_service.success(
      result,
      'All notifications marked as read',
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
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    const store_id = context?.store_id;
    if (!user_id || !store_id)
      throw new ForbiddenException('User and store context required');

    const result = await this.push_service.saveSubscription(
      store_id,
      user_id,
      dto.subscription,
      dto.user_agent,
    );
    return this.response_service.success(result, 'Push subscription saved');
  }

  @Patch('push/unsubscribe')
  async pushUnsubscribe(@Body() dto: PushUnsubscribeDto) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    const store_id = context?.store_id;
    if (!user_id || !store_id)
      throw new ForbiddenException('User and store context required');

    await this.push_service.removeSubscription(store_id, user_id, dto.endpoint);
    return this.response_service.success(null, 'Push subscription removed');
  }

  @Sse('stream')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const user_id = context?.user_id;
    if (!store_id) throw new ForbiddenException('Store context required');

    const isStaff =
      context?.app_type === 'STORE_ADMIN' ||
      context?.app_type === 'ORG_ADMIN' ||
      context?.app_type === 'VENDIX_ADMIN';

    // QUI-854 — el subject por tienda es compartido (broadcasts). Un cliente
    // (STORE_ECOMMERCE/CUSTOMER) NO debe suscribirse a broadcasts de la tienda:
    // solo recibe sus propias notificaciones dirigidas vía subject por usuario.
    // El subject por usuario se preserva para flujos legítimos del comensal
    // (booking reschedule, avisos de reserva), nunca broadcasts operativos.
    const storeSubject = isStaff
      ? this.sse_service.getOrCreate(store_id)
      : null;
    // Per-user subject (targeted) — feeds `booking_check_in` notifications
    // like "your turn now" that should ONLY reach the assigned provider.
    const userSubject =
      user_id != null
        ? this.sse_service.getOrCreateForUser(store_id, user_id)
        : null;

    if (isStaff && user_id == null) {
      throw new ForbiddenException('Staff context required for store stream');
    }
    if (!isStaff && !userSubject) {
      throw new ForbiddenException('User context required');
    }

    req.on('close', () => {
      if (isStaff) {
        this.sse_service.unsubscribe(store_id);
      }
      if (user_id != null) {
        this.sse_service.unsubscribeUser(store_id, user_id);
      }
    });

    // Merge both streams so a single EventSource delivers both store-wide and
    // user-targeted events to the same staff client. Los clients solo reciben
    // su subject dirigido.
    const merged = !isStaff
      ? userSubject!
      : userSubject
        ? merge(storeSubject!, userSubject)
        : storeSubject!;

    // El subject por tienda es compartido: otros dominios (p.ej. el acceso
    // ambiental de gym) multiplexan sus eventos en él. El bell solo debe
    // emitir notificaciones reales — se excluyen los eventos foráneos para no
    // inflar el badge ni disparar sonido. El stream dedicado
    // /store/memberships/access/stream sí filtra su propio 'membership-access'.
    // CP-853-fix (paso 3): los eventos `order.*` son telemetría para el
    // stream de órdenes y los guests, no notificaciones de persona.
    // QUI-1196: los ecos de mesa para el comensal tampoco entran a la campana.
    // Las señales en vivo (ítems y comensales de una mesa, avance de una
    // sesión de servicio) pasan por su flujo: apagado, no entran a la campana
    // y siguen llegando al plano de mesas; encendido, suenan con su sonido
    //. `concatMap` conserva el orden de los eventos.
    const events$ = merged.pipe(
      filter((payload) => isStaffBellEvent(payload)),
      concatMap((payload) =>
        gateLiveBellEvent(payload, (flow_key) => this.liveFlows(store_id, flow_key)),
      ),
      filter((payload) => payload !== null),
      // QUI-1395: en su horario sin molestar o en pausa, el aviso entra a la
      // campana sin sonar.
      concatMap(async (payload) =>
        isStaff && user_id != null ? this.silence.hush(store_id, user_id, payload) : payload,
      ),
      map(
        (payload) =>
          ({
            data: JSON.stringify(payload),
          }) as MessageEvent,
      ),
    );

    // Heartbeat every 30s — a periodic keep-alive write so proxies/CDNs don't
    // idle-close the stream. Forcing socket I/O also makes a non-clean
    // disconnect surface as `req.on('close')`, releasing the shared Subject
    // (fixes the SSE heap leak).
    const heartbeat$ = interval(30_000).pipe(
      map(() => ({ data: `: heartbeat ${Date.now()}` }) as MessageEvent),
    );

    if (context?.app_type !== 'STORE_ADMIN') return merge(events$, heartbeat$);

    // QUI-1484: el panel guarda una copia de los ajustes al iniciar sesión. Al
    // conectar (entrar, recargar o volver la red) recibe los de cocina al día.
    const kitchen$ = defer(() => this.notifications_service.kitchenSettings(store_id)).pipe(
      filter((kitchen) => kitchen !== null),
      map(
        (kitchen) =>
          ({ data: JSON.stringify({ type: 'settings.updated', kitchen }) }) as MessageEvent,
      ),
    );
    return merge(events$, heartbeat$, kitchen$);
  }
}

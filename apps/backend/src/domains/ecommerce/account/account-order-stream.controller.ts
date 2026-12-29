import {
  Controller,
  ForbiddenException,
  MessageEvent,
  Param,
  ParseIntPipe,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { EMPTY, Observable, Subject, defer, from, interval, merge, of } from 'rxjs';
import { catchError, map, switchMap } from 'rxjs/operators';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { NotificationsSseService } from '../../store/notifications/notifications-sse.service';
import {
  loadOrderProgress,
  orderProgressEvents,
} from '../shared/order-progress-stream.util';

/**
 * QUI-1486 — avance en vivo del pedido para el cliente con cuenta.
 *
 * La sesión viaja en el encabezado `Authorization` (el cliente lee el stream
 * con una consulta normal, no con `EventSource`): nunca en la dirección. En
 * cada conexión se comprueba que la orden sea de esa persona y de esa tienda;
 * si no lo es, la conexión se cierra sin decir nada.
 */
@Controller('ecommerce/account/orders')
@UseGuards(JwtAuthGuard)
export class AccountOrderStreamController {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly sseService: NotificationsSseService,
  ) {}

  @Sse(':id/stream')
  stream(
    @Param('id', ParseIntPipe) orderId: number,
    @Req() req: Request,
  ): Observable<MessageEvent> {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    const customerId = context?.user_id;
    if (!context || !storeId || !customerId) {
      throw new ForbiddenException('Customer context required');
    }
    const load = () =>
      loadOrderProgress(this.prisma, { orderId, storeId, customerId });

    return defer(() => from(RequestContextService.runIsolated(context, load))).pipe(
      catchError(() => of(null)),
      switchMap((owned) => {
        if (!owned || req.destroyed) return EMPTY;
        const subject = this.sseService.getOrCreate(storeId);
        req.on('close', () => this.sseService.unsubscribe(storeId));

        // Se relee al suscribirse: nada se pierde entre la comprobación y aquí.
        const snapshot$ = defer(() =>
          from(RequestContextService.runIsolated(context, load)),
        ).pipe(
          catchError(() => of(null)),
          switchMap((payload) =>
            payload
              ? of({
                  data: JSON.stringify({
                    type: 'snapshot',
                    order: payload,
                    ts: Date.now(),
                  }),
                } as MessageEvent)
              : EMPTY,
          ),
        );
        const live$ = orderProgressEvents(
          subject as unknown as Subject<Record<string, unknown>>,
          orderId,
          context,
          load,
        );
        const heartbeat$ = interval(30_000).pipe(
          map(() => ({ data: ': heartbeat' }) as MessageEvent),
        );
        return merge(live$, snapshot$, heartbeat$);
      }),
    );
  }
}

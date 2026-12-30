import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  MessageEvent,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { Observable, defer, from, interval, merge } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { RequestContextService } from '@common/context/request-context.service';
import { KitchenFireService } from './kitchen-fire.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import {
  FireOrderItemsDto,
  ResendOrderItemsDto,
  KitchenTicketQueryDto,
  KdsSnapshotQueryDto,
  KitchenTicketLookupQueryDto,
  CancelKitchenTicketDto,
  ClaimKitchenTicketPrintDto,
} from './dto';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';

/**
 * KitchenFireController (Restaurant Suite — Fase D + F)
 *
 * REST + SSE seam for fire-to-kitchen and the KDS board.
 *
 *   POST /api/store/kitchen-fire                  fire a list of order_items
 *   GET  /api/store/kitchen-fire/tickets          KDS list (paginated)
 *   GET  /api/store/kitchen-fire/snapshot         active tickets snapshot
 *   GET  /api/store/kitchen-fire/stream           SSE: kitchen:{store_id}
 *   POST /api/store/kitchen-fire/tickets/print-claim  (QUI-1301, cocina híbrida)
 *   POST /api/store/kitchen-fire/tickets/:id/start
 *   POST /api/store/kitchen-fire/tickets/:id/ready
 *   POST /api/store/kitchen-fire/tickets/:id/delivered
 *   POST /api/store/kitchen-fire/tickets/:id/cancel
 *   POST /api/store/kitchen-fire/ticket-items/:id/ready
 *   POST /api/store/kitchen-fire/ticket-items/:id/undo-ready
 *
 * Permission policy:
 *   - POST /           → store:kitchen_fire:create
 *   - POST /resend      → store:kitchen_fire:resend
 *   - POST /tickets/…  → store:kitchen_fire:update
 *   - POST /tickets/print-mark → también store:pos:access (QUI-1358)
 *   - POST /tickets/:id/cancel → store:kitchen_fire:cancel
 *   - GET  /tickets    → store:kitchen_fire:read
 *   - GET  /snapshot   → store:kitchen_fire:read
 *   - GET  /stream     → store:kitchen_fire:read
 */
@Controller('store/kitchen-fire')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('restaurant_ops_kds')
export class KitchenFireController {
  constructor(
    private readonly kitchenFireService: KitchenFireService,
    private readonly sseService: NotificationsSseService,
    private readonly responseService: ResponseService,
  ) {}

  /**
   * Previsualización del envío — QUI-655. Alimenta el modal de confirmación con el
   * árbol de receta de cada item para que el cocinero desmarque lo que no se usa.
   *
   * NO consume inventario ni crea tickets: es una lectura. Va con permiso de
   * LECTURA de cocina, no de `create`, precisamente porque no escribe nada.
   *
   * Comparte `prepareFireContext` con el envío real, así que la previsualización y
   * lo que efectivamente se consume nunca pueden discrepar.
   */
  /**
   * Verificacion del ticket antes de cocinar. Lectura: no consume ni muta nada.
   * Alimenta el modal OBLIGATORIO para pasar de pendiente a en preparacion.
   */
  @Get('tickets/:id/verification')
  @Permissions('store:kitchen_fire:read')
  async verification(@Param('id', ParseIntPipe) id: number) {
    const result = await this.kitchenFireService.getTicketVerification(id);
    return this.responseService.success(result);
  }

  @Post('preview')
  @Permissions('store:kitchen_fire:read')
  async preview(@Body() dto: FireOrderItemsDto) {
    const result = await this.kitchenFireService.previewFire(
      dto.order_id,
      dto.order_item_ids,
    );
    return this.responseService.success(result);
  }

  @Post()
  @Permissions('store:kitchen_fire:create')
  async fire(@Body() dto: FireOrderItemsDto) {
    try {
      const result = await this.kitchenFireService.fireOrderItems(dto);
      return this.responseService.created(
        result,
        `Fire-to-kitchen ejecutado: ticket #${result.kitchen_ticket_id}, COGS=${result.cogs_total}`,
      );
    } catch (error) {
      // CP-POLLO-ARABE-727 A.6 — nunca `return responseService.error(...)` en un
      // `catch` (ver skill vendix-error-handling). `@Post()` sin `@HttpCode`
      // responde 201 por defecto y `responseService.error` solo mete el status en
      // el body, así que el frontend recibe un 2xx con `success:false` y su
      // `catchError` nunca dispara (res.data === undefined). Rethrowing deja que
      // `AllExceptionsFilter` emita el status HTTP real (422/404/…) + error_code.
      throw error;
    }
  }

  // ------------------------------------------------------------ QUI-762 resend
  /**
   * Reenviar un plato a cocina creando un ticket NUEVO. Caso de uso: un ticket
   * anterior caducó o se perdió y la orden sigue vigente, o remake
   * post-cancelación con decisión reuse/waste. Mismo body que `fire`
   * (`FireOrderItemsDto` + `reason`) para no inventar un DTO paralelo.
   * Permiso fino propio (`store:kitchen_fire:resend`), no el `create` del
   * fire: reenviar es una operación distinta (solo owner/admin).
   *
   * Decisión reuse/waste (la particiona el servicio por
   * `order_items.cancellation_type`): `after_fire_reused` y el resto NO tocan
   * stock ni emiten `kitchen.fired`; `after_fire_waste` re-consume insumos
   * (nuevo BOM + `kitchen.fired` con su COGS). Siempre emite `ticket.created`
   * en el SSE para que el KDS reciba el ticket nuevo.
   *
   * Validaciones devuelven 422 con `KITCHEN_FIRE_NOT_RESENDABLE` si:
   *  - la orden está devuelta, o cancelada sin ser remake con decisión
   *    (`reason='remake_dish'` + decisión en TODOS los items),
   *  - algún item no tiene `inventory_consumed_at_fire=true` (en ese caso
   *    el cliente debe disparar un fire normal),
   *  - algún item ya tiene un `kitchen_ticket_item` con `status='delivered'`
   *    (salvo en el remake post-cancelación).
   */
  @Post('resend')
  @Permissions('store:kitchen_fire:resend')
  async resend(@Body() dto: ResendOrderItemsDto) {
    try {
      const result = await this.kitchenFireService.resendOrderItems(dto);
      const cancelledSuffix =
        result.cancelledTicketIds.length > 0
          ? `, cancelados #${result.cancelledTicketIds.join(',#')}`
          : '';
      const wasteSuffix =
        result.wasteRefiredItemIds.length > 0
          ? `, con nuevo consumo en #${result.wasteRefiredItemIds.join(',#')}`
          : ' (sin consumo nuevo)';
      return this.responseService.created(
        result,
        `Reenvio ejecutado: ticket #${result.ticketId}${wasteSuffix}${cancelledSuffix}.`,
      );
    } catch (error) {
      // Mismo comentario que en `fire` arriba: rethrow para que el
      // `AllExceptionsFilter` emita el status HTTP real + error_code.
      throw error;
    }
  }

  @Get('tickets')
  @Permissions('store:kitchen_fire:read')
  async listTickets(@Query() query: KitchenTicketQueryDto) {
    try {
      const { data, total } =
        await this.kitchenFireService.findTickets(query);
      const limit = query.limit ?? 50;
      return this.responseService.paginated(
        data,
        total,
        1,
        limit,
        'Tickets de cocina obtenidos',
      );
    } catch (error) {
      throw error;
    }
  }

  /**
   * QUI-1329 — tickets completos por id. El tablero solo guarda los entregados
   * y cancelados recientes; con «Ver más» (o un enlace directo) pide los demás.
   */
  @Get('tickets/lookup')
  @Permissions('store:kitchen_fire:read')
  async lookupTickets(@Query() query: KitchenTicketLookupQueryDto) {
    const tickets = await this.kitchenFireService.findTicketsByIds(query.ids);
    return this.responseService.success(tickets, 'Tickets de cocina obtenidos');
  }

  // ------------------------------------------------------------ snapshot REST
  /**
   * Explicit REST snapshot of active tickets. Used by the KDS page on
   * initial load AND as the warm-up payload of the SSE stream. The
   * default window is 120min (covers a typical service); callers can
   * tune via `?windowMinutes=`.
   */
  @Get('snapshot')
  @Permissions('store:kitchen_fire:read')
  async snapshot(@Query() query: KdsSnapshotQueryDto) {
    try {
      const snap = await this.kitchenFireService.getActiveTicketsSnapshot(
        query.windowMinutes,
        query.closedLimit,
      );
      return this.responseService.success(
        {
          tickets: snap.data,
          total: snap.total,
          server_ts: snap.server_ts,
          confirm_status_change: snap.confirm_status_change,
          deliverable_types: snap.deliverable_types,
          ...(snap.closed && { closed: snap.closed }),
          window_minutes: query.windowMinutes ?? 120,
        },
        'Snapshot de tickets activos',
      );
    } catch (error) {
      throw error;
    }
  }

  // ------------------------------------------------------------ SSE stream
  /**
   * Real-time KDS stream. Emits:
   *   1) An initial `{ type: 'snapshot', tickets: [...] }` event so a
   *      freshly connected client doesn't have to render blank columns.
   *   2) Live events from the per-store subject:
   *        ticket.created | ticket.started | ticket.ready |
   *        ticket.delivered | ticket.cancelled
   *   3) A 30s heartbeat keep-alive write to keep proxies alive.
   *
   * Frontend reconciles via ticket id (snapshot = full replace, live
   * events = upsert / remove). The Subject is cleaned up on disconnect
   * (req.close) by the existing NotificationsSseService bookkeeping.
   */
  @Sse('stream')
  @Permissions('store:kitchen_fire:read')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new ForbiddenException('Store context required');
    }
    // Capture the full request context synchronously. The SSE snapshot below
    // is resolved lazily (inside `defer`/`from`), which runs AFTER this
    // handler returns — at which point the AsyncLocalStorage request context
    // is already unwound. `StorePrismaService` (and `getActiveTicketsSnapshot`)
    // read `RequestContextService.getContext()` to scope the query, so the
    // deferred path would otherwise see no `store_id` and throw
    // STORE_CONTEXT_001 ("Store context required") — surfacing as an empty
    // snapshot on every KDS connection. We re-establish the captured context
    // around the snapshot resolution via `RequestContextService.run(...)`.
    const requestContext = context;
    const store_id = context.store_id;

    const subject = this.sseService.getOrCreate(store_id);

    // `windowMinutes` se lee CRUDO de la query — NO usamos `@Query()` con
    // DTO aquí. EventSource solo puede autenticarse por `?token=` (no puede
    // setear el header Authorization), y el ValidationPipe global
    // (`forbidNonWhitelisted: true`) rechazaría esa propiedad `token` con
    // un BadRequestException, que en SSE se emite como `event: error` y
    // tumba el stream. Es el mismo motivo por el que notifications/stream
    // usa solo `@Req()`. El endpoint REST /snapshot sí conserva el DTO.
    const rawWindow = Number(req.query.windowMinutes);
    const windowMinutes = Number.isFinite(rawWindow)
      ? Math.min(Math.max(Math.trunc(rawWindow), 5), 720)
      : 120;
    // QUI-1329 — crudo por el mismo motivo que `windowMinutes`.
    const rawClosed = Number(req.query.closedLimit ?? NaN);
    const closedLimit = Number.isFinite(rawClosed)
      ? Math.min(Math.max(Math.trunc(rawClosed), 0), 200)
      : undefined;

    req.on('close', () => {
      this.sseService.unsubscribe(store_id);
    });

    // 1) Snapshot — resolved asynchronously; emitted as a single-shot.
    //    We use `defer` + `from(promise)` to keep it lazy (so a query
    //    error during the snapshot does not tear down the live stream).
    const snapshot$ = defer(() =>
      from(
        RequestContextService.run(requestContext, () =>
          this.kitchenFireService.getActiveTicketsSnapshot(windowMinutes, closedLimit),
        )
          .then(
            (snap) =>
              ({
                data: JSON.stringify({
                  type: 'snapshot',
                  tickets: snap.data,
                  total: snap.total,
                  server_ts: snap.server_ts,
                  confirm_status_change: snap.confirm_status_change,
                  deliverable_types: snap.deliverable_types,
                  ...(snap.closed && { closed: snap.closed }),
                  window_minutes: windowMinutes,
                }),
              }) as MessageEvent,
          )
          .catch(
            (err) =>
              ({
                data: JSON.stringify({
                  type: 'snapshot',
                  tickets: [],
                  total: 0,
                  server_ts: Date.now(),
                  error: (err as Error).message,
                }),
              }) as MessageEvent,
          ),
      ),
    ).pipe(catchError(() => from([] as MessageEvent[])));

    // 2) Live events from the shared per-store subject.
    const live$ = subject.pipe(
      map(
        (payload) =>
          ({
            data: JSON.stringify(payload),
          }) as MessageEvent,
      ),
    );

    // 3) Heartbeat every 30s — emitted as a comment (": ping") so
    //    clients (and proxies) see the stream is alive without
    //    triggering reconnection logic.
    const heartbeat$ = interval(30_000).pipe(
      map(
        () =>
          ({
            // Keep-alive payload; NestJS emits it as a `data:` event whose
            // text starts with ":" (not a true SSE comment).
            data: `: heartbeat ${Date.now()}`,
          }) as MessageEvent,
      ),
    );

    return merge(snapshot$, live$, heartbeat$);
  }

  // ------------------------------------------------------------ mutations
  /**
   * QUI-1301 — cocina híbrida «Al enviar a cocina»: el equipo que envió pide
   * qué comandas le toca imprimir. Solo escribe la marca `auto_printed_at`
   * (idempotencia), por eso basta cualquiera de los permisos con que se envía o
   * se gestiona un ticket. Fuera de híbrido responde `ticket_ids: []`.
   */
  @Post('tickets/print-claim')
  @Permissions(
    'store:kitchen_fire:create',
    'store:kitchen_fire:resend',
    'store:kitchen_fire:update',
  )
  async claimTicketPrint(@Body() dto: ClaimKitchenTicketPrintDto) {
    const ticket_ids = await this.kitchenFireService.claimFirePrint(dto.ticket_ids);
    return this.responseService.success({ ticket_ids }, 'Comandas por imprimir');
  }

  /**
   * QUI-1333 — el equipo imprimió la comanda a mano («Imprimir comanda»):
   * marca `manual_printed_at`. En híbrida, una cancelación parcial posterior
   * sabe así que cocina tiene el papel y genera la hoja de corrección. Mismos
   * permisos que el reclamo de impresión, más `store:pos:access` (QUI-1358): el
   * cajero imprime la comanda desde el resumen de la venta (ese permiso ya
   * autoriza renderizarla) y sin la marca cocina no recibiría la corrección.
   * Solo escribe una marca idempotente en comandas de su tienda.
   */
  @Post('tickets/print-mark')
  @Permissions(
    'store:pos:access',
    'store:kitchen_fire:create',
    'store:kitchen_fire:resend',
    'store:kitchen_fire:update',
  )
  async markTicketPrinted(@Body() dto: ClaimKitchenTicketPrintDto) {
    const ticket_ids = await this.kitchenFireService.markManualPrint(dto.ticket_ids);
    return this.responseService.success({ ticket_ids }, 'Comandas marcadas como impresas');
  }

  @Post('tickets/:id/start')
  @Permissions('store:kitchen_fire:update')
  async startTicket(
    @Param('id', ParseIntPipe) id: number,
  ) {
    try {
      // QUI-1301 — el KDS que inicia es quien imprime la comanda (híbrida).
      const ticket = await this.kitchenFireService.startPreparation(id, {
        claimAutoPrint: true,
      });
      return this.responseService.success(ticket, 'Ticket en preparación');
    } catch (error) {
      // Returning responseService.error here would turn a typed rejection
      // into HTTP 201. The global filter owns the status and error_code.
      throw error;
    }
  }

  @Post('tickets/:id/ready')
  @Permissions('store:kitchen_fire:update')
  async readyTicket(@Param('id', ParseIntPipe) id: number) {
    try {
      const ticket = await this.kitchenFireService.markReady(id);
      return this.responseService.success(ticket, 'Ticket listo');
    } catch (error) {
      throw error;
    }
  }

  @Post('tickets/:id/delivered')
  @Permissions('store:kitchen_fire:update')
  async deliverTicket(@Param('id', ParseIntPipe) id: number) {
    try {
      const ticket = await this.kitchenFireService.markDelivered(id);
      return this.responseService.success(ticket, 'Ticket entregado');
    } catch (error) {
      throw error;
    }
  }

  /**
   * QUI-1278 — «Entregar» de una línea «Por entregar» (producto que no se
   * prepara). Un toque, sin receta; registra quién, cuándo y la estación.
   */
  @Post('ticket-items/:id/deliver')
  @Permissions('store:kitchen_fire:update')
  async deliverTicketItem(@Param('id', ParseIntPipe) id: number) {
    const ticket = await this.kitchenFireService.deliverTicketItem(id);
    return this.responseService.success(ticket, 'Producto entregado');
  }

  /**
   * QUI-1327 — marca UN plato como listo. Con el último, el ticket pasa a
   * listo igual que con `tickets/:id/ready`.
   */
  @Post('ticket-items/:id/ready')
  @Permissions('store:kitchen_fire:update')
  async readyTicketItem(@Param('id', ParseIntPipe) id: number) {
    const ticket = await this.kitchenFireService.markTicketItemReady(id);
    return this.responseService.success(ticket, 'Plato listo');
  }

  /** QUI-1327 — desmarca un plato marcado por error. */
  @Post('ticket-items/:id/undo-ready')
  @Permissions('store:kitchen_fire:update')
  async undoReadyTicketItem(@Param('id', ParseIntPipe) id: number) {
    const ticket = await this.kitchenFireService.unmarkTicketItemReady(id);
    return this.responseService.success(ticket, 'Plato de nuevo en preparación');
  }

  @Post('tickets/:id/cancel')
  @Permissions('store:kitchen_fire:cancel')
  async cancelTicket(
    @Param('id', ParseIntPipe) id: number,
    @Body() body?: CancelKitchenTicketDto,
  ) {
    try {
      const ticket = await this.kitchenFireService.cancelTicket(
        id,
        body?.disposition,
        body?.reason,
      );
      return this.responseService.success(ticket, 'Ticket cancelado');
    } catch (error) {
      throw error;
    }
  }

  @Post('tickets/:id/revert')
  @Permissions('store:kitchen_fire:update')
  async revertTicket(@Param('id', ParseIntPipe) id: number) {
    try {
      const ticket = await this.kitchenFireService.revertTicket(id);
      return this.responseService.success(
        ticket,
        'Ticket revertido al paso anterior',
      );
    } catch (error) {
      throw error;
    }
  }
}

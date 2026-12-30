import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  MessageEvent,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { Observable, defer, from, interval, merge } from 'rxjs';
import { catchError, filter, map } from 'rxjs/operators';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import { TableSessionsService } from './table-sessions.service';
import {
  OpenTableSessionDto,
  AddItemsToTableSessionDto,
  AssignCustomerDto,
  ConfirmTablePaymentDto,
  CancelOrderItemDto,
  TransferTableSessionDto,
  UpdateOrderItemNotesDto,
  UpdateTableSessionInformalNotesDto,
} from './dto';
import {
  AssignOrderToTableDto,
  ReassignTableSessionDto,
} from './dto/table-session.dto';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { PaymentConfirmGuard } from '../payments/guards/payment-confirm.guard';
import { IndustryModuleGuard } from '../../../common/guards/industry-module.guard';
import { IndustryModule } from '../../../common/decorators/industry-module.decorator';

/**
 * Whitelist of notification `type` values that the staff dashboard cares
 * about. Anything NOT in this set is dropped before reaching the
 * browser. Default-deny: prefer false negatives over false positives.
 *
 * Members (current snapshot — see plan B3 + Fase F/H):
 *   - `comensal_joined` | `comensal_left`     (B1: comensales vía QR)
 *   - `item_added`                            (B2: items agregados)
 *   - `guest_count_changed`                   (B2: comensales declarados)
 *   - `bill.requested` | `table_call_waiter`  (C2: pedido de cuenta / llamado mesero)
 *   - `payment.pending` | `payment.confirmed` (C3/C4: payments dashboard)
 *   - `kitchen.*`                             (kitchen-fire.service push)
 *   - `table_payment_pending` |
 *     `table_payment_confirmed`               (C5: payment per-table state)
 *   - `order.list_updated` | `order.items.updated`
 *                                             (QUI-1328: cambió el total o el
 *                                             saldo de una cuenta; solo ids y
 *                                             motivo, sin montos)
 */
export const STAFF_EVENT_WHITELIST = (type: string): boolean => {
  if (type === 'comensal_joined') return true;
  if (type === 'comensal_left') return true;
  if (type === 'item_added') return true;
  if (type === 'guest_count_changed') return true;
  if (type === 'bill.requested') return true;
  if (type === 'table_call_waiter') return true;
  if (type === 'payment.pending') return true;
  if (type === 'payment.confirmed') return true;
  if (type === 'table_payment_pending') return true;
  if (type === 'table_payment_confirmed') return true;
  // La cuenta fue pagada, pero la mesa permanece ocupada hasta su cierre.
  if (type === 'session_paid') return true;
  // Se anuló el cobro: la mesa deja de verse «Pagada».
  if (type === 'session_payment_voided') return true;
  // Mesa cerrada (POS close-out o cierre canónico / reconciliación Wompi) —
  // el dashboard refresca la mesa a `cleaning` / libre.
  if (type === 'session_closed') return true;
  // Mesa abierta (POS open / QR `open_tab` / `confirmStaff`) — el floor-map
  // refresca la mesa a `occupied` con sesión activa en vivo.
  if (type === 'session_opened') return true;
  // Cambio de mesa (traslado o swap) — el floor-map reubica la(s) cuenta(s)
  // en vivo sin polling.
  if (type === 'session_moved') return true;
  // Transiciones y cambios en mesas (limpieza, disponible, reservada, creada, eliminada)
  if (type === 'table_status_changed') return true;
  if (type === 'table_updated') return true;
  if (type === 'table_created') return true;
  if (type === 'table_deleted') return true;
  // Productos, abonos y pagos de una orden: «Ocupadas» relee sus totales.
  if (type === 'order.list_updated') return true;
  if (type === 'order.items.updated') return true;
  if (type.startsWith('kitchen.')) return true;
  // The synthetic channels emitted by THIS SSE (snapshot / heartbeat) are
  // allowed through here too — they're emitted as their own typed
  // MessageEvent payloads and never hit this predicate (they're written
  // directly to the wire via the `merge`, not via the Subject).
  return false;
};

/**
 * TableSessionsController (Restaurant Suite — Fase E)
 *
 * REST seam for the `table_sessions` domain (open checks).
 *
 *   POST  /api/store/table-sessions                       open session (creates order draft)
 *   POST  /api/store/table-sessions/transfer              move check between tables (transfer or swap)
 *   GET   /api/store/table-sessions/stream                staff real-time SSE (declared before :id)
 *   GET   /api/store/table-sessions/:id                   session detail with current draft order
 *   POST  /api/store/table-sessions/:id/add-items         append items to the draft order
 *   DELETE /api/store/table-sessions/:id/items/:orderItemId  remove one item from the draft order
 *   PATCH /api/store/table-sessions/:id/customer          assign/detach the order customer
 *   PATCH /api/store/table-sessions/:id/informal-notes    free-text table notes (QUI-898)
 *   POST  /api/store/table-sessions/:id/close             close the session (NOT the order)
 *   GET   /api/store/table-sessions/:id/payments/pending  list pending payments (C3)
 *   POST  /api/store/table-sessions/:id/payments/:pid/confirm  staff confirm payment (C3)
 *
 * Permission policy:
 *   - GET detail  → store:table_sessions:read
 *   - POST open   → store:table_sessions:create
 *   - POST add-items / PATCH customer / close / transfer → store:table_sessions:update
 *   - POST confirm payment → además exige manejar caja o validar pagos
 *     (`PaymentConfirmGuard`, QUI-1351)
 *   - GET pending payments → store:table_sessions:read
 *
 * Error handling: handlers do NOT catch-and-return. Business errors are
 * raised as typed `VendixHttpException` by `TableSessionsService` and
 * propagate to the global `AllExceptionsFilter` (main.ts), which sets the
 * HTTP status AND the `statusCode` body field from the same exception —
 * so the wire status always matches the body (fixes the 201-vs-404 skew).
 */
@Controller('store/table-sessions')
@UseGuards(PermissionsGuard, IndustryModuleGuard)
@IndustryModule('restaurant_ops_tables')
export class TableSessionsController {
  constructor(
    private readonly tableSessionsService: TableSessionsService,
    private readonly responseService: ResponseService,
    private readonly sseService: NotificationsSseService,
    private readonly requestContextService: RequestContextService,
  ) {}

  @Post()
  @Permissions('store:table_sessions:create')
  async open(@Body() dto: OpenTableSessionDto) {
    const result = await this.tableSessionsService.openSession(dto);
    return this.responseService.created(
      result,
      'Sesión de mesa abierta exitosamente',
    );
  }

  @Post('reassign')
  @Permissions('store:table_sessions:update')
  async reassign(@Body() dto: ReassignTableSessionDto) {
    const result = await this.tableSessionsService.reassignSessionToTable(dto);
    return this.responseService.created(result, 'Cuenta reasignada a la mesa de destino');
  }

  /**
   * Hotfix «asignar mesa desde el detalle de la orden».
   * GET  /api/store/table-sessions/assign-order/:orderId/preview — resumen de
   *      la confirmación (qué pasa con el envío y el total, o por qué no).
   * POST /api/store/table-sessions/assign-order — pasa la orden a consumo en
   *      el local sobre la mesa elegida, en una sola transacción.
   * Literal paths declarados ANTES de `@Get(':id')`.
   */
  @Get('assign-order/:orderId/preview')
  @Permissions('store:table_sessions:update')
  async previewAssignOrder(@Param('orderId', ParseIntPipe) orderId: number) {
    const result =
      await this.tableSessionsService.previewOrderTableAssignment(orderId);
    return this.responseService.success(result);
  }

  @Post('assign-order')
  @Permissions('store:table_sessions:update')
  async assignOrder(@Body() dto: AssignOrderToTableDto) {
    const result = await this.tableSessionsService.assignOrderToTable(dto);
    return this.responseService.updated(result, 'Mesa asignada a la orden');
  }

  /**
   * Move an open check between tables ("Cambiar de mesa").
   * POST /api/store/table-sessions/transfer
   *
   * Transfer when the target is empty, atomic swap when it is occupied.
   * Session ids are stable; KDS tickets are re-stamped by order. Thin
   * seam: validation errors surface as typed `VendixHttpException` from
   * the service (no catch-and-return here — QUI-571).
   */
  @Post('transfer')
  @Permissions('store:table_sessions:update')
  async transfer(@Body() dto: TransferTableSessionDto) {
    const result = await this.tableSessionsService.transferSession(
      dto.source_table_id,
      dto.target_table_id,
    );
    return this.responseService.updated(
      result,
      result.mode === 'swap'
        ? 'Cuentas intercambiadas entre mesas'
        : 'Cuenta trasladada a la mesa de destino',
    );
  }

  /**
   * Staff real-time stream: `/api/store/table-sessions/stream`.
   *
   * NOTE: This literal-path handler MUST be declared BEFORE `@Get(':id')`.
   * NestJS matches routes in declaration order, so the parametric `:id`
   * route (with `ParseIntPipe`) would otherwise shadow `stream` and reject
   * `GET /store/table-sessions/stream` with a 400 (non-numeric id).
   *
   * Drives the mesas dashboard (POS-web). Emits:
   *   1) An INITIAL `{ type: 'snapshot', data: { sessions: [...] } }`
   *      event so a freshly connected client doesn't render a blank
   *      room map while waiting for live deltas.
   *   2) Live events from the shared per-store subject (`comensal_*`,
   *      `item_added`, `guest_count_changed`, `bill.requested`,
   *      `payment.*`, `kitchen.*`, `table_payment_*`). Anything NOT in
   *      `STAFF_EVENT_WHITELIST` is dropped — default-deny.
   *   3) A 30s heartbeat keep-alive (`data: : heartbeat <ts>`) so proxies
   *      and CDNs see the stream is alive.
   *
   * Auth: `JwtAuthGuard` is global and accepts `?token=` for SSE
   * clients (EventSource can't set Authorization headers). The store
   * identity is taken from `req.user.store_id` via the request context
   * — we capture it SYNCHRONOUSLY (before the Observable is returned)
   * because the snapshot is resolved lazily under `defer`/`from`,
   * AFTER AsyncLocalStorage has already unwound.
   *
   * Cleanup: on `req.on('close', …)` we decrement the per-store
   * refcount via `sseService.unsubscribe` — when the last subscriber
   * leaves, `NotificationsSseService` tears the Subject down.
   */
  @Sse('stream')
  @Permissions('store:table_sessions:read')
  stream(@Req() req: Request): Observable<MessageEvent> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new ForbiddenException('Store context required');
    }
    // Snapshot the AsyncLocalStorage context synchronously — the SSE
    // emits fire asynchronously (defer + interval) and the request
    // context is unwound by the time the snapshot resolves. Without
    // this, `StorePrismaService.table_sessions.findMany` inside the
    // snapshot would surface STORE_CONTEXT_001.
    const requestContext = context;
    const store_id = context.store_id;

    const subject = this.sseService.getOrCreate(store_id);

    req.on('close', () => {
      this.sseService.unsubscribe(store_id);
    });

    // 1) Snapshot of currently-open table_sessions for this store.
    //    Resolved asynchronously and emitted as a single-shot event;
    //    errors are downgraded to an empty payload so they don't tear
    //    down the live stream.
    const snapshot$ = defer(() =>
      from(
        RequestContextService.run(requestContext, () =>
          this.tableSessionsService
            .listActiveSessions()
            .then((sessions) => ({
              sessions,
              server_ts: Date.now(),
            })),
        )
          .then(
            (snap) =>
              ({
                type: 'snapshot',
                data: snap,
              }) as { type: string; data: any },
          )
          .catch(
            (err) =>
              ({
                type: 'snapshot',
                data: { sessions: [], server_ts: Date.now(), error: (err as Error).message },
              }) as { type: string; data: any },
          ),
      ),
    ).pipe(
      catchError(() => from([] as { type: string; data: any }[])),
      map(
        (payload) =>
          ({
            data: JSON.stringify(payload),
          }) as MessageEvent,
      ),
    );

    // 2) Live events from the shared per-store subject — FILTERED by
    //    whitelist to default-deny anything not relevant to the staff
    //    dashboard (e.g. push notifications, web-push noise, etc.).
    const live$ = subject.pipe(
      filter((payload) => STAFF_EVENT_WHITELIST(payload.type)),
      map(
        (payload) =>
          ({
            data: JSON.stringify(payload),
          }) as MessageEvent,
      ),
    );

    // 3) Heartbeat every 30s — a keep-alive `data:` write so proxies don't
    //    idle-close the stream.
    const heartbeat$ = interval(30_000).pipe(
      map(
        () =>
          ({
            data: `: heartbeat ${Date.now()}`,
          }) as MessageEvent,
      ),
    );

    return merge(snapshot$, live$, heartbeat$);
  }

  @Get(':id')
  @Permissions('store:table_sessions:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tableSessionsService.findOne(id);
    return this.responseService.success(
      result,
      'Sesión de mesa obtenida exitosamente',
    );
  }

  @Post(':id/add-items')
  @Permissions('store:table_sessions:update')
  async addItems(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AddItemsToTableSessionDto,
  ) {
    const result = await this.tableSessionsService.addItems(id, dto);
    return this.responseService.updated(
      result,
      'Items agregados a la cuenta',
    );
  }

  /**
   * Mark one item of the check as delivered to the customer (QUI-652).
   * PATCH /api/store/table-sessions/:id/items/:orderItemId/deliver
   *
   * Works for ANY product type. A prepared dish still needs kitchen state
   * `ready` first; anything else — a bottled beer, a water — is delivered
   * straight from the row, because it never passes through the kitchen and so
   * has no kitchen state to wait for.
   */
  @Patch(':id/items/:orderItemId/deliver')
  @Permissions('store:table_sessions:update')
  async markItemDelivered(
    @Param('id', ParseIntPipe) id: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
  ) {
    const result = await this.tableSessionsService.markItemDelivered(
      id,
      orderItemId,
    );
    return this.responseService.updated(result, 'Item marcado como entregado');
  }

  /**
   * Update notes on a single item of the check (QUI-840 / notas de mesa).
   * PATCH /api/store/table-sessions/:id/items/:orderItemId/notes
   */
  @Patch(':id/items/:orderItemId/notes')
  @Permissions('store:table_sessions:update')
  async updateItemNotes(
    @Param('id', ParseIntPipe) id: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
    @Body() dto: UpdateOrderItemNotesDto,
  ) {
    const result = await this.tableSessionsService.updateItemNotes(
      id,
      orderItemId,
      dto.notes,
    );
    return this.responseService.updated(result, 'Nota del ítem actualizada');
  }

  /**
   * Update the informal (free-text) notes of the table session (QUI-898).
   * PATCH /api/store/table-sessions/:id/informal-notes
   */
  @Patch(':id/informal-notes')
  @Permissions('store:table_sessions:update')
  async updateInformalNotes(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateTableSessionInformalNotesDto,
  ) {
    // QUI-1033: un PATCH sin `informal_notes` no borra la nota. Solo se cambia
    // cuando la clave viene en el cuerpo; el borrado explícito es `null` o
    // cadena vacía (ver el DTO).
    if (!Object.prototype.hasOwnProperty.call(dto, 'informal_notes')) {
      const current = await this.tableSessionsService.findOne(id);
      return this.responseService.updated(current, 'Sin cambios en las notas de la mesa');
    }
    const result = await this.tableSessionsService.updateInformalNotes(
      id,
      dto.informal_notes,
      dto.expected_version,
    );
    return this.responseService.updated(result, 'Notas de la mesa actualizadas');
  }

  /**
   * Remove one item from the draft order backing an open table session.
   * DELETE /api/store/table-sessions/:id/items/:orderItemId
   *
   * @deprecated en favor de `POST .../items/:orderItemId/cancel`. El
   * endpoint nuevo (D2) hace soft cancel (el ítem queda visible marcado
   * como cancelado pero EXCLUIDO del total) y levanta la guarda
   * `state === 'draft'` que antes bloqueaba cualquier cancelación tras
   * disparar a cocina. Este DELETE se conserva temporalmente para
   * compat del frontend legado y se eliminará cuando mesa y POS estén
   * en el nuevo flujo. Hoy delega a `cancelOrderItem` con un motivo
   * sintético `legacy:`.
   *
   * Ver {@link TableSessionsService.removeItem} y {@link cancelOrderItem}.
   */
  @Delete(':id/items/:orderItemId')
  @Permissions('store:table_sessions:update')
  async removeItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
  ) {
    const result = await this.tableSessionsService.removeItem(id, orderItemId);
    return this.responseService.updated(
      result,
      'Item eliminado de la cuenta',
    );
  }

  /**
   * Cancel one item from the order backing an open table session.
   * POST /api/store/table-sessions/:id/items/:orderItemId/cancel
   *
   * PLAN-order-detail-cancel-item (paso 1, aprobado): la regla de cancelación
   * vive en el seam compartido `OrderFlowService.cancelOrderItem` (orden-scope
   * `PATCH /store/orders/:orderId/flow/items/:orderItemId/cancel`, mismo DTO
   * `CancelOrderItemDto`). Este endpoint queda como seam de UI de mesa:
   * valida sesión abierta + pertenencia a la cuenta y delega — ya no es la
   * única copia de la regla. Se revierte el docblock "definitivo, no migra"
   * con la aprobación de ese plan.
   *
   * Comportamiento (ver `OrderFlowService.cancelOrderItem`):
   *  - Soft cancel: el ítem NO se borra; queda VISIBLE marcado como
   *    cancelado pero EXCLUIDO del subtotal/tax/grand_total (filtro
   *    `cancelled_at IS NULL` en el recálculo).
   *  - Guarda levantada: bloquea solo si la orden está cobrada o en
   *    estado terminal (completed/cancelled/refunded). Acepta
   *    cancelación en `draft`, `created`, `pending_payment`,
   *    `processing`. Esto ES el bug reportado por el dueño.
   *  - Stock: `before_fire` revierte; `after_fire_waste` queda como
   *    merma sin reversión. Si el ítem ya fue disparado a cocina
   *    (flag `inventory_consumed_at_fire=true`), el motivo es
   *    obligatorio y queda registrado en `order_items.cancellation_reason`.
   *  - KDS: si el ticket asociado está en `pending` se cancela in-tx y
   *    se emite `ticket.cancelled` post-commit. Si ya avanzó de
   *    `pending`, NO se toca el ticket del cocinero.
   *
   * Idempotente: un segundo llamado sobre un ítem ya cancelado
   * devuelve el snapshot sin reescribir campos.
   */
  @Post(':id/items/:orderItemId/cancel')
  @Permissions('store:table_sessions:update')
  @HttpCode(HttpStatus.OK)
  async cancelOrderItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
    @Body() dto: CancelOrderItemDto,
  ) {
    const result = await this.tableSessionsService.cancelOrderItem(
      id,
      orderItemId,
      dto.reason,
      dto.cancellation_type,
      { quantity: dto.quantity, expectedQuantity: dto.expected_quantity },
    );
    return this.responseService.updated(
      result,
      'Item cancelado de la cuenta',
    );
  }

  @Patch(':id/customer')
  @Permissions('store:table_sessions:update')
  async assignCustomer(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AssignCustomerDto,
  ) {
    const result = await this.tableSessionsService.assignCustomer(
      id,
      dto.customer_id,
    );
    return this.responseService.updated(
      result,
      dto.customer_id == null
        ? 'Cliente desasignado de la cuenta'
        : 'Cliente asignado a la cuenta',
    );
  }

  @Post(':id/close')
  @Permissions('store:table_sessions:update')
  async close(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tableSessionsService.closeSession(id);
    return this.responseService.updated(result, 'Sesión de mesa cerrada');
  }

  // ------------------------------------------------------ C3 — staff payments
  /**
   * List pending payments for the order backing a table session.
   * GET /api/store/table-sessions/:id/payments/pending
   *
   * Used by the POS UI to render the "pending bill" badge + a per-payment
   * confirm button (one click per manual payment). Returns an empty array
   * when the session has no pending payments — the POS can then move to
   * the normal POS close-out flow.
   */
  @Get(':id/payments/pending')
  @Permissions('store:table_sessions:read')
  async listPendingPayments(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tableSessionsService.listPendingPayments(id);
    return this.responseService.success(
      result,
      'Pagos pendientes de la sesión',
    );
  }

  /**
   * QUI-1351 — pending AND already received payments of the check, with their
   * receipt (who uploaded it and when), so it can be attached afterwards.
   */
  @Get(':id/payments')
  @Permissions('store:table_sessions:read')
  async listPayments(@Param('id', ParseIntPipe) id: number) {
    const result = await this.tableSessionsService.listPayments(id);
    return this.responseService.success(result, 'Pagos de la sesión');
  }

  /**
   * Staff-side confirmation of a pending table-session payment.
   * POST /api/store/table-sessions/:id/payments/:paymentId/confirm
   *
   * Transitions a `state='pending'` payment row to `succeeded`, updates
   * `orders.total_paid` / `remaining_balance`, emits the canonical
   * `payment.received` event (driving the auto-entry accounting listener
   * AND the notification listener), pushes `payment.confirmed` on the
   * per-store SSE, and broadcasts a `table_payment_confirmed`
   * notification (staff dashboard bell).
   *
   * Manual methods ONLY (cash / bank_transfer / card). Wompi / wallet
   * payments are finalized by the gateway webhook and MUST NOT be
   * re-confirmed by staff — attempting so returns PAY_METHOD_DISABLED_001.
   *
   * QUI-1351: only whoever validates payments or handles the cash register
   * (plus owner/admin) confirms; a waiter gets a clear 403.
   *
   * The session REMAINS OPEN — staff can confirm multiple payments in
   * sequence until the order's grand_total is fully covered. Session /
   * table closure happens via the existing close-out paths.
   */
  @Post(':id/payments/:paymentId/confirm')
  @UseGuards(PaymentConfirmGuard)
  async confirmPayment(
    @Param('id', ParseIntPipe) id: number,
    @Param('paymentId', ParseIntPipe) paymentId: number,
    @Body() _dto: ConfirmTablePaymentDto,
  ) {
    const result = await this.tableSessionsService.confirmPayment(
      id,
      paymentId,
    );
    return this.responseService.updated(
      result,
      result.state === 'pending' ? 'Transferencia por verificar en Pagos' : 'Pago confirmado por staff',
    );
  }
}

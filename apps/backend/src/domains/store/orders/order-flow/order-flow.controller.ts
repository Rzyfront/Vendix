import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import {
  Controller,
  Post,
  Get,
  Patch,
  Param,
  Body,
  ParseIntPipe,
  HttpCode,
  HttpStatus,
  UseGuards,
  Req,
  Query,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { OrderFlowService } from './order-flow.service';
import { ScheduledOrderRetentionService } from './scheduled-order-retention/scheduled-order-retention.service';
import { RefundFlowService } from './services/refund-flow.service';
import { RefundCoverageService } from './services/refund-coverage.service';
import { RefundMethodsService } from './services/refund-methods.service';
import { RefundTicketService } from './services/refund-ticket.service';
import {
  PayOrderDto,
  ShipOrderDto,
  DeliverOrderDto,
  CancelOrderDto,
  RefundOrderDto,
  CancelPaymentDto,
  CreateRefundDto,
  PreviewRefundDto,
  FastTrackOrderDto,
  ReactivateOrderDto,
  UpdateOrderItemNotesDto,
  UpdateOrderNotesDto,
} from './dto';
import { ResolveRefundDto } from './dto/resolve-refund.dto';
import { ResponseService } from '@common/responses/response.service';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import {
  AuditService,
  AuditResource,
} from '@common/audit/audit.service';
import { VendixHttpException } from '@common/errors';
import { ErrorCodes } from '@common/errors/error-codes';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { isOrderFullyPaid } from '../../payments/services/payment-validator.service';
import { canPay } from './order-action-policy.util';
import {
  CancelOrderItemDto,
  CancelDeliveredOrderItemDto,
} from '../../tables/dto/cancel-order-item.dto';

@Controller('store/orders/:orderId/flow')
@UseGuards(PermissionsGuard)
export class OrderFlowController {
  constructor(
    private readonly orderFlowService: OrderFlowService,
    private readonly refundFlowService: RefundFlowService,
    private readonly refundCoverageService: RefundCoverageService,
    private readonly refundMethodsService: RefundMethodsService,
    private readonly responseService: ResponseService,
    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · emits the timeline rows
    // (`payment.attempt`, `payment.succeeded`, `payment.failed`) for the
    // canonical pay endpoint. AuditModule is `@Global()` so the import is
    // resolved without touching the OrderFlowModule wiring.
    private readonly auditService: AuditService,
    // Round 3 MAJOR #8 — needed by the controller to enrich `payment.attempt`
    // with `amount`, `customer_id`, `is_draft` and `requires_payment`. The
    // service's `getOrder` is private, so the controller reads the order
    // directly via the store-scoped prisma. The query is single-row, scoped
    // to the store already in context.
    private readonly prisma: StorePrismaService,
    // QUI-1015 — retention of the advance of a scheduled order on cancel.
    // `@Optional()` + trailing so manual constructions in older specs keep
    // compiling; in prod it always resolves (OrderFlowModule provider) and
    // without it `cancel` is exactly the plain cancellation.
    @Optional()
    private readonly scheduledOrderRetention?: ScheduledOrderRetentionService,
  ) {}

  @Get('transitions')
  @Permissions('store:orders:order_flow:read')
  async getValidTransitions(@Param('orderId', ParseIntPipe) orderId: number) {
    const transitions =
      await this.orderFlowService.getValidTransitions(orderId);
    return this.responseService.success(
      transitions,
      'Valid transitions retrieved',
    );
  }

  @Get('available-actions')
  @Permissions('store:orders:order_flow:read')
  async getAvailableActions(@Param('orderId', ParseIntPipe) orderId: number) {
    const actions = await this.orderFlowService.getAvailableActions(orderId);
    return this.responseService.success(actions, 'Available actions retrieved');
  }

  @Post('pay')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async payOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: PayOrderDto,
    @Req() req: AuthenticatedRequest,
  ) {
    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · payment lifecycle observ.
    //
    // Emit three distinct timeline rows for the canonical pay path:
    //  - `payment.attempt`: as soon as the request reaches the controller
    //    (intent recorded even if the service throws before any DB write).
    //  - `payment.succeeded`: after the service returns without throwing —
    //    the cashier sees a 200 and the timeline agrees.
    //  - `payment.failed`: every error from the service — `VendixHttpException`
    //    (typed code in `details`) and bare errors (HTTP 500) alike. We always
    //    rethrow so the filter owns the HTTP shape; the audit row is purely
    //    observability, never a blocker.
    //
    // Correlation: `request_id` comes from `RequestContextService` (set by the
    // request-context interceptor on every request, possibly caller-supplied
    // via `X-Request-Id`). The structured prefix
    // `[store=<id> order=<id> req=<rid> user=<id>]` matches the editor
    // pattern so a single grep covers both flows.
    const ctxUser = req?.user;
    const auditCtx = () => ({
      store_id: ctxUser?.store_id,
      user_id: ctxUser?.id,
      request_id: RequestContextService.getRequestId(),
    });

    // Round 3 MAJOR #9 — gate `payment.attempt` so it does NOT fire when the
    // order is already past `pay`. Previously a stale POST against a refunded
    // order still emitted `payment.attempt`, polluting the timeline with a row
    // for an intent that was structurally rejected by the service. We peek at
    // the available actions and skip the audit (and the call) when `pay` is
    // no longer in the action list. The action-set lookup is read-only and
    // uses the same `getOrder`/`state` resolution as the rest of the flow.
    //
    // QUI-POS-E2E: BUT the `pay` predicate does not enable `draft` (el SFM
    // espera `created`+), aunque `OrderFlowService.payOrder` SÍ auto-promueve
    // `draft → created` con `promoteDraftToCreated`. Si aplicáramos el gate
    // ciegamente, los drafts POS nuevos no podrían pagarse nunca desde el
    // editor (CP-POS-CREAR-EDITAR-COBRAR-001 happy path). Excluimos `draft`
    // del gate y dejamos que `payOrder` haga la promoción idempotente.
    //
    // order-truth-and-invoice-tz plan (B1b) — this used to peek at
    // `getAvailableActions()` and look up its `pay` row, an extra query that
    // ran the FULL action-list computation just to read one boolean. Now
    // calls the pure `canPay` predicate directly on the already-fetched
    // `orderRow` — the SAME predicate `OrderFlowService.payOrder`'s internal
    // guard (and `getAvailableActions`'s own `pay` row) agree with, so this
    // gate can never diverge from what the service actually allows.
    const orderRow = await this.orderFlowService.getOrderForPayment(orderId);
    const isDraft = orderRow?.state === 'draft';
    const payDecision = canPay(orderRow);
    const payEnabled = isDraft || payDecision.enabled;

    if (!payEnabled) {
      // The action gate runs before payOrder's locked validator. After a
      // successful payment, `processing`/`shipped` may no longer advertise
      // `pay`; return the specific fully-paid code rather than masking it
      // behind the generic unavailable-action error. The service still owns
      // the atomic check for concurrent requests that pass this preflight.
      if (['created', 'shipped', 'processing'].includes(orderRow.state)) {
        if (isOrderFullyPaid(orderRow)) {
          throw new VendixHttpException(ErrorCodes.ORD_PAY_ALREADY_PAID_001);
        }
      }
      // Pantalla abierta desde antes de cerrar la ruta: la orden ya no debe nada.
      if (payDecision.reason === ErrorCodes.ORD_PAY_ALREADY_PAID_001.code) {
        throw new VendixHttpException(ErrorCodes.ORD_PAY_ALREADY_PAID_001);
      }
      if (payDecision.reason === ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001.code) {
        throw new VendixHttpException(ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001);
      }
      // Mirror the canonical error shape so the cashier sees the same code
      // the editor / order-detail pages already handle, AND the timeline is
      // left clean of `payment.attempt` rows for terminal states.
      throw new VendixHttpException(
        ErrorCodes.ORD_FLOW_PAYMENT_FAILED_001,
        undefined,
        {
          order_id: orderId,
          reason:
            payDecision.reason ??
            'pay is not in the available actions for this order state',
        },
      );
    }

    // Round 3 MAJOR #8 — enrich `payment.attempt` with the financial context
    // a timeline reader needs: amount, customer_id, is_draft and
    // requires_payment. Without these the audit row only told you "someone
    // tried to pay" — support couldn't pivot from a row to the actual
    // order state or who was being invoiced.
    const storeCtx = RequestContextService.getContext();
    const orderForAudit = await this.prisma.orders
      .findFirst({
        where: {
          id: orderId,
          ...(storeCtx?.store_id ? { store_id: storeCtx.store_id } : {}),
        },
        select: {
          grand_total: true,
          customer_id: true,
          state: true,
        },
      })
      .catch(() => null);
    const orderCtx = {
      amount: orderForAudit ? Number(orderForAudit.grand_total ?? 0) : null,
      customer_id: orderForAudit?.customer_id ?? null,
      is_draft: orderForAudit?.state === 'draft',
      requires_payment: true,
    };

    try {
      await this.auditService.logCustom(
        ctxUser?.id,
        'payment.attempt',
        AuditResource.PAYMENTS,
        {
          order_id: orderId,
          payment_type: dto?.payment_type,
          store_payment_method_id: dto?.store_payment_method_id,
          ...orderCtx,
          ...auditCtx(),
        },
        orderId,
      );

      const result = dto?.seller_code
        ? await this.orderFlowService.payOrderWithSeller(orderId, dto, dto.seller_code)
        : await this.orderFlowService.payOrder(orderId, dto, { allowCodPromise: true });
      // Contra entrega queda por cobrar: todavía no entró plata.
      const leftPending =
        (result as { payment_recorded?: boolean }).payment_recorded === false;
      await this.auditService.logCustom(
        ctxUser?.id,
        leftPending ? 'payment.pending' : 'payment.succeeded',
        AuditResource.PAYMENTS,
        {
          order_id: orderId,
          payment_type: dto?.payment_type,
          // Pull the transaction id the service returned so support can pivot
          // from a timeline row straight to the provider-side payment.
          transaction_id:
            (result as any)?.payment?.transaction_id ?? null,
          ...orderCtx,
          ...auditCtx(),
        },
        orderId,
      );
      return this.responseService.success(
        result,
        leftPending ? 'Order left pending collection' : 'Order paid successfully',
      );
    } catch (error) {
      // DO NOT swallow: the filter still owns the HTTP shape (typed code
      // preserved when `error instanceof VendixHttpException`, generic 500
      // otherwise). The audit row + structured log are additive.
      const errorCode =
        error instanceof VendixHttpException
          ? (error as any).errorCode
          : (error as any)?.code ?? 'n/a';
      const ctx = auditCtx();
      this.payOrderLog.error(
        `[OrderFlow.payOrder failed] store=${ctx.store_id ?? 'unknown'} order=${orderId} req=${ctx.request_id ?? 'unknown'} user=${ctx.user_id ?? 'unknown'} errorCode=${errorCode} message=${
          (error as Error)?.message ?? 'unknown'
        }`,
        error instanceof Error ? error.stack : undefined,
      );
      try {
        await this.auditService.logCustom(
          ctxUser?.id,
          'payment.failed',
          AuditResource.PAYMENTS,
          {
            order_id: orderId,
            payment_type: dto?.payment_type,
            error_code: errorCode,
            error_message:
              (error as Error)?.message ?? 'unknown',
            ...ctx,
          },
          orderId,
        );
      } catch (auditErr) {
        // Audit failure must never mask the original error. Log and rethrow.
        this.payOrderLog.warn(
          `[OrderFlow.payOrder audit.failed] order=${orderId} message=${(auditErr as Error).message}`,
        );
      }
      throw error;
    }
  }

  /**
   * Per-handler logger so the structured prefix above is grep-friendly without
   * adding instance state to every controller.
   */
  private readonly payOrderLog = new (require('@nestjs/common').Logger)(
    OrderFlowController.name + '.payOrder',
  );

  @Post('ship')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async shipOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: ShipOrderDto,
  ) {
    const order = await this.orderFlowService.shipOrder(orderId, dto);
    return this.responseService.success(order, 'Order shipped successfully');
  }

  @Post('deliver')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async deliverOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: DeliverOrderDto,
  ) {
    const order = await this.orderFlowService.deliverOrder(orderId, dto);
    return this.responseService.success(order, 'Order delivered successfully');
  }

  // T9 / QUI-652 — entrega a NIVEL DE ITEM (un plato, una cerveza, etc).
  // Antes solo existía el endpoint nivel-sesion
  // (`PATCH /store/tables/sessions/:id/items/:orderItemId/deliver`),
  // inaccesible para ordenes sin mesa (POS / take-away / domicilio). Esta
  // ruta abre ese hueco y usa el mismo permiso de flujo de orden que el
  // resto del namespace `store/orders/:orderId/flow`, para que un mesero
  // con `order_flow:create` pueda entregar items en cualquier orden de su
  // tienda sin escalar privilegio.
  //
  // Va acá (no en `orders.controller.ts`) porque el `@Controller` del
  // namespace de flow ya agrupa las acciones de progreso de la orden
  // (`ship`, `deliver`, `confirm-delivery`, `finish`, ...); el CRUD plano
  // de orden queda para lo que es (lectura, edicion de borrador).
  @Patch('items/:orderItemId/deliver')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async deliverOrderItem(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
  ) {
    const order = await this.orderFlowService.deliverOrderItem(
      orderId,
      orderItemId,
      { from: 'order' },
    );
    return this.responseService.success(
      order,
      'Order item delivered successfully',
    );
  }

  // QUI-1512 — nota general de la orden. Mismo permiso que la nota de un ítem.
  @Patch('notes')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async updateOrderNotes(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: UpdateOrderNotesDto,
  ) {
    const result = await this.orderFlowService.updateOrderNotes(orderId, dto.notes);
    return this.responseService.success(result, 'Order notes updated successfully');
  }

  // Edita la nota de un ítem de CUALQUIER orden (POS, domicilio, ecommerce).
  // Espejo del endpoint de mesa `updateItemNotes`; propaga al KDS (tickets
  // `pending`) y avisa por SSE. Mismo permiso que el resto del namespace.
  @Patch('items/:orderItemId/notes')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async updateOrderItemNotes(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
    @Body() dto: UpdateOrderItemNotesDto,
  ) {
    const result = await this.orderFlowService.updateItemNotes(
      orderId,
      orderItemId,
      dto.notes ?? null,
    );
    return this.responseService.success(
      result,
      'Order item notes updated successfully',
    );
  }

  // Cancelación de ítem a NIVEL DE ORDEN (un plato, una cerveza, etc).
  // Espejo del seam `deliver` de arriba: antes solo existía el endpoint
  // nivel-sesión (`POST /store/tables/sessions/:id/items/:orderItemId/cancel`),
  // inaccesible para órdenes sin mesa (POS / take-away / domicilio). Esta
  // ruta abre ese hueco con el mismo permiso de flujo de orden que el resto
  // del namespace, para que un operador con `order_flow:create` pueda
  // cancelar ítems en cualquier orden no cobrada de su tienda.
  //
  // Va acá (no en `orders.controller.ts`) por la misma razón que deliver:
  // el `@Controller` del namespace de flow agrupa las acciones de progreso
  // de la orden; el CRUD plano de orden queda para lectura/edición de
  // borrador. El DTO se reutiliza de mesa (`CancelOrderItemDto`: `reason`
  // 3–500 + `cancellation_type?` opcional) — sin duplicarlo.
  @Patch('items/:orderItemId/cancel')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async cancelOrderItem(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
    @Body() dto: CancelOrderItemDto,
  ) {
    // QUI-1210 S3.3 — the order detail is the one place that cancels a line
    // of an order with a partial payment (table/station never do). A credit
    // sale with an abono is refused (ORD_ITEM_CANCEL_CREDIT_PAID_001).
    const order = await this.orderFlowService.cancelOrderItem(
      orderId,
      orderItemId,
      dto.reason,
      dto.cancellation_type,
      {
        allowPartialPayment: true,
        // QUI-1333 — N de las unidades (ausente = la línea entera).
        quantity: dto.quantity,
        expectedQuantity: dto.expected_quantity,
      },
    );
    return this.responseService.success(
      order,
      'Order item cancelled successfully',
    );
  }

  // 1060 paso 2 — reversa de entrega a NIVEL DE ÍTEM (único camino para
  // cancelar un ítem ya entregado; `cancelOrderItem` lo rechaza con
  // `ITEM_ALREADY_DELIVERED`). Misma familia que `cancel` de arriba (mismo
  // namespace de flow, mismo DTO base extendido con `destination`), pero con
  // permiso propio `order_flow:cancel_delivered`: reversar una entrega mueve
  // inventario (`restock`) o declara merma (`waste`), así que NO hereda el
  // permiso grueso `order_flow:create` del mesero — solo cashier/admin/owner
  // (ver `permissions-roles.seed.ts`).
  @Post('items/:orderItemId/cancel-delivered')
  @Permissions('store:orders:order_flow:cancel_delivered')
  @HttpCode(HttpStatus.OK)
  async cancelDeliveredOrderItem(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
    @Body() dto: CancelDeliveredOrderItemDto,
  ) {
    const order = await this.orderFlowService.cancelDeliveredOrderItem(
      orderId,
      orderItemId,
      dto.reason,
      dto.destination,
      {
        quantity: dto.quantity,
        expectedQuantity: dto.expected_quantity,
        ...(dto.surplus_method && dto.surplus_amount != null
          ? { surplus: { method: dto.surplus_method, amount: dto.surplus_amount } }
          : {}),
        ...(dto.accept_coupon_loss ? { acceptCouponLoss: true } : {}),
      },
    );
    return this.responseService.success(
      order,
      'Order item delivery reversed successfully',
    );
  }

  // QUI-1440 — cómo quedaría la cuenta (con su cupón) antes de confirmar. No guarda nada.
  @Post('items/:orderItemId/cancel-delivered/preview')
  @Permissions('store:orders:order_flow:cancel_delivered')
  @HttpCode(HttpStatus.OK)
  async previewDeliveredCancel(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('orderItemId', ParseIntPipe) orderItemId: number,
  ) {
    return this.responseService.success(
      await this.orderFlowService.previewDeliveredCancel(orderId, orderItemId),
    );
  }

  @Post('confirm-delivery')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async confirmDelivery(@Param('orderId', ParseIntPipe) orderId: number) {
    const order = await this.orderFlowService.confirmDelivery(orderId);
    return this.responseService.success(
      order,
      'Delivery confirmed successfully',
    );
  }

  @Post('confirm-payment')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async confirmPayment(@Param('orderId', ParseIntPipe) orderId: number) {
    const order = await this.orderFlowService.confirmPayment(orderId);
    return this.responseService.success(
      order,
      'Payment confirmed successfully',
    );
  }

  @Post('cancel-payment')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async cancelPayment(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CancelPaymentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const cancelledBy =
      req.user?.email || req.user?.id?.toString() || 'unknown';
    const order = await this.orderFlowService.cancelPayment(
      orderId,
      dto,
      cancelledBy,
    );
    return this.responseService.success(
      order,
      'Payment cancelled successfully',
    );
  }

  @Post('credit-payment')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async registerCreditPayment(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: PayOrderDto,
  ) {
    const result = await this.orderFlowService.registerCreditPayment(
      orderId,
      dto,
    );
    return this.responseService.success(
      result,
      'Credit payment registered successfully',
    );
  }

  @Post('installments/:installmentId/forgive')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async forgiveInstallment(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('installmentId', ParseIntPipe) installmentId: number,
  ) {
    const result = await this.orderFlowService.forgiveInstallment(
      orderId,
      installmentId,
    );
    return this.responseService.success(
      result,
      'Installment forgiven successfully',
    );
  }

  @Post('fast-track')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async fastTrackOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: FastTrackOrderDto,
  ) {
    const order = await this.orderFlowService.fastTrackOrder(orderId, dto);
    return this.responseService.success(
      order,
      'Order fast-tracked successfully',
    );
  }

  // QUI-1015 — what the store policy would keep from the advance of a scheduled
  // order if it were cancelled now (the cancel modal reads it).
  @Get('cancellation-preview')
  @Permissions('store:orders:order_flow:create')
  async cancellationPreview(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const preview = await this.scheduledOrderRetention!.preview(
      orderId,
      req.user as any,
    );
    return this.responseService.success(preview);
  }

  @Post('cancel')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async cancelOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CancelOrderDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.orderFlowService.assertNoLiveDepositAdvance?.(orderId);
    const order = this.scheduledOrderRetention
      ? await this.scheduledOrderRetention.cancel(orderId, dto, req?.user as any)
      : await this.orderFlowService.cancelOrder(orderId, dto);
    return this.responseService.success(order, 'Order cancelled successfully');
  }

  @Post('reactivate')
  @Permissions('store:orders:order_flow:reactivate')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async reactivateOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: ReactivateOrderDto,
  ) {
    const order = await this.orderFlowService.reactivateOrder(orderId, dto);
    return this.responseService.success(order, 'Order reactivated successfully');
  }

  @Post('refund')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  async refundOrder(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CreateRefundDto,
  ) {
    const refund = await this.refundFlowService.createRefund(orderId, dto);
    return this.responseService.success(refund, 'Order refunded successfully');
  }

  /**
   * refund-gateway-fix (W2-B) — cierre manual de un refund que no terminó
   * vía processor.
   *
   * Caso de uso: un refund creado por el flujo automático queda en
   * `pending_approval` o `processing` y el processor no contesta (o el
   * tenant no tiene processor reversible configurado). El operador lo
   * cierra a mano como `completed` (la plata ya se movió por otro canal,
   * p.ej. transferencia bancaria) o `failed` (el processor devolvió
   * algo que no levantó error pero la operación no se completó).
   * `completed` exige referencia de egreso y canal real; `failed` conserva
   * el contrato anterior de solo motivo de resolución.
   *
   * Permisos: misma política que `cancel-payment` y `forgive-installment`
   * (reuso `store:orders:order_flow:create` + `@Roles('owner', 'admin')`).
   * ADR-4 del plan explica por qué no se crea un permiso nuevo.
   */
  @Patch('refunds/:refundId/resolve')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async resolveRefund(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('refundId', ParseIntPipe) refundId: number,
    @Body() dto: ResolveRefundDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user?.id;
    if (!userId) {
      throw new BadRequestException('Authenticated user id missing');
    }
    const refund = await this.refundFlowService.manuallyResolveRefund(
      orderId,
      refundId,
      dto.target_state,
      dto.resolution_notes,
      userId,
      dto.payout_reference,
      dto.payout_channel,
    );
    return this.responseService.success(
      refund,
      'Refund resolved successfully',
    );
  }

  /**
   * Vuelve a pedirle a la pasarela el dinero de una venta ya cancelada cuya
   * devolución sigue pendiente. Misma política de permisos que `resolve`.
   */
  @Post('refunds/:refundId/retry-gateway')
  @Permissions('store:orders:order_flow:create')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RolesGuard)
  @Roles('owner', 'admin', 'OWNER', 'ADMIN')
  async retryGatewayRefund(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('refundId', ParseIntPipe) refundId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user?.id;
    if (!userId) {
      throw new BadRequestException('Authenticated user id missing');
    }
    const refund = await this.refundFlowService.retryCancellationGatewayRefund(
      orderId,
      refundId,
      userId,
    );
    return this.responseService.success(refund, 'Gateway refund requested');
  }

  @Post('refund/preview')
  @Permissions('store:orders:order_flow:read')
  @HttpCode(HttpStatus.OK)
  async previewRefund(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: PreviewRefundDto,
  ) {
    const preview = await this.refundFlowService.previewRefund(orderId, dto);
    return this.responseService.success(preview, 'Refund preview calculated');
  }

  @Get('refund/available-methods')
  @Permissions('store:orders:order_flow:read')
  async getAvailableRefundMethods(
    @Param('orderId', ParseIntPipe) orderId: number,
  ) {
    const available = await this.refundMethodsService.getAvailableMethods(
      orderId,
    );
    return this.responseService.success(
      available,
      'Available refund methods retrieved',
    );
  }

  // CP-REFUND-FLOW-REDESIGN paso 7 — cobertura refund↔NC por línea + aviso
  // FE. Lectura pura (permiso `read`, como `preview` y
  // `available-methods`): la consumen el banner FE→NC del detalle (paso 8)
  // y la sección Reembolsos del ticket (paso 9).
  @Get('refund/coverage')
  @Permissions('store:orders:order_flow:read')
  async getRefundCoverage(@Param('orderId', ParseIntPipe) orderId: number) {
    const coverage = await this.refundCoverageService.getCoverage(orderId);
    return this.responseService.success(
      coverage,
      'Refund coverage retrieved',
    );
  }
}

@Controller('store/orders/:orderId/refunds')
@UseGuards(PermissionsGuard)
export class OrderRefundsController {
  constructor(
    private readonly refundFlowService: RefundFlowService,
    private readonly refundTicketService: RefundTicketService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:orders:order_flow:read')
  async getOrderRefunds(@Param('orderId', ParseIntPipe) orderId: number) {
    const refunds = await this.refundFlowService.getOrderRefunds(orderId);
    return this.responseService.success(refunds, 'Order refunds retrieved');
  }

  /**
   * QUI-1300 — tiquete impreso individual de un reembolso (58 mm / 80 mm).
   * Hereda el papel configurado de `pos_sale_ticket` de la tienda; opcionalmente
   * acepta `?format=thermal_58|thermal_80` para pruebas o vistas previas.
   */
  @Get(':refundId/ticket')
  @Permissions('store:orders:order_flow:read')
  async getRefundTicket(
    @Param('orderId', ParseIntPipe) orderId: number,
    @Param('refundId', ParseIntPipe) refundId: number,
    @Query('format') format?: string,
  ) {
    const paperOverride =
      format === 'thermal_58' || format === 'thermal_80' ? format : undefined;
    const ticket = await this.refundTicketService.renderRefundTicket(
      orderId,
      refundId,
      paperOverride,
    );
    return this.responseService.success(ticket, 'Refund ticket rendered');
  }
}

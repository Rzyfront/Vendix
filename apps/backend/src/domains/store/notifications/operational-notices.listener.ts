import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { NotificationsService } from './notifications.service';
import {
  EffectiveNotificationFlow,
  NotificationFlowPolicyService,
} from './flows/notification-flow-policy.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  RESOLUTION_THRESHOLD_EVENT,
  type ResolutionThresholdNotice,
} from '../invoicing/utils/resolution-threshold-notice';
import {
  CANCELLATION_UNRETURNED_EVENT,
  GATEWAY_VOID_NOTICED_EVENT,
  type CancellationUnreturnedEvent,
  type GatewayVoidNoticedEvent,
} from '../payments/utils/gateway-refund-claim.util';
import {
  ONLINE_MONEY_ATTENTION_EVENT,
  type OnlineMoneyAttentionEvent,
} from '../payments/utils/addi-attempt.util';
import {
  formatStoreDate,
  formatStoreTime,
  resolveTimezoneCascade,
} from '../../../common/utils/store-timezone.util';

/** Payload of `payment.failed` (also read by the customer message). */
export interface PaymentFailedEvent {
  store_id: number;
  order_id: number;
  order_number: string | null;
  payment_id: number;
  amount: number | null;
  reason: string | null;
  customer_id: number | null;
  /** QUI-1287: nadie lo rechazó; venció sin que el cliente lo completara. */
  expired?: boolean;
}

/**
 * States a store comes back from when its subscription turns `active` again
 * (the same ones the reactivation email of `SubscriptionStateListener` uses).
 */
const REACTIVATED_FROM = ['cancelled', 'expired', 'suspended', 'blocked'];

const money = (value: unknown): string => {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '$0';
  return `$${amount.toLocaleString('es-CO', { maximumFractionDigits: 2 })}`;
};

interface TransferShortageEvent {
  transfer_id: number;
  transfer_number?: string | null;
  from_store_id?: number;
  to_store_id?: number;
  /** Tienda desde la que se registró; vacía si fue desde la organización. */
  actor_store_id?: number;
}

/**
 * Staff notices of the operational flows added by QUI-1196 (S8.1): payments,
 * stock, purchases, reviews, invoicing, cash, payroll and the Vendix account.
 *
 * Every notice goes through `NotificationsService.createAndBroadcast`, which
 * resolves the store flow first: these flows start off, so nothing is written
 * until the store turns one on. Handlers never throw; a failed notice is
 * logged and the business flow that emitted the event is unaffected.
 *
 * Events that already had a listener for their own flow (`credit.completed`,
 * `installment.overdue`) are handled in `NotificationsEventsListener`.
 */
@Injectable()
export class OperationalNoticesListener {
  private readonly logger = new Logger(OperationalNoticesListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    private readonly global_prisma: GlobalPrismaService,
    private readonly flow_policy: NotificationFlowPolicyService,
  ) {}

  /**
   * `flow`: already resolved by the handler (`flowFor`), so it is not read again.
   */
  private async notify(
    store_id: number | null | undefined,
    type: string,
    title: string,
    body: string,
    data: Record<string, unknown>,
    flow?: EffectiveNotificationFlow,
  ): Promise<void> {
    if (!store_id) return;
    await this.notifications.createAndBroadcast(store_id, type, title, body, data, flow ? { flow } : {});
  }

  /**
   * Flow of a frequent emission, read before the handler looks anything up:
   * a flow the store keeps off (the new ones start off) costs no query.
   * `null` = nothing would be sent.
   */
  private async flowFor(store_id: number, type: string): Promise<EffectiveNotificationFlow | null> {
    const flow = await this.flow_policy.resolveEmission(store_id, type);
    return flow.enabled ? flow : null;
  }

  private async safely(label: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.warn(`${label} notice failed: ${(error as Error)?.message ?? error}`);
    }
  }

  @OnEvent('payment.failed')
  async handlePaymentFailed(event: PaymentFailedEvent): Promise<void> {
    await this.safely('payment.failed', async () => {
      const order = event.order_number ? `el pedido ${event.order_number}` : `el pedido #${event.order_id}`;
      const reason = event.reason ? ` Motivo: ${event.reason}.` : '';
      await this.notify(
        event.store_id,
        'payment_failed',
        event.expired ? 'Pago en línea vencido' : 'Pago rechazado',
        event.expired
          ? `El pago en línea de ${money(event.amount)} de ${order} venció sin confirmarse.`
          : `La pasarela rechazó el pago de ${money(event.amount)} de ${order}.${reason}`,
        {
          order_id: event.order_id,
          order_number: event.order_number,
          payment_id: event.payment_id,
          amount: event.amount,
          reason: event.reason,
          route: `/admin/orders/sales/${event.order_id}`,
        },
      );
    });
  }

  /** QUI-1287: Wompi recibió dinero de un abono que ya no cupo en el saldo. */
  @OnEvent('credit.online_payment_unapplied')
  async handleCreditOnlinePaymentUnapplied(event: {
    store_id: number;
    order_id: number;
    order_number: string | null;
    payment_id: number;
    amount: number;
    unapplied_amount: number;
    already_noticed?: boolean;
  }): Promise<void> {
    if (event.already_noticed) return;
    await this.safely('credit.online_payment_unapplied', async () => {
      const order = event.order_number ? `el pedido ${event.order_number}` : `el pedido #${event.order_id}`;
      await this.notify(
        event.store_id,
        'payment_received',
        'Pago en línea por conciliar',
        `Wompi recibió ${money(event.amount)} de ${order}, pero ${money(event.unapplied_amount)} no se aplicó al saldo: revísalo o devuelve el dinero.`,
        {
          order_id: event.order_id,
          order_number: event.order_number,
          payment_id: event.payment_id,
          amount: event.amount,
          unapplied_amount: event.unapplied_amount,
          reason: 'credit_online_payment_unapplied',
          flow_variant: 'late_payment',
          route: `/admin/orders/sales/${event.order_id}`,
        },
      );
    });
  }

  /** QUI-1359: la pasarela devolvió un pago que Vendix no había cerrado como devuelto. */
  @OnEvent(GATEWAY_VOID_NOTICED_EVENT)
  async handleGatewayVoidNoticed(event: GatewayVoidNoticedEvent): Promise<void> {
    await this.safely(GATEWAY_VOID_NOTICED_EVENT, async () => {
      const order = event.order_number ? `del pedido ${event.order_number}` : `del pedido #${event.order_id}`;
      const next = {
        to_close:
          'No lo devuelvas otra vez: abre la orden y completa el reembolso por «Pasarela de pago».',
        paid_twice:
          'La venta también tiene un reembolso por otro medio: el cliente pudo recibir el dinero dos veces. Revísalo.',
        failed:
          'El reembolso figura «Fallido», pero el dinero sí salió: no lo devuelvas otra vez por otro medio.',
        no_refund:
          'Ese pago no tiene reembolso en Vendix: no lo devuelvas otra vez por otro medio. Si devuelves la venta completa, usa «Pago original».',
      }[event.outcome];
      await this.notify(
        event.store_id,
        'payment_received',
        event.outcome === 'paid_twice' ? 'Posible devolución doble' : 'Wompi ya devolvió un pago',
        `Wompi devolvió ${money(event.amount)} ${order}. ${next}`,
        {
          order_id: event.order_id,
          order_number: event.order_number,
          payment_id: event.payment_id,
          refund_id: event.refund_id,
          amount: event.amount,
          reason: `gateway_void_${event.outcome}`,
          flow_variant: 'late_payment',
          route: `/admin/orders/sales/${event.order_id}`,
        },
      );
    });
  }

  /** QUI-1406: dinero en línea que no quedó aplicado a ninguna venta, o que hay que revisar. */
  @OnEvent(ONLINE_MONEY_ATTENTION_EVENT)
  async handleOnlineMoneyAttention(event: OnlineMoneyAttentionEvent): Promise<void> {
    await this.safely(ONLINE_MONEY_ATTENTION_EVENT, async () => {
      await this.notify(event.store_id, 'payment_received', event.title, event.body, {
        order_id: event.order_id ?? null,
        payment_id: event.payment_id ?? null,
        payment_request_id: event.payment_request_id ?? null,
        amount: event.amount,
        reason: event.reason,
        flow_variant: 'late_payment',
        ...(event.order_id
          ? { route: `/admin/orders/sales/${event.order_id}` }
          : event.payment_request_id
            ? { route: '/admin/reservations/payment-requests' }
            : {}),
      });
    });
  }

  /** Se canceló una venta y la pasarela no devolvió, o no confirmó, su pago. */
  @OnEvent(CANCELLATION_UNRETURNED_EVENT)
  async handleCancellationUnreturned(event: CancellationUnreturnedEvent): Promise<void> {
    await this.safely(CANCELLATION_UNRETURNED_EVENT, async () => {
      const order = event.order_number ?? `#${event.order_id}`;
      await this.notify(
        event.store_id,
        'payment_received',
        event.awaiting_gateway ? 'Devolución sin confirmar' : 'Falta devolver un pago',
        event.awaiting_gateway
          ? `Se canceló el pedido ${order}, pero la pasarela todavía no confirma la devolución de ${money(event.amount)}. No lo devuelvas aún por otro medio: revísalo en la orden.`
          : event.customer_credit
            ? `Se canceló el pedido ${order} y falta devolverle al cliente ${money(event.amount)} que se habían abonado con su saldo a favor. Devuélvelo y ciérralo en la orden.`
            : `Se canceló el pedido ${order}, pero la pasarela no devolvió ${money(event.amount)}. Abre la orden para pedírselo otra vez o devolverlo por otro medio.`,
        {
          order_id: event.order_id,
          order_number: event.order_number,
          refund_id: event.refund_id,
          amount: event.amount,
          reason: event.awaiting_gateway ? 'cancellation_unconfirmed' : 'cancellation_unreturned',
          flow_variant: 'late_payment',
          route: `/admin/orders/sales/${event.order_id}`,
        },
      );
    });
  }

  @OnEvent('stock.out')
  async handleStockOut(event: {
    store_id: number;
    location_id?: number;
    product_id: number;
    variant_id?: number | null;
    product_name: string;
  }): Promise<void> {
    await this.safely('stock.out', async () => {
      if (!event.store_id) return;
      const flow = await this.flowFor(event.store_id, 'out_of_stock');
      if (!flow) return;
      let location: string | null = null;
      if (event.location_id != null) {
        const found = await this.global_prisma.inventory_locations.findFirst({
          where: { id: event.location_id, store_id: event.store_id },
          select: { name: true },
        });
        location = found?.name ?? null;
      }
      await this.notify(
        event.store_id,
        'out_of_stock',
        location ? `Producto agotado — ${location}` : 'Producto agotado',
        `${event.product_name} se quedó sin existencias${location ? ` en ${location}` : ''}.`,
        {
          product_id: event.product_id,
          variant_id: event.variant_id ?? null,
          location_id: event.location_id ?? null,
          route: `/admin/inventory/stock/${event.product_id}`,
        },
        flow,
      );
    });
  }

  @OnEvent('stock_transfer.completed')
  async handleStockTransferReceived(event: {
    transfer_id: number;
    transfer_number?: string | null;
    store_id?: number;
    from_store_id?: number;
    to_store_id?: number;
    to_location_id?: number;
  }): Promise<void> {
    await this.safely('stock_transfer.completed', async () => {
      const store_id = event.to_store_id ?? event.store_id;
      if (!store_id) return;
      const flow = await this.flowFor(store_id, 'stock_transfer_received');
      if (!flow) return;
      let location: string | null = null;
      if (event.to_location_id != null) {
        const found = await this.global_prisma.inventory_locations.findFirst({
          where: { id: event.to_location_id, store_id },
          select: { name: true },
        });
        location = found?.name ?? null;
      }
      const label = event.transfer_number ?? `#${event.transfer_id}`;
      await this.notify(
        store_id,
        'stock_transfer_received',
        'Traslado recibido',
        `El traslado ${label} llegó${location ? ` a ${location}` : ''}.`,
        {
          transfer_id: event.transfer_id,
          transfer_number: event.transfer_number ?? null,
          from_store_id: event.from_store_id ?? null,
          to_location_id: event.to_location_id ?? null,
          route: '/admin/inventory/transfers',
        },
        flow,
      );
    });
  }

  /** QUI-1452 — el destino pide de nuevo lo que faltó: le toca al origen. */
  @OnEvent('stock_transfer.resend_requested')
  handleStockTransferResendRequested(
    event: TransferShortageEvent & { quantity: number },
  ): Promise<void> {
    return this.notifyTransferShortage(
      'stock_transfer.resend_requested',
      event,
      event.from_store_id,
      'Te piden enviar lo que faltó',
      (label) =>
        `En el traslado ${label} faltaron ${event.quantity} unidad(es) y la otra tienda pide que las envíes de nuevo.`,
    );
  }

  @OnEvent('stock_transfer.resent')
  handleStockTransferResent(
    event: TransferShortageEvent & { quantity: number },
  ): Promise<void> {
    return this.notifyTransferShortage(
      'stock_transfer.resent',
      event,
      event.to_store_id,
      'Viene en camino lo que faltaba',
      (label) =>
        `Te enviaron ${event.quantity} unidad(es) que faltaban del traslado ${label}. Confírmalas cuando lleguen.`,
    );
  }

  /** A quien le cargan una pérdida que registró otra persona. */
  @OnEvent('stock_transfer.loss_declared')
  handleStockTransferLossDeclared(
    event: TransferShortageEvent & {
      loss_bearer: 'sender' | 'receiver';
      amount: number;
    },
  ): Promise<void> {
    return this.notifyTransferShortage(
      'stock_transfer.loss_declared',
      event,
      event.loss_bearer === 'sender' ? event.from_store_id : event.to_store_id,
      'Pérdida en un traslado a cargo de tu tienda',
      (label) =>
        `En el traslado ${label} se registró una pérdida de ${money(event.amount)} que asume tu tienda.`,
    );
  }

  private notifyTransferShortage(
    name: string,
    event: TransferShortageEvent,
    store_id: number | undefined,
    title: string,
    body: (label: string) => string,
  ): Promise<void> {
    return this.safely(name, async () => {
      // Quien lo registró ya lo sabe.
      if (!store_id || store_id === event.actor_store_id) return;
      const flow = await this.flowFor(store_id, 'stock_transfer_shortage');
      if (!flow) return;
      await this.notify(
        store_id,
        'stock_transfer_shortage',
        title,
        body(event.transfer_number ?? `#${event.transfer_id}`),
        {
          transfer_id: event.transfer_id,
          transfer_number: event.transfer_number ?? null,
          route: '/admin/inventory/transfers',
        },
        flow,
      );
    });
  }

  @OnEvent('purchase_order.created')
  async handlePurchaseOrderCreated(event: {
    store_id?: number | null;
    purchase_order_id: number;
    order_number?: string | null;
    supplier_name?: string | null;
    total_amount?: number | null;
    pending_approval?: boolean;
    /** Tienda con aprobación de compras: la solicitud espera a confirmar el IVA. */
    tax_unconfirmed?: boolean;
  }): Promise<void> {
    await this.safely('purchase_order.created', async () => {
      const label = event.order_number ?? `#${event.purchase_order_id}`;
      const supplier = event.supplier_name ? ` a ${event.supplier_name}` : '';
      const status = event.pending_approval
        ? ' y está pendiente de aprobación'
        : event.tax_unconfirmed
          ? ' y falta confirmar si lleva IVA para aprobarla'
          : '';
      await this.notify(
        event.store_id,
        'purchase_order_created',
        'Orden de compra creada',
        `Se creó la orden de compra ${label}${supplier} por ${money(event.total_amount)}${status}.`,
        {
          purchase_order_id: event.purchase_order_id,
          order_number: event.order_number ?? null,
          pending_approval: event.pending_approval === true,
          route: `/admin/orders/purchase-orders/${event.purchase_order_id}`,
        },
      );
    });
  }

  @OnEvent('purchase_order.received')
  async handlePurchaseOrderReceived(event: {
    store_id?: number | null;
    purchase_order_id: number;
    order_number?: string | null;
    all_items_received?: boolean;
    supplier?: { name?: string | null } | null;
  }): Promise<void> {
    await this.safely('purchase_order.received', async () => {
      const label = event.order_number ?? `#${event.purchase_order_id}`;
      const supplier = event.supplier?.name ? ` de ${event.supplier.name}` : '';
      const total = event.all_items_received === true;
      await this.notify(
        event.store_id,
        'purchase_order_received',
        total ? 'Orden de compra recibida' : 'Orden de compra recibida parcialmente',
        total
          ? `La orden de compra ${label}${supplier} se recibió completa.`
          : `La orden de compra ${label}${supplier} tuvo una recepción parcial; aún faltan productos por recibir.`,
        {
          purchase_order_id: event.purchase_order_id,
          order_number: event.order_number ?? null,
          all_items_received: total,
          route: `/admin/orders/purchase-orders/${event.purchase_order_id}`,
        },
      );
    });
  }

  @OnEvent('review.moderated')
  async handleReviewModerated(event: {
    store_id?: number | null;
    review_id: number;
    product_name?: string | null;
    new_state: string;
  }): Promise<void> {
    await this.safely('review.moderated', async () => {
      const approved = event.new_state === 'approved';
      const product = event.product_name ? ` sobre ${event.product_name}` : '';
      await this.notify(
        event.store_id,
        'review_moderated',
        approved ? 'Reseña aprobada' : 'Reseña rechazada',
        `${approved ? 'Se aprobó' : 'Se rechazó'} una reseña${product}.`,
        {
          review_id: event.review_id,
          new_state: event.new_state,
          route: `/admin/customers/reviews?review_id=${event.review_id}`,
        },
      );
    });
  }

  /**
   * R4a · Una emisión cruzó el umbral de rango bajo (≤ 10 %) o de vencimiento
   * (≤ 30 días) de su resolución. Llega DESPUÉS del commit de la numeración y
   * nunca la bloquea. Un solo aviso por (resolución, umbral): se deduplica por
   * `threshold_key` contra las notificaciones ya escritas. Reutiliza el tipo y
   * la variante del job diario (`resolution_range_low_fiscal`, `expiring`).
   */
  @OnEvent(RESOLUTION_THRESHOLD_EVENT)
  async handleResolutionThreshold(event: ResolutionThresholdNotice): Promise<void> {
    await this.safely(RESOLUTION_THRESHOLD_EVENT, async () => {
      if (!event?.store_id) return;
      const type = 'resolution_range_low_fiscal';
      const already = await this.global_prisma.notifications.findFirst({
        where: {
          store_id: event.store_id,
          type,
          data: { path: ['threshold_key'], equals: event.threshold_key },
        },
        select: { id: true },
      });
      if (already) return;

      const name = `${event.prefix ?? ''}${event.resolution_number ? ` (${event.resolution_number})` : ''}`.trim();
      const next = event.next
        ? ` Ya está cargada la siguiente (${event.next.prefix ?? ''}${event.next.resolution_number ? ` ${event.next.resolution_number}` : ''}): ` +
          'el sistema pasará a ella automáticamente.'
        : ' No hay otra resolución cargada: solicita un rango nuevo en MUISCA y regístralo en Facturación → Resoluciones.';
      const title =
        event.kind === 'low_range' ? 'Numeración por agotarse' : 'Resolución de facturación por vencer';
      const body =
        event.kind === 'low_range'
          ? `A la resolución ${name} le quedan ${event.remaining} números (${event.percent_remaining} % del rango).${next}`
          : `La resolución ${name} vence en ${Math.max(0, event.days_left)} días (${event.valid_to.slice(0, 10)}).${next}`;
      await this.notify(event.store_id, type, title, body, {
        alert_type: type,
        threshold_key: event.threshold_key,
        ...(event.kind === 'expiring' ? { flow_variant: 'expiring' } : {}),
        resolution_id: event.resolution_id,
        document_type: event.document_type,
        remaining: event.remaining,
        percent_remaining: event.percent_remaining,
        valid_to: event.valid_to,
        days_left: event.days_left,
        next_resolution_id: event.next?.resolution_id ?? null,
        route: '/admin/invoicing/resolutions',
      });
    });
  }

  @OnEvent('invoice.dian_rejected')
  async handleInvoiceDianRejected(event: {
    store_id?: number | null;
    invoice_id: number;
    invoice_number?: string | null;
    invoice_type?: string;
    reason?: string | null;
  }): Promise<void> {
    await this.safely('invoice.dian_rejected', async () => {
      const label = event.invoice_number ?? `#${event.invoice_id}`;
      const reason = event.reason ? ` Motivo: ${event.reason}` : '';
      await this.notify(
        event.store_id,
        'invoice_dian_rejected',
        'Factura rechazada por la DIAN',
        `La DIAN rechazó el documento ${label}.${reason}`,
        {
          invoice_id: event.invoice_id,
          invoice_number: event.invoice_number ?? null,
          invoice_type: event.invoice_type ?? null,
          reason: event.reason ?? null,
          route: '/admin/invoicing/invoices',
        },
      );
    });
  }

  @OnEvent('cash_register.session_opened')
  async handleCashSessionOpened(event: {
    store_id: number;
    session_id: number;
    register_name?: string | null;
    opening_amount?: number;
    user_name?: string | null;
  }): Promise<void> {
    await this.safely('cash_register.session_opened', async () => {
      const register = event.register_name ? ` ${event.register_name}` : '';
      const who = event.user_name ? ` por ${event.user_name}` : '';
      await this.notify(
        event.store_id,
        'cash_session_opened',
        'Apertura de caja',
        `Se abrió la caja${register}${who} con ${money(event.opening_amount)}.`,
        {
          session_id: event.session_id,
          opening_amount: event.opening_amount ?? 0,
          route: '/admin/cash-registers',
        },
      );
    });
  }

  @OnEvent('cash_register.closed')
  async handleCashSessionClosed(event: {
    session_id: number;
    store_id: number;
    expected_amount: number;
    actual_amount: number;
    difference: number;
    blind_close?: boolean;
  }): Promise<void> {
    await this.safely('cash_register.closed', async () => {
      const difference = Number(event.difference);
      const discrepancy = Number.isFinite(difference) && difference !== 0;
      const [closedFlow, discrepancyFlow] = await Promise.all([
        this.flowFor(event.store_id, 'cash_session_closed'),
        discrepancy ? this.flowFor(event.store_id, 'cash_session_discrepancy') : null,
      ]);
      if (!closedFlow && !discrepancyFlow) return;
      // Not exposed by GlobalPrismaService: the base client, filtered by store.
      const session = await this.global_prisma.withoutScope().cash_register_sessions.findFirst({
        where: { id: event.session_id, store_id: event.store_id },
        select: {
          register: { select: { name: true } },
          closed_by_user: { select: { first_name: true, last_name: true } },
        },
      });
      const register = session?.register?.name ? ` ${session.register.name}` : '';
      const closer = session?.closed_by_user
        ? `${session.closed_by_user.first_name ?? ''} ${session.closed_by_user.last_name ?? ''}`.trim()
        : '';
      const who = closer ? ` por ${closer}` : '';
      const route = '/admin/cash-registers';

      if (closedFlow) {
        await this.notify(
          event.store_id,
          'cash_session_closed',
          'Cierre de caja',
          `Se cerró la caja${register}${who}.`,
          { session_id: event.session_id, route },
          closedFlow,
        );
      }

      if (!discrepancyFlow) return;
      // A blind close hides the expected amount from the cashier: the bell is
      // seen by the whole team, so it only says there is a difference.
      const detail = event.blind_close
        ? 'Revisa el cierre en el panel.'
        : `${difference < 0 ? 'Faltante' : 'Sobrante'} de ${money(Math.abs(difference))} (esperado ${money(event.expected_amount)}, contado ${money(event.actual_amount)}).`;
      await this.notify(
        event.store_id,
        'cash_session_discrepancy',
        'Cierre de caja con descuadre',
        `La caja${register} se cerró con diferencia. ${detail}`,
        {
          session_id: event.session_id,
          ...(event.blind_close ? {} : { difference }),
          route,
        },
        discrepancyFlow,
      );
    });
  }

  @OnEvent('scheduled_order.rescheduled')
  async handleScheduledOrderRescheduled(event: {
    store_id: number;
    schedule_id: number;
    order_id: number;
    to_start: Date | string;
  }): Promise<void> {
    await this.safely('scheduled_order.rescheduled', async () => {
      if (!event.store_id || !event.order_id) return;
      const flow = await this.flowFor(event.store_id, 'scheduled_order_rescheduled');
      if (!flow) return;
      const order = await this.global_prisma.orders.findFirst({
        where: { id: event.order_id, store_id: event.store_id },
        select: { order_number: true, stores: { select: { timezone: true } } },
      });
      const label = order?.order_number ? `#${order.order_number}` : `#${event.order_id}`;
      const start = new Date(event.to_start);
      const when = Number.isNaN(start.getTime())
        ? ''
        : (() => {
            const tz = resolveTimezoneCascade(order?.stores?.timezone ?? null, null);
            return ` para el ${formatStoreDate(start, tz)} a las ${formatStoreTime(start, tz)}`;
          })();
      await this.notify(
        event.store_id,
        'scheduled_order_rescheduled',
        'Pedido programado reprogramado',
        `El pedido programado ${label} se reprogramó${when}.`,
        {
          order_id: event.order_id,
          schedule_id: event.schedule_id,
          to_start: Number.isNaN(start.getTime()) ? null : start.toISOString(),
          route: '/admin/scheduled-orders',
        },
        flow,
      );
    });
  }

  /** Every fire (and every remake that spends supplies) sends a ticket to the kitchen. */
  @OnEvent('kitchen.fired')
  async handleKitchenFired(event: {
    store_id?: number | null;
    order_id: number;
    kitchen_ticket_id?: number;
  }): Promise<void> {
    await this.safely('kitchen.fired', async () => {
      if (!event.store_id || !event.order_id) return;
      const flow = await this.flowFor(event.store_id, 'kitchen_ticket_fired');
      if (!flow) return;
      const order = await this.global_prisma.orders.findFirst({
        where: { id: event.order_id, store_id: event.store_id },
        select: { order_number: true },
      });
      const label = order?.order_number ? `#${order.order_number}` : `#${event.order_id}`;
      await this.notify(
        event.store_id,
        'kitchen_ticket_fired',
        'Nueva comanda en cocina',
        `Llegó a cocina una comanda del pedido ${label}.`,
        {
          order_id: event.order_id,
          kitchen_ticket_id: event.kitchen_ticket_id ?? null,
          route: '/admin/restaurant-ops/kds',
        },
        flow,
      );
    });
  }

  @OnEvent('payroll.calculated')
  async handlePayrollCalculated(event: { payroll_run_id: number; store_id?: number }): Promise<void> {
    await this.notifyPayroll(event, 'calculated');
  }

  @OnEvent('payroll.approved')
  async handlePayrollApproved(event: { payroll_run_id: number; store_id?: number }): Promise<void> {
    await this.notifyPayroll(event, 'approved');
  }

  private async notifyPayroll(
    event: { payroll_run_id: number; store_id?: number },
    stage: 'calculated' | 'approved',
  ): Promise<void> {
    await this.safely(`payroll.${stage}`, async () => {
      // With the store in the event, the flow is read first: off, the run is never looked up.
      if (event.store_id && !(await this.flowFor(event.store_id, 'payroll_pending'))) return;
      const run = await this.global_prisma.payroll_runs.findFirst({
        where: { id: event.payroll_run_id },
        select: { store_id: true, payroll_number: true },
      });
      const store_id = event.store_id ?? run?.store_id;
      if (!store_id) return;
      const label = run?.payroll_number ?? `#${event.payroll_run_id}`;
      const pending = stage === 'calculated' ? 'aprobar' : 'pagar';
      await this.notify(
        store_id,
        'payroll_pending',
        stage === 'calculated' ? 'Nómina pendiente de aprobar' : 'Nómina pendiente de pago',
        stage === 'calculated'
          ? `La nómina ${label} quedó calculada y está pendiente de aprobar.`
          : `La nómina ${label} quedó aprobada y está pendiente de pago.`,
        {
          payroll_run_id: event.payroll_run_id,
          stage,
          pending_action: pending,
          route: '/admin/payroll/runs',
        },
      );
    });
  }

  @OnEvent('subscription.state.changed')
  async handleSubscriptionStateChanged(event: {
    storeId: number;
    fromState?: string;
    toState: string;
    reason?: string;
  }): Promise<void> {
    if (event?.toState === 'active' && REACTIVATED_FROM.includes(event.fromState ?? '')) {
      await this.safely('subscription.state.changed', () =>
        this.notify(
          event.storeId,
          'subscription_reactivated',
          'Tienda reactivada',
          'La suscripción a Vendix volvió a quedar activa y la tienda opera con normalidad.',
          {
            flow_variant: 'store_active',
            from_state: event.fromState ?? null,
            reason: event.reason ?? null,
            route: '/admin/subscription',
          },
        ),
      );
      return;
    }
    if (event?.toState !== 'blocked') return;
    await this.safely('subscription.state.changed', async () => {
      await this.notify(
        event.storeId,
        'subscription_blocked',
        'Tienda bloqueada',
        'La suscripción a Vendix se bloqueó por falta de pago y la tienda dejó de operar. Regulariza el pago para reactivarla.',
        {
          from_state: event.fromState ?? null,
          reason: event.reason ?? null,
          route: '/admin/subscription',
        },
      );
    });
  }

  @OnEvent('subscription.promotional.applied')
  async handleSubscriptionPromoApplied(event: {
    storeId: number;
    promoPlanId: number;
  }): Promise<void> {
    await this.safely('subscription.promotional.applied', async () => {
      const plan = await this.global_prisma.subscription_plans.findFirst({
        where: { id: event.promoPlanId },
        select: { name: true },
      });
      await this.notify(
        event.storeId,
        'subscription_promo_applied',
        'Promoción aplicada a la suscripción',
        `Se aplicó la promoción${plan?.name ? ` ${plan.name}` : ''} a la suscripción de tu tienda.`,
        { promo_plan_id: event.promoPlanId, route: '/admin/subscription' },
      );
    });
  }

  @OnEvent('ai_pool.threshold_reached')
  async handleAiBalanceLow(event: {
    store_id: number;
    threshold: 80 | 100;
    tokens_used: number;
    tokens_cap: number;
    resets_at?: string | null;
  }): Promise<void> {
    await this.safely('ai_pool.threshold_reached', async () => {
      const spent = event.threshold >= 100;
      await this.notify(
        event.store_id,
        'ai_balance_low',
        spent ? 'Saldo de IA agotado' : 'Saldo de IA bajo',
        spent
          ? 'Consumiste el 100 % del saldo de IA de tu plan en este periodo. La IA queda en pausa hasta que se renueve o recargues saldo.'
          : 'Consumiste el 80 % del saldo de IA de tu plan en este periodo.',
        {
          threshold: event.threshold,
          tokens_used: event.tokens_used,
          tokens_cap: event.tokens_cap,
          resets_at: event.resets_at ?? null,
          route: '/admin/subscription',
        },
      );
    });
  }

  @OnEvent('agent_voice.threshold_reached')
  async handleVoiceQuotaWarning(event: {
    store_id: number;
    threshold: 80;
    used_seconds: number;
    cap_seconds: number;
    period: string;
  }): Promise<void> {
    await this.safely('agent_voice.threshold_reached', async () => {
      const usedMinutes = Math.round(event.used_seconds / 60);
      const capMinutes = Math.round(event.cap_seconds / 60);
      // Own flow (`ai_voice_quota_low`, on by default): the AI balance flow
      // that shares this type starts off and would silence the warning.
      await this.notifications.createForStoreAdmins(
        event.store_id,
        'ai_balance_low',
        'Cupo mensual de voz al 80 %',
        `Tu tienda lleva ${usedMinutes} de ${capMinutes} minutos de voz incluidos este mes. Al llegar al tope, Vex y Vexi siguen respondiendo por escrito y puedes usar la voz de tu equipo.`,
        {
          flow_variant: 'voice_quota',
          threshold: event.threshold,
          used_seconds: event.used_seconds,
          cap_seconds: event.cap_seconds,
          used_minutes: usedMinutes,
          cap_minutes: capMinutes,
          period: event.period,
          route: '/admin/settings/ai-agents',
        },
      );
    });
  }
}

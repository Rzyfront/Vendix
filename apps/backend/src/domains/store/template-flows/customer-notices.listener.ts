import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { EmailBrandingService } from '../../../email/services/email-branding.service';
import { CustomerNoticeEmailService, type CustomerNotice } from './customer-notice-email.service';
import type { TemplateContextRefs, TemplateRecipient } from './template-flows.types';
import { NotificationFlowPolicyService } from '../notifications/flows/notification-flow-policy.service';
import { getNotificationFlow } from '../notifications/flows/notification-flow-catalog';
import {
  formatStoreDate,
  formatStoreTime,
  resolveTimezoneCascade,
} from '../../../common/utils/store-timezone.util';
import type { AutoDeliveryTrigger } from '../kitchen-fire/auto-delivery.util';
import { formatMoney } from '../documents/templates/template-tokens';

const CLAIM_TTL_SECONDS = 60 * 24 * 60 * 60;
/**
 * «Es tu turno» once per entry within this window: a turn reassigned to the
 * same person does not repeat the (paid) WhatsApp, while an entry served
 * again later still gets its notice.
 */
const QUEUE_TURN_CLAIM_TTL_SECONDS = 10 * 60;
const LOCAL_CLAIMS_MAX = 10_000;

interface StoreEvent {
  store_id?: number;
}
interface CustomerEvent extends StoreEvent {
  customer_id?: number | null;
}

const NOTICE_FLOW = {
  payment_failed: 'customer_payment_failed',
  order_processing: 'order_processing',
  order_ready: 'order_ready_for_pickup',
  scheduled_order_rescheduled: 'scheduled_order_rescheduled_customer',
  review: 'review_request',
  booking_created: 'booking_created_customer',
  booking_confirmed: 'booking_confirmed_customer',
  booking_rescheduled: 'booking_rescheduled_customer',
  booking_reminder: 'booking_reminder_customer',
  booking_cancelled: 'booking_cancelled_customer',
  booking_deposit_paid: 'booking_deposit_paid_customer',
  booking_started: 'booking_started_customer',
  booking_completed: 'booking_completed_customer',
  booking_no_show: 'booking_no_show_customer',
  installment_overdue: 'credit_installment_overdue_customer',
  installment_paid: 'credit_payment_received_customer',
  credit_completed: 'credit_completed_customer',
  layaway_payment: 'layaway_payment_received_customer',
  layaway_completed: 'layaway_completed_customer',
  layaway_cancelled: 'layaway_cancelled_customer',
  layaway_reminder: 'layaway_payment_reminder_customer',
  layaway_overdue: 'layaway_overdue_customer',
  membership_expiring: 'membership_expiring_customer',
  membership_expired: 'membership_expired_customer',
  queue_assigned: 'queue_turn_assigned',
  queue_your_turn: 'queue_your_turn',
  invoice_data: 'invoice_data_request_customer',
} as const;

const money = (value: unknown): string => {
  const amount = Number(value);
  return Number.isFinite(amount) ? `$ ${new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 }).format(amount)}` : '';
};

/** `2027-03-05` or an ISO date to `05/03/2027` (date part only, no timezone shift). */
const day = (value: unknown): string => {
  const iso = value instanceof Date ? value.toISOString() : String(value ?? '');
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
};

/** The booking has not started yet: the customer is still expected. */
const BOOKING_AHEAD_STATES: readonly string[] = ['pending', 'confirmed'];

const fullName = (first?: string | null, last?: string | null): string | null =>
  [first, last].filter((part) => part && part.trim()).join(' ') || null;

/**
 * QUI-1196 · Emitters of the new customer notices (S8.2). Every flow starts
 * off for every store, so nothing changes until a store turns one on. Each
 * handler turns an event of the system into a notice and hands it to
 * `CustomerNoticeEmailService.notify`, the single way out (flow gate, store
 * templates, WhatsApp, default email).
 *
 * Listeners run without request context: reads go through the global Prisma
 * client with an explicit `store_id`. A notice goes out once per case (Redis
 * `SET NX`, in-process fallback), and a handler never throws. A flow the store
 * has off is checked first: no read, no claim (so turning it on later still
 * notifies the next case).
 */
@Injectable()
export class CustomerNoticesListener {
  private readonly logger = new Logger(CustomerNoticesListener.name);
  private readonly localClaims = new Set<string>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly notices: CustomerNoticeEmailService,
    private readonly branding: EmailBrandingService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly flowPolicy: NotificationFlowPolicyService,
  ) {}

  // ── Orders and payments ───────────────────────────────────────────────

  @OnEvent('payment.failed', { async: true })
  async onPaymentFailed(event: CustomerEvent & { order_id: number; order_number: string; payment_id: number; amount: number; reason?: string;
    /** QUI-1287: parte en línea de un abono a crédito; `expired` si venció sin pagarse. */
    credit_online_leg?: boolean; expired?: boolean }) {
    await this.guard('payment.failed', async () => {
      if (!event.store_id || !event.customer_id) return;
      if (await this.flowOff(event.store_id, NOTICE_FLOW.payment_failed)) return;
      if (!(await this.claim(`payment_failed:${event.store_id}:${event.payment_id}`))) return;
      await this.notify(event.store_id, NOTICE_FLOW.payment_failed, { customer_id: event.customer_id }, {
        order_id: event.order_id,
        customer_id: event.customer_id,
      }, {
        title: event.expired ? 'Tu pago en línea venció' : 'No pudimos procesar tu pago',
        lines: [
          event.credit_online_leg
            ? `El pago en línea de ${money(event.amount)} de tu pedido ${event.order_number} ${event.expired ? 'venció sin confirmarse' : 'no se pudo completar'}. Si hiciste otros abonos, siguen registrados.`
            : `El pago de tu pedido ${event.order_number} no se pudo completar.`,
          'Puedes intentarlo de nuevo con otro medio de pago o comunicarte con la tienda.',
        ],
      });
    });
  }

  @OnEvent('order.status_changed', { async: true })
  async onOrderStatusChanged(event: StoreEvent & { order_id: number; order_number?: string; old_state?: string; new_state?: string;
    /** QUI-1458: «Entregas automáticas» la dio por entregada, y con qué aviso. */
    auto_delivery?: AutoDeliveryTrigger }) {
    await this.guard('order.status_changed', async () => {
      if (!event.store_id || !event.order_id || event.old_state === event.new_state) return;
      if (!['processing', 'shipped', 'delivered', 'finished'].includes(event.new_state ?? '')) return;
      const autoDelivered = event.new_state === 'delivered' && event.auto_delivery != null;
      const flow_key =
        event.new_state === 'processing'
          ? NOTICE_FLOW.order_processing
          : event.new_state === 'shipped'
            ? NOTICE_FLOW.order_ready
            : NOTICE_FLOW.review;
      // An automatic delivery of a pickup order swaps the notice below, so its
      // own flow is checked once the order is known.
      if (!autoDelivered && (await this.flowOff(event.store_id, flow_key))) return;
      const order = await this.prisma.orders.findFirst({
        where: { id: event.order_id, store_id: event.store_id },
        select: {
          id: true,
          order_number: true,
          customer_id: true,
          contact_email: true,
          delivery_type: true,
          shipping_method: { select: { type: true } },
        },
      });
      // A guest order has no account but its contact email: the order
      // templates (`template-flow-triggers.listener.ts`) already write there,
      // and «Listo para recoger» replaces «Pedido enviado» for it too.
      if (!order || (!order.customer_id && !order.contact_email?.trim())) return;
      const context = { order_id: order.id, customer_id: order.customer_id };
      const recipient = { customer_id: order.customer_id, email: order.contact_email };
      const isPickup = order.delivery_type === 'pickup' || order.shipping_method?.type === 'pickup';

      if (autoDelivered && isPickup) {
        // QUI-1458: the food is still at the counter. Only the kitchen's «Listo»
        // means it can be picked up; the review waits for the order to finish.
        if (event.auto_delivery !== 'ready') return;
        if (await this.flowOff(event.store_id, NOTICE_FLOW.order_ready)) return;
        await this.notifyReadyForPickup(event.store_id, order, recipient, context);
        return;
      }
      if (autoDelivered && (await this.flowOff(event.store_id, flow_key))) return;

      if (event.new_state === 'processing') {
        if (!(await this.claim(`order_processing:${event.store_id}:${order.id}`))) return;
        await this.notify(event.store_id, NOTICE_FLOW.order_processing, recipient, context, {
          title: 'Estamos preparando tu pedido',
          lines: [`Tu pedido ${order.order_number} ya está en preparación.`, 'Te avisaremos cuando avance.'],
        });
      } else if (event.new_state === 'shipped') {
        // There is no «ready» state: a pickup order that reaches `shipped` is
        // the hand-off the team marks as «Listo para recoger».
        if (!isPickup) return;
        await this.notifyReadyForPickup(event.store_id, order, recipient, context);
      } else {
        await this.requestOrderReview(event.store_id, order, recipient, context);
      }
    });
  }

  /** Once per order. */
  private async notifyReadyForPickup(
    storeId: number,
    order: { id: number; order_number: string },
    recipient: TemplateRecipient,
    context: TemplateContextRefs,
  ) {
    if (!(await this.claim(`order_ready:${storeId}:${order.id}`))) return;
    await this.notify(storeId, NOTICE_FLOW.order_ready, recipient, context, {
      title: 'Tu pedido está listo para recoger',
      lines: [`Tu pedido ${order.order_number} ya está listo.`, 'Puedes pasar por la tienda a recogerlo.'],
    });
  }

  /** The team moved the delivery of a scheduled order: once per order and new start. */
  @OnEvent('scheduled_order.rescheduled', { async: true })
  async onScheduledOrderRescheduled(event: StoreEvent & { order_id: number; schedule_id: number; to_start: Date | string }) {
    await this.guard('scheduled_order.rescheduled', async () => {
      if (!event.store_id || !event.order_id) return;
      const flow_key = NOTICE_FLOW.scheduled_order_rescheduled;
      if (await this.flowOff(event.store_id, flow_key)) return;
      const start = new Date(event.to_start);
      if (Number.isNaN(start.getTime())) return;
      const order = await this.prisma.orders.findFirst({
        where: { id: event.order_id, store_id: event.store_id },
        select: { id: true, order_number: true, customer_id: true, stores: { select: { timezone: true } } },
      });
      if (!order?.customer_id) return;
      if (!(await this.claim(`scheduled_order_rescheduled:${event.store_id}:${order.id}:${start.toISOString()}`))) return;
      const tz = resolveTimezoneCascade(order.stores?.timezone ?? null, null);
      await this.notify(event.store_id, flow_key, { customer_id: order.customer_id }, { order_id: order.id, customer_id: order.customer_id }, {
        title: 'Cambiamos la entrega de tu pedido',
        lines: [
          `La entrega de tu pedido ${order.order_number} quedó para el ${formatStoreDate(start, tz)} a las ${formatStoreTime(start, tz)}.`,
          'Si tienes alguna duda, comunícate con la tienda.',
        ],
      });
    });
  }

  /** Once per order; needs the public order page (`/pedido/:token`), where the customer reviews. */
  private async requestOrderReview(
    storeId: number,
    order: { id: number; order_number: string },
    recipient: TemplateRecipient,
    context: TemplateContextRefs,
  ) {
    const [request, base] = await Promise.all([
      this.prisma.withoutScope().invoice_data_requests.findFirst({
        where: { order_id: order.id, store_id: storeId },
        orderBy: { id: 'desc' },
        select: { token: true },
      }),
      this.branding.getStoreEcommerceUrl(storeId),
    ]);
    if (!request?.token || !base) return;
    if (!(await this.claim(`review_request:${storeId}:order:${order.id}`))) return;
    const url = `${base}/pedido/${request.token}`;
    await this.notify(storeId, NOTICE_FLOW.review, recipient, { ...context, extra: { review: { url } } }, {
      title: '¿Cómo fue tu experiencia?',
      lines: [`Tu pedido ${order.order_number} ya fue entregado.`, 'Cuéntanos qué te pareció, nos ayuda a mejorar.'],
      button: { label: 'Dejar mi opinión', url },
    });
  }

  // ── Bookings ──────────────────────────────────────────────────────────

  @OnEvent('booking.confirmed', { async: true })
  async onBookingConfirmed(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(event, 'booking.confirmed', NOTICE_FLOW.booking_confirmed, `booking_confirmed:${event.booking_id}`, (b) => ({
      title: 'Tu reserva está confirmada',
      lines: [`Tu reserva ${b.number} de ${b.service} quedó confirmada.`, `Te esperamos el ${b.date} a las ${b.time}.`],
    }));
  }

  /**
   * A booking born confirmed (sold in the POS, or created confirmed in the
   * panel) never emits `booking.confirmed`. Same claim as that event, so a
   * booking is confirmed to the customer once. A booking born pending gets
   * «Reserva recibida» instead: each booking gets one of the two at birth.
   */
  @OnEvent('booking.created', { async: true })
  async onBookingCreated(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(
      event,
      'booking.created',
      NOTICE_FLOW.booking_created,
      `booking_created:${event.booking_id}`,
      (b) => ({
        title: 'Recibimos tu reserva',
        lines: [
          `Tu reserva ${b.number} de ${b.service} para el ${b.date} a las ${b.time} quedó registrada.`,
          'Te avisaremos cuando quede confirmada.',
        ],
      }),
      'pending',
    );
    await this.bookingNotice(
      event,
      'booking.created',
      NOTICE_FLOW.booking_confirmed,
      `booking_confirmed:${event.booking_id}`,
      (b) => ({
        title: 'Tu reserva está confirmada',
        lines: [`Tu reserva ${b.number} de ${b.service} quedó confirmada.`, `Te esperamos el ${b.date} a las ${b.time}.`],
      }),
      'confirmed',
    );
  }

  /**
   * The online deposit of a pending booking was paid and confirmed it
   * (`pending` → `confirmed` without `booking.confirmed`): «Reserva confirmada»
   * keeps the promise of «Reserva recibida». Same claim as the other
   * confirmations, so it goes out once per booking.
   */
  @OnEvent('booking.deposit_paid', { async: true })
  async onBookingDepositPaid(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(
      event,
      'booking.deposit_paid',
      NOTICE_FLOW.booking_confirmed,
      `booking_confirmed:${event.booking_id}`,
      (b) => ({
        title: 'Tu reserva está confirmada',
        lines: [`Tu reserva ${b.number} de ${b.service} quedó confirmada.`, `Te esperamos el ${b.date} a las ${b.time}.`],
      }),
      'confirmed',
    );
  }

  /**
   * The date or time of the booking changed. A request the store approved
   * already sends «Reprogramación aprobada» (`via_request`), so it is skipped.
   * Once per booking and new slot.
   */
  @OnEvent('booking.rescheduled', { async: true })
  async onBookingRescheduled(event: StoreEvent & { booking_id: number; new_date?: string; new_start_time?: string; via_request?: boolean }) {
    if (event.via_request) return;
    await this.bookingNotice(
      event,
      'booking.rescheduled',
      NOTICE_FLOW.booking_rescheduled,
      `booking_rescheduled:${event.booking_id}:${event.new_date ?? ''}:${event.new_start_time ?? ''}`,
      (b) => ({
        title: 'Tu reserva cambió de fecha',
        lines: [`Tu reserva ${b.number} de ${b.service} quedó para el ${b.date} a las ${b.time}.`, 'Si no puedes asistir, comunícate con la tienda.'],
      }),
    );
  }

  @OnEvent('booking.cancelled', { async: true })
  async onBookingCancelled(event: StoreEvent & { booking_id: number }) {
    await this.cancelledNotice(event, 'booking.cancelled');
  }

  @OnEvent('booking.auto_cancelled', { async: true })
  async onBookingAutoCancelled(event: StoreEvent & { booking_id: number }) {
    await this.cancelledNotice(event, 'booking.auto_cancelled');
  }

  private cancelledNotice(event: StoreEvent & { booking_id: number }, name: string) {
    return this.bookingNotice(event, name, NOTICE_FLOW.booking_cancelled, `booking_cancelled:${event.booking_id}`, (b) => ({
      title: 'Tu reserva fue cancelada',
      lines: [`Tu reserva ${b.number} de ${b.service} del ${b.date} a las ${b.time} fue cancelada.`, 'Si quieres, puedes hacer una nueva reserva.'],
    }));
  }

  @OnEvent('booking.reminder', { async: true })
  async onBookingReminder(event: StoreEvent & { booking_id: number; channels?: string[]; time_before?: string }) {
    // A rule that only sends push does not write to the customer.
    if (Array.isArray(event.channels) && !event.channels.some((channel) => channel === 'email' || channel === 'whatsapp')) return;
    await this.bookingNotice(event, 'booking.reminder', NOTICE_FLOW.booking_reminder, `booking_reminder:${event.booking_id}:${event.time_before ?? ''}`, (b) => ({
      title: 'Recordatorio de tu reserva',
      lines: [`Tu reserva ${b.number} de ${b.service} es el ${b.date} a las ${b.time}.`, 'Te esperamos.'],
    }));
  }

  @OnEvent('booking.started', { async: true })
  async onBookingStarted(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(event, 'booking.started', NOTICE_FLOW.booking_started, `booking_started:${event.booking_id}`, (b) => ({
      title: 'Comenzó tu atención',
      lines: [`Ya empezamos con tu reserva ${b.number} de ${b.service} de las ${b.time}.`, 'Gracias por elegirnos.'],
    }));
  }

  @OnEvent('booking.completed', { async: true })
  async onBookingCompleted(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(event, 'booking.completed', NOTICE_FLOW.booking_completed, `booking_completed:${event.booking_id}`, (b) => ({
      title: 'Gracias por tu visita',
      lines: [`Tu reserva ${b.number} de ${b.service} del ${b.date} a las ${b.time} quedó finalizada.`, 'Esperamos verte pronto.'],
    }));
  }

  @OnEvent('booking.no_show', { async: true })
  async onBookingNoShow(event: StoreEvent & { booking_id: number }) {
    await this.bookingNotice(event, 'booking.no_show', NOTICE_FLOW.booking_no_show, `booking_no_show:${event.booking_id}`, (b) => ({
      title: 'No pudimos atenderte',
      lines: [
        `Registramos que no asististe a tu reserva ${b.number} de ${b.service} del ${b.date} a las ${b.time}.`,
        'Si quieres, puedes hacer una nueva reserva o comunicarte con la tienda.',
      ],
    }));
  }

  /**
   * A booking deposit was received (panel, POS or online payment). The
   * deposit service announces each received deposit once, after its commit;
   * a deposit of a station session without a booking is not a booking notice.
   * Once per deposit.
   */
  @OnEvent('service_deposit.received', { async: true })
  async onServiceDepositReceived(
    event: StoreEvent & { deposit_id: number; booking_id?: number | null; amount: number; origin?: string },
  ) {
    // A prepaid booking cancelled late or missed: its order payment becomes a deposit, no new money.
    if (!event.booking_id || !event.deposit_id || event.origin === 'prepay_reclassification') return;
    await this.bookingNotice(
      { store_id: event.store_id, booking_id: event.booking_id },
      'service_deposit.received',
      NOTICE_FLOW.booking_deposit_paid,
      `booking_deposit_paid:${event.deposit_id}`,
      (b) => ({
        title: 'Recibimos tu anticipo',
        lines: [
          `Registramos tu anticipo de ${formatMoney(Number(event.amount), b.currency)} para la reserva ${b.number} de ${b.service}.`,
          // A deposit taken when the attention starts (station session) reaches a customer already there.
          ...(BOOKING_AHEAD_STATES.includes(b.status) ? [`Te esperamos el ${b.date} a las ${b.time}.`] : []),
        ],
      }),
      undefined,
      (b) => ({ deposit: { amount: formatMoney(Number(event.amount), b.currency) } }),
    );
  }

  private async bookingNotice(
    event: StoreEvent & { booking_id: number },
    name: string,
    flow_key: string,
    claimKey: string,
    build: (booking: BookingNoticeData) => CustomerNotice,
    /** Only a booking in this status is notified. */
    status?: string,
    /** Values of the flow's own template variables (`extra_variables`). */
    extra?: (booking: BookingNoticeData) => TemplateContextRefs['extra'],
  ) {
    await this.guard(name, async () => {
      if (!event.store_id || !event.booking_id) return;
      if (await this.flowOff(event.store_id, flow_key)) return;
      const booking = await this.prisma.bookings.findFirst({
        where: { id: event.booking_id, store_id: event.store_id },
        select: {
          id: true,
          booking_number: true,
          status: true,
          date: true,
          start_time: true,
          customer_id: true,
          customer: { select: { email: true, phone: true, first_name: true, last_name: true } },
          product: { select: { name: true } },
          store: { select: { store_settings: { select: { settings: true } } } },
        },
      });
      if (!booking?.customer_id) return;
      if (status && booking.status !== status) return;
      if (!(await this.claim(claimKey))) return;
      const settings = booking.store?.store_settings?.settings as { general?: { currency?: string } } | null | undefined;
      const data: BookingNoticeData = {
        number: booking.booking_number,
        service: booking.product?.name ?? 'tu servicio',
        date: day(booking.date),
        time: booking.start_time,
        status: booking.status,
        currency: settings?.general?.currency || 'COP',
      };
      await this.notify(
        event.store_id,
        flow_key,
        {
          customer_id: booking.customer_id,
          email: booking.customer?.email,
          phone: booking.customer?.phone,
          name: fullName(booking.customer?.first_name, booking.customer?.last_name),
        },
        { booking_id: booking.id, customer_id: booking.customer_id, ...(extra ? { extra: extra(data) } : {}) },
        build(data),
      );
    });
  }

  // ── Credit ────────────────────────────────────────────────────────────

  @OnEvent('installment.overdue', { async: true })
  async onInstallmentOverdue(
    event: CustomerEvent & {
      credit_id?: number;
      credit_number: string;
      installment_id: number;
      installment_number: number;
      amount: number;
      due_date: unknown;
      order_id?: number;
      /** Set by the overdue job: the message goes only when its claim was taken. */
      audiences?: { staff: boolean; customer: boolean };
    },
  ) {
    await this.guard('installment.overdue', async () => {
      if (!event.store_id || !event.customer_id) return;
      if (event.audiences && !event.audiences.customer) return;
      if (await this.flowOff(event.store_id, NOTICE_FLOW.installment_overdue)) return;
      if (!(await this.claim(`installment_overdue:${event.store_id}:${event.installment_id}`))) return;
      await this.notify(event.store_id, NOTICE_FLOW.installment_overdue, { customer_id: event.customer_id }, {
        order_id: event.order_id ?? null,
        customer_id: event.customer_id,
      }, {
        title: 'Tienes una cuota vencida',
        lines: [
          `La cuota ${event.installment_number} de tu crédito ${event.credit_number} venció el ${day(event.due_date)}.`,
          `Valor de la cuota: ${money(event.amount)}.`,
          'Comunícate con la tienda para ponerte al día.',
        ],
      });
    });
  }

  @OnEvent('installment_payment.received', { async: true })
  async onInstallmentPaid(
    event: CustomerEvent & { credit_id?: number; credit_number: string; installment_id?: number; installment_number?: number; payment_id: number; amount: number; order_id?: number;
      /** QUI-1287: abono combinado: el total en su primer pago y `null` en los demás. */
      customer_notice_amount?: number | null },
  ) {
    await this.guard('installment_payment.received', async () => {
      if (event.customer_notice_amount === null) return;
      if (!event.store_id || !event.customer_id) return;
      if (await this.flowOff(event.store_id, NOTICE_FLOW.installment_paid)) return;
      if (!(await this.claim(`installment_paid:${event.store_id}:${event.payment_id}`))) return;
      await this.notify(event.store_id, NOTICE_FLOW.installment_paid, { customer_id: event.customer_id }, {
        order_id: event.order_id ?? null,
        customer_id: event.customer_id,
      }, {
        title: 'Recibimos tu pago',
        lines: [`Registramos tu pago de ${money(event.customer_notice_amount ?? event.amount)} a tu crédito ${event.credit_number}.`, 'Gracias por tu pago.'],
      });
    });
  }

  @OnEvent('credit.completed', { async: true })
  async onCreditCompleted(event: CustomerEvent & { credit_id: number; credit_number: string; order_id?: number }) {
    await this.guard('credit.completed', async () => {
      if (!event.store_id || !event.customer_id) return;
      if (await this.flowOff(event.store_id, NOTICE_FLOW.credit_completed)) return;
      if (!(await this.claim(`credit_completed:${event.store_id}:${event.credit_id}`))) return;
      await this.notify(event.store_id, NOTICE_FLOW.credit_completed, { customer_id: event.customer_id }, {
        order_id: event.order_id ?? null,
        customer_id: event.customer_id,
      }, {
        title: 'Terminaste de pagar tu crédito',
        lines: [`Tu crédito ${event.credit_number} quedó pagado en su totalidad.`, 'Gracias por tu confianza.'],
      });
    });
  }

  // ── Layaway ───────────────────────────────────────────────────────────

  @OnEvent('layaway.payment_received', { async: true })
  async onLayawayPaymentReceived(event: LayawayEvent & { payment_id: number; amount: number }) {
    await this.layawayNotice(event, 'layaway.payment_received', NOTICE_FLOW.layaway_payment, `layaway_payment:${event.payment_id}`, {
      title: 'Recibimos tu abono',
      lines: [`Registramos tu abono de ${money(event.amount)} a tu plan separado ${event.plan_number}.`, 'Gracias por tu pago.'],
    });
  }

  @OnEvent('layaway.completed', { async: true })
  async onLayawayCompleted(event: LayawayEvent) {
    await this.layawayNotice(event, 'layaway.completed', NOTICE_FLOW.layaway_completed, `layaway_completed:${event.plan_id}`, {
      title: 'Tu plan separado está completo',
      lines: [`Terminaste de pagar tu plan separado ${event.plan_number}.`, 'Ya puedes recoger tu compra en la tienda.'],
    });
  }

  @OnEvent('layaway.cancelled', { async: true })
  async onLayawayCancelled(event: LayawayEvent & { refund_amount?: unknown }) {
    const refund = Number(event.refund_amount);
    await this.layawayNotice(event, 'layaway.cancelled', NOTICE_FLOW.layaway_cancelled, `layaway_cancelled:${event.plan_id}`, {
      title: 'Tu plan separado fue cancelado',
      lines: [
        `Se canceló tu plan separado ${event.plan_number}.`,
        ...(refund > 0 ? [`Valor a devolverte: ${money(refund)}.`] : []),
      ],
    });
  }

  @OnEvent('layaway.payment_reminder', { async: true })
  async onLayawayReminder(event: LayawayEvent & { due_date?: unknown; amount?: number }) {
    await this.layawayNotice(event, 'layaway.payment_reminder', NOTICE_FLOW.layaway_reminder, `layaway_reminder:${event.plan_id}:${day(event.due_date)}`, {
      title: 'Se acerca la fecha de tu cuota',
      lines: [`Tu cuota de ${money(event.amount)} del plan separado ${event.plan_number} vence el ${day(event.due_date)}.`, 'Puedes abonar en la tienda.'],
    });
  }

  @OnEvent('layaway.overdue', { async: true })
  async onLayawayOverdue(event: LayawayEvent & { overdue_count?: number }) {
    await this.layawayNotice(event, 'layaway.overdue', NOTICE_FLOW.layaway_overdue, `layaway_overdue:${event.plan_id}:${event.overdue_count ?? ''}`, {
      title: 'Tu plan separado tiene cuotas vencidas',
      lines: [`Tu plan separado ${event.plan_number} tiene cuotas sin pagar.`, 'Comunícate con la tienda para ponerte al día.'],
    });
  }

  private async layawayNotice(event: LayawayEvent, name: string, flow_key: string, claimKey: string, notice: CustomerNotice) {
    await this.guard(name, async () => {
      if (!event.store_id || !event.customer_id) return;
      if (await this.flowOff(event.store_id, flow_key)) return;
      if (!(await this.claim(claimKey))) return;
      await this.notify(event.store_id, flow_key, { customer_id: event.customer_id }, { customer_id: event.customer_id }, notice);
    });
  }

  // ── Memberships (the daily job emits these when the flow is on) ───────

  @OnEvent('membership.customer_expiring', { async: true })
  async onMembershipExpiring(event: MembershipEvent) {
    await this.membershipNotice(event, 'membership.customer_expiring', NOTICE_FLOW.membership_expiring, {
      title: 'Tu membresía está por vencer',
      lines: [`Tu membresía vence el ${day(event.period_end)}.`, 'Renuévala en la tienda para no perder tu acceso.'],
    });
  }

  @OnEvent('membership.customer_expired', { async: true })
  async onMembershipExpired(event: MembershipEvent) {
    await this.membershipNotice(event, 'membership.customer_expired', NOTICE_FLOW.membership_expired, {
      title: 'Tu membresía venció',
      lines: [`Tu membresía venció el ${day(event.period_end)}.`, 'Renuévala en la tienda cuando quieras volver.'],
    });
  }

  /** Once per membership and period: a renewal moves `period_end`, so the next cycle notifies again. */
  private async membershipNotice(event: MembershipEvent, name: string, flow_key: string, notice: CustomerNotice) {
    await this.guard(name, async () => {
      if (!event.store_id || !event.customer_id || !event.membership_id) return;
      if (await this.flowOff(event.store_id, flow_key)) return;
      const period = event.period_end ? String(event.period_end) : 'none';
      if (!(await this.claim(`${flow_key}:${event.store_id}:${event.membership_id}:${period}`))) return;
      await this.notify(event.store_id, flow_key, { customer_id: event.customer_id }, { customer_id: event.customer_id }, notice);
    });
  }

  // ── Queue ─────────────────────────────────────────────────────────────

  @OnEvent('queue.entry_added', { async: true })
  async onQueueEntryAdded(event: StoreEvent & { entry_id: number; position?: number }) {
    await this.queueNotice(event, 'queue.entry_added', NOTICE_FLOW.queue_assigned, (entry) => ({
      title: 'Ya tienes tu turno',
      lines: [`Te registramos en la fila de la tienda con el turno ${entry.position}.`, 'Te avisaremos cuando sea tu turno.'],
    }));
  }

  @OnEvent('queue.entry_selected', { async: true })
  async onQueueEntrySelected(event: StoreEvent & { entry_id: number }) {
    await this.queueNotice(event, 'queue.entry_selected', NOTICE_FLOW.queue_your_turn, () => ({
      title: 'Es tu turno',
      lines: ['Ya puedes pasar: alguien del equipo te va a atender.'],
    }));
  }

  private async queueNotice(
    event: StoreEvent & { entry_id: number },
    name: string,
    flow_key: string,
    build: (entry: { position: number }) => CustomerNotice,
  ) {
    await this.guard(name, async () => {
      if (!event.store_id || !event.entry_id) return;
      if (await this.flowOff(event.store_id, flow_key)) return;
      const entry = await this.prisma.customer_queue.findFirst({
        where: { id: event.entry_id, store_id: event.store_id },
        select: { id: true, position: true, first_name: true, last_name: true, email: true, phone: true, customer_id: true },
      });
      if (!entry || (!entry.email?.trim() && !entry.phone?.trim())) return;
      const ttl = flow_key === NOTICE_FLOW.queue_your_turn ? QUEUE_TURN_CLAIM_TTL_SECONDS : CLAIM_TTL_SECONDS;
      if (!(await this.claim(`${flow_key}:${event.store_id}:${entry.id}`, ttl))) return;
      await this.notify(
        event.store_id,
        flow_key,
        { customer_id: entry.customer_id, email: entry.email, phone: entry.phone, name: fullName(entry.first_name, entry.last_name) },
        { customer_id: entry.customer_id },
        build({ position: entry.position }),
      );
    });
  }

  // ── Invoice data ──────────────────────────────────────────────────────

  @OnEvent('invoice_data_request.created', { async: true })
  async onInvoiceDataRequestCreated(event: StoreEvent & { request_id: number; order_id: number; token: string; status?: string }) {
    await this.guard('invoice_data_request.created', async () => {
      if (!event.store_id || !event.request_id || !event.token) return;
      if (await this.flowOff(event.store_id, NOTICE_FLOW.invoice_data)) return;
      const [request, base] = await Promise.all([
        this.prisma.withoutScope().invoice_data_requests.findFirst({
          where: { id: event.request_id, store_id: event.store_id },
          select: {
            id: true,
            order_id: true,
            token: true,
            email: true,
            phone: true,
            first_name: true,
            last_name: true,
            document_type: true,
            document_number: true,
          },
        }),
        this.branding.getStoreEcommerceUrl(event.store_id),
      ]);
      if (!request || !base || (!request.email?.trim() && !request.phone?.trim())) return;
      // A guest checkout already carries the buyer's document: nothing to ask.
      if (request.document_type?.trim() && request.document_number?.trim()) return;
      if (!(await this.claim(`invoice_data:${event.store_id}:${request.id}`))) return;
      const url = `${base}/factura/${request.token}`;
      await this.notify(
        event.store_id,
        NOTICE_FLOW.invoice_data,
        { email: request.email, phone: request.phone, name: fullName(request.first_name, request.last_name) },
        { order_id: request.order_id, extra: { invoice_data: { form_url: url } } },
        {
          title: 'Completa los datos de tu factura',
          lines: ['Para emitir tu factura electrónica necesitamos tus datos.', 'Llena el formulario con tu documento y tus datos de facturación.'],
          button: { label: 'Completar mis datos', url },
        },
      );
    });
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  private notify(storeId: number, flow_key: string, recipient: TemplateRecipient, context: TemplateContextRefs, notice: CustomerNotice) {
    return this.notices.notify({ storeId, flow_key, recipient, context, notice });
  }

  /**
   * The store has the flow off: nothing to read nor to claim. If the flow
   * cannot be read, its catalog default decides, the same rule the sender
   * applies (`CustomerFlowSenderService.send`): a flow that starts off sends
   * nothing, so it must not spend the claim of the case either.
   */
  private async flowOff(storeId: number, flow_key: string): Promise<boolean> {
    try {
      return !(await this.flowPolicy.resolveFlow(storeId, flow_key)).enabled;
    } catch (error) {
      this.logger.warn(`Flow ${flow_key} of store ${storeId} not resolved: ${(error as Error)?.message ?? error}`);
      const flow = getNotificationFlow(flow_key);
      return !flow || !(flow.lock !== null || flow.defaults.enabled);
    }
  }

  /** A listener never throws into the emitter. */
  private async guard(name: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.error(`Customer notice (${name}) failed: ${(error as Error)?.message ?? error}`);
    }
  }

  /** First caller of a key wins (`SET NX`); in-process set when Redis does not answer. */
  private async claim(key: string, ttlSeconds = CLAIM_TTL_SECONDS): Promise<boolean> {
    try {
      return (await this.redis.set(`customer-notice:${key}`, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
    } catch (error) {
      this.logger.warn(`Redis claim failed (${key}), using local fallback: ${(error as Error).message}`);
      if (this.localClaims.has(key)) return false;
      if (this.localClaims.size >= LOCAL_CLAIMS_MAX) this.localClaims.clear();
      this.localClaims.add(key);
      return true;
    }
  }
}

interface BookingNoticeData {
  number: string;
  service: string;
  date: string;
  time: string;
  status: string;
  /** Store currency (`settings.general.currency`), as the template tokens use it. */
  currency: string;
}

interface LayawayEvent extends CustomerEvent {
  plan_id: number;
  plan_number: string;
}

interface MembershipEvent extends CustomerEvent {
  membership_id: number;
  plan_id?: number;
  period_end?: string | Date | null;
}

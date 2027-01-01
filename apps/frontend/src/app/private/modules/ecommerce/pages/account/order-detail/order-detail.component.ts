import {
  Component,
  OnInit,
  OnDestroy,
  inject,
  signal,
  computed,
  effect,
  untracked,
  DestroyRef,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { RouterModule, ActivatedRoute, Router } from '@angular/router';

import { AccountService, OrderDetail } from '../../../services/account.service';
import { GuestOrderSseService } from '../../../services/guest-order-sse.service';
import { EcommerceBookingService } from '../../../services/ecommerce-booking.service';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import { ServiceSessionDetailsComponent } from '../../../components/service-session-details/service-session-details.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { RescheduleModalComponent } from '../../../../store/reservations/components/reschedule-modal/reschedule-modal.component';
import { parseVariantAttributes } from '../../../../../../shared/utils';
import {
  OrderProgress,
  shownOrderProgress,
} from '../../../../../../shared/utils/order-progress.util';
import {
  GuestOrderSummaryComponent,
  GuestOrderSummary,
} from '../../guest-order-summary/guest-order-summary.component';

/**
 * Detalle de orden logueado (`/account/orders/:id`). La vista es la MISMA
 * del guest: se embebe `app-guest-order-summary` en modo embedded,
 * alimentado por `guestSummary()` (mapper puro sobre el payload de cuenta).
 * Solo viven aquí los extras propios de cuenta: reservas/reagendar, método
 * de envío, ubicación del servicio, verificación Wompi y factura.
 */
@Component({
  selector: 'app-order-detail',
  standalone: true,
  imports: [
    CommonModule,
    RouterModule,
    IconComponent,
    BadgeComponent,
    ButtonComponent,
    CurrencyPipe,
    ServiceSessionDetailsComponent,
    RescheduleModalComponent,
    GuestOrderSummaryComponent,
  ],
  templateUrl: './order-detail.component.html',
  styleUrls: ['./order-detail.component.scss'],
})
export class OrderDetailComponent implements OnInit, OnDestroy {
  private destroyRef = inject(DestroyRef);
  private readonly authFacade = inject(AuthFacade);
  readonly order = signal<OrderDetail | null>(null);

  /** Saldo por pagar de la orden (total − pagado). */
  readonly pendingBalance = computed(() => {
    const order = this.order();
    if (!order) return 0;
    return Math.max(0, Math.round((Number(order.grand_total ?? 0) - Number(order.total_paid ?? 0)) * 100) / 100);
  });
  readonly is_loading = signal(true);
  readonly is_new_order = signal(false);
  /** Nombre de la cuenta para el mensaje al WhatsApp de la tienda (QUI-1543). */
  readonly buyerName = computed(() => this.authFacade.userName() ?? '');

  // Wompi callback state
  readonly verifyingWompiPayment = signal(false);
  /**
   * Appointment redesign phase 2 — drives `<app-reschedule-modal>`. Opened by
   * `openRescheduleModal()` only AFTER the pending-request check resolves, so
   * a customer with a request already awaiting approval never sees the form.
   */
  readonly showRescheduleModal = signal(false);
  wompiPaymentVerified = false;

  /**
   * Adaptador cuenta → guest. El payload de cuenta ya trae la misma
   * información (backend enriquecido en paridad); aquí solo se reordena a
   * la forma `GuestOrderSummary`. Con `payment_id`: los comprobantes usan
   * los endpoints de cuenta (ver + subir) en modo embebido.
   */
  readonly guestSummary = computed((): GuestOrderSummary | null => {
    const o = this.order();
    if (!o) return null;
    const addr = (o.shipping_address ?? null) as {
      address_line1?: string | null;
      address_line2?: string | null;
      city?: string | null;
      state_province?: string | null;
      country_code?: string | null;
      postal_code?: string | null;
      phone_number?: string | null;
    } | null;
    return {
      token: '',
      prints_vat_breakdown: o.prints_vat_breakdown ?? false,
      store: o.store
        ? {
            id: o.store.id,
            name: o.store.name,
            logo_url: o.store.logo_url ?? undefined,
          }
        : undefined,
      order: {
        order_number: o.order_number,
        state: o.state,
        progress: o.progress ?? null,
        channel: o.channel ?? null,
        created_at: o.created_at,
        placed_at: o.placed_at,
        currency: o.currency,
        estimated_ready_at: o.estimated_ready_at ?? null,
        estimated_delivered_at: o.estimated_delivered_at ?? null,
        prep_minutes_max: o.prep_minutes_max ?? null,
        delivery_type: o.delivery_type ?? null,
        items: o.items.map((i) => ({
          order_item_id: i.id,
          product_name: i.product_name,
          variant_sku: i.variant_sku ?? null,
          variant_attributes: this.variantAttributesText(i.variant_attributes),
          addons: i.addons ?? [],
          notes: (i as { notes?: string | null }).notes ?? null,
          quantity: i.quantity,
          unit_price: Number(i.unit_price_gross ?? i.final_unit_price ?? i.unit_price ?? 0),
          total_price: Number(i.line_total_gross ?? i.final_total_price ?? i.total_price ?? 0),
          product_type: i.product_type ?? null,
          kitchen_status: i.kitchen_status ?? null,
          preparation_time_minutes: i.preparation_time_minutes ?? null,
          cancelled_at: i.cancelled_at ?? null,
          cancellation_reason: i.cancellation_reason ?? null,
          image_url: i.image_url ?? null,
          image_url_sizes: i.image_url_sizes ?? null,
          variant_image_url: i.variant_image_url ?? null,
          variant_image_url_sizes: i.variant_image_url_sizes ?? null,
          thumbnail_url: i.thumbnail_url ?? null,
        })),
        applied_promotions: (o.applied_promotions ?? []).map((p) => ({
          name: p.name ?? null,
          code: p.code ?? null,
          type: p.type ?? null,
          scope: p.scope ?? null,
          value: p.value == null ? null : Number(p.value),
          discount_amount: Number(p.discount_amount ?? 0),
        })),
        applied_coupons: (o.applied_coupons ?? []).map((c) => ({
          code: c.code ?? '',
          name: c.name ?? null,
          discount_type: c.discount_type ?? null,
          discount_value:
            c.discount_value == null ? null : Number(c.discount_value),
          discount_applied: Number(c.discount_applied ?? 0),
        })),
        discount_amount: Number(o.discount_amount ?? 0),
        subtotal_amount: Number(o.subtotal_amount ?? 0),
        tax_amount: Number(o.tax_amount ?? 0),
        shipping_cost: Number(o.shipping_cost ?? 0),
        grand_total: Number(o.grand_total ?? 0),
        shipping_address: addr
          ? {
              address_line1: addr.address_line1 ?? null,
              address_line2: addr.address_line2 ?? null,
              city: addr.city ?? null,
              state_province: addr.state_province ?? null,
              country_code: addr.country_code ?? null,
              postal_code: addr.postal_code ?? null,
              phone_number: addr.phone_number ?? null,
            }
          : null,
        payments: (o.payments ?? []).map((p) => ({
          payment_id: p.id,
          state: p.state,
          amount: Number(p.amount ?? 0),
          paid_at: p.paid_at ?? null,
          method: p.method ?? null,
          method_type: p.method_type ?? null,
          has_receipt: p.has_receipt ?? false,
          receipt_content_type: p.receipt_content_type ?? null,
        })),
      },
    };
  });

  /**
   * El guest pinta `variant_attributes` crudo (string). Si el backend manda
   * objeto (falla vieja de normalización), se formatea como hacía el
   * detalle viejo en vez de pintar `[object Object]`.
   */
  private variantAttributesText(variantAttributes: any): string | null {
    if (variantAttributes == null) return null;
    const attrs = parseVariantAttributes(variantAttributes);
    if (!attrs.length) return null;
    return attrs
      .map((a) => {
        const name = a.name ? a.name.charAt(0).toUpperCase() + a.name.slice(1) : '';
        return name ? `${name}: ${a.value}` : a.value;
      })
      .join(' · ');
  }

  readonly hasOnlyServices = computed(() => {
    const o = this.order();
    if (!o) return false;
    return o.items.every((item) => item.product_type === 'service');
  });

  readonly hasServiceItems = computed(() => {
    const o = this.order();
    if (!o) return false;
    return o.items.some((item) => item.product_type === 'service');
  });

  // QUI-1062: misma regla que la confirmación guest y el backend — las líneas
  // canceladas no cuentan como producto físico vivo.
  readonly hasPhysicalItems = computed(() => {
    const o = this.order();
    if (!o) return false;
    return o.items.some(
      (item) => item.cancelled_at == null && item.product_type !== 'service',
    );
  });

  readonly postPurchaseMessage = computed(() => {
    const o = this.order();
    if (o?.bookings?.some((b) => b.awaiting_store_contact)) {
      return 'Tu pago entró. La tienda te contactará para confirmar tu cita.';
    }
    if (o?.bookings?.length) {
      const count = o.bookings.length;
      const suffix = count === 1 ? 'reserva confirmada' : 'reservas confirmadas';
      if (this.hasPhysicalItems()) {
        return `Tienes ${count} ${suffix}. Los productos serán enviados a tu dirección.`;
      }
      return `Tienes ${count} ${suffix}. Revisa los detalles abajo.`;
    }
    if (this.hasOnlyServices()) {
      return 'Recibirás instrucciones para tu servicio por correo electrónico.';
    }
    if (this.hasServiceItems() && this.hasPhysicalItems()) {
      return 'Los productos serán enviados y recibirás instrucciones para los servicios.';
    }
    return 'Te notificaremos cuando esté en camino.';
  });

  /** El mismo avance que pinta la barra: no retrocede con la página abierta. */
  private readonly shownProgress = shownOrderProgress(() => {
    const o = this.order();
    return o?.progress ? { order: o.id, next: o.progress } : null;
  });

  readonly shippingBlock = computed(() => {
    const o = this.order();
    if (!o || !this.hasPhysicalItems()) return null;

    const deliveryType = (o as any).delivery_type || 'other';
    const method = (o as any).shipping_method;
    const rate = (o as any).shipping_rate;

    if (deliveryType === 'pickup') {
      return {
        type: 'pickup' as const,
        title:
          o.state === 'shipped' || this.shownProgress()?.stage === 'ready'
            ? '¡Tu pedido está listo para recoger!'
            : 'Retiro en tienda',
        method: method?.name || 'Retiro en tienda',
        storeName:
          o.store?.name || (o as any).store_name || 'Tienda',
      };
    }

    if (deliveryType === 'home_delivery') {
      return {
        type: 'home_delivery' as const,
        title: 'Envío a domicilio',
        method: method?.name || 'Envío estándar',
        carrier: method?.provider_name || null,
        tracking: (o as any).tracking_number || null,
        minDays: method?.min_days || null,
        maxDays: method?.max_days || null,
        cost: o.shipping_cost || 0,
      };
    }

    return {
      type: 'other' as const,
      title: 'Envío coordinado',
      method: method?.name || 'Coordinar envío',
      note: 'Coordinaremos el envío contigo',
      cost: o.shipping_cost || 0,
    };
  });

  /**
   * Appointment redesign phase 2 — where the booked service happens.
   *
   * `shippingBlock` above returns null for a service-only order (it is gated
   * on `hasPhysicalItems()`), so without this the customer loses the address
   * once the order is placed. `delivery_type === 'pickup'` means the customer
   * goes to the store ("En el local"); anything else means the technician
   * travels to the address captured at checkout ("A domicilio").
   *
   * The shop address is not part of the order payload — it lives in
   * `store_settings.services.local_address` — so the 'shop' branch shows only
   * the label and defers the street to the confirmation email.
   */
  readonly serviceLocationBlock = computed(() => {
    const o = this.order();
    if (!o || !this.hasServiceItems()) return null;

    if (o.delivery_type === 'pickup') {
      return {
        type: 'shop' as const,
        title: 'En el local',
        addressLine1: 'El servicio se realiza en la tienda.',
        addressLine2: null as string | null,
      };
    }

    // The backend exposes the snapshot under `shipping_address` (it falls back
    // to the live address row when no snapshot was taken).
    const addr = o.shipping_address as
      | {
          address_line1?: string | null;
          address_line2?: string | null;
          city?: string | null;
          state_province?: string | null;
        }
      | null
      | undefined;
    if (!addr?.address_line1) return null;

    const locality = [addr.city, addr.state_province].filter(Boolean).join(', ');
    return {
      type: 'home' as const,
      title: 'A domicilio',
      addressLine1: addr.address_line1,
      addressLine2:
        [addr.address_line2, locality].filter(Boolean).join(' · ') || null,
    };
  });

  private wompiPollTimer: ReturnType<typeof setInterval> | null = null;
  private toast = inject(ToastService);
  private readonly sse = inject(GuestOrderSseService);

  constructor(
    private account_service: AccountService,
    private booking_service: EcommerceBookingService,
    private route: ActivatedRoute,
    private router: Router,
  ) {
    // QUI-1486: cada aviso en vivo pinta el avance al instante y recarga el
    // resto de la orden (pagos, envío, factura) sin spinner.
    effect(() => {
      if (!this.sse.lastEventAt()) return;
      const state = this.sse.orderState();
      const progress = this.sse.progress();
      untracked(() => this.applyLiveProgress(state, progress));
    });
  }

  /** `true` hasta el primer aviso: ese llega con lo que ya se cargó. */
  private firstLiveEvent = true;

  private applyLiveProgress(
    state: string | null,
    progress: OrderProgress | null,
  ): void {
    const order = this.order();
    if (!order) return;
    const changed =
      (state != null && state !== order.state) ||
      (progress != null && progress.stage !== order.progress?.stage);
    if (changed) {
      this.order.set({
        ...order,
        state: state ?? order.state,
        progress: progress ?? order.progress,
      });
    }
    const first = this.firstLiveEvent;
    this.firstLiveEvent = false;
    if (changed || !first) this.refreshOrderSilently(order.id);
  }

  ngOnInit(): void {
    const order_id = this.route.snapshot.params['id'];
    this.is_new_order.set(this.route.snapshot.queryParams['success'] === 'true' && this.route.snapshot.queryParams['wompi_callback'] !== 'true');

    // Handle Wompi payment callback
    this.route.queryParams
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        if (params['wompi_callback'] === 'true' && !this.wompiPaymentVerified) {
          this.verifyingWompiPayment.set(true);
          this.pollOrderPaymentStatus(+order_id);
        }
      });

    this.loadOrder(+order_id);
  }

  ngOnDestroy(): void {
    this.sse.disconnect();
    this.stopServiceLiveRefresh();
    if (this.wompiPollTimer) {
      clearInterval(this.wompiPollTimer);
      this.wompiPollTimer = null;
    }
  }

  /**
   * Polls the order detail to check if payment status has been updated by the webhook.
   * Stops polling after payment is no longer pending or after 60 attempts (5 minutes).
   */
  private pollOrderPaymentStatus(orderId: number): void {
    if (this.wompiPollTimer) return;
    let attempts = 0;
    const maxAttempts = 60;

    this.wompiPollTimer = setInterval(() => {
      attempts++;

      this.account_service.getOrderDetail(orderId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (response) => {
            if (this.wompiPaymentVerified) return;
            if (response.success) {
              this.order.set(response.data);
              const currentOrder = response.data;

              // Check if any payment is no longer pending
              const hasCompletedPayment = currentOrder.payments?.some(
                (p: any) =>
                  p.state === 'completed' ||
                  p.state === 'paid' ||
                  p.state === 'succeeded' ||
                  p.state === 'captured',
              );
              const hasFailedPayment = ['cancelled', 'refunded'].includes(currentOrder.state) || currentOrder.payments?.some(
                (p: any) => ['failed', 'declined', 'cancelled', 'refunded'].includes(p.state),
              );

              if (
                hasCompletedPayment ||
                hasFailedPayment ||
                attempts >= maxAttempts
              ) {
                this.verifyingWompiPayment.set(false);
                this.wompiPaymentVerified = true;
                this.is_new_order.set(Boolean(hasCompletedPayment && !hasFailedPayment));
                if (
                  !hasCompletedPayment &&
                  !hasFailedPayment &&
                  attempts >= maxAttempts
                ) {
                  this.toast.warning(
                    'La verificación del pago está tardando más de lo esperado. Tu pago puede estar siendo procesado. Recarga la página en unos minutos.',
                    'Verificación en progreso',
                  );
                }
                if (this.wompiPollTimer) {
                  clearInterval(this.wompiPollTimer);
                  this.wompiPollTimer = null;
                }
              }
            } else if (attempts >= maxAttempts) {
              this.verifyingWompiPayment.set(false);
              this.is_new_order.set(false);
              this.wompiPaymentVerified = true;
              this.toast.warning('No pudimos verificar el estado del pago. Recarga la página en unos minutos para ver la actualización.', 'Verificación interrumpida');
              if (this.wompiPollTimer) {
                clearInterval(this.wompiPollTimer);
                this.wompiPollTimer = null;
              }
            }
          },
          error: () => {
            if (this.wompiPaymentVerified) return;
            if (attempts >= maxAttempts) {
              this.verifyingWompiPayment.set(false);
              this.is_new_order.set(false);
              this.wompiPaymentVerified = true;
              this.toast.warning(
                'No pudimos verificar el estado del pago. Recarga la página en unos minutos para ver la actualización.',
                'Verificación interrumpida',
              );
              if (this.wompiPollTimer) {
                clearInterval(this.wompiPollTimer);
                this.wompiPollTimer = null;
              }
            }
          },
        });
    }, 5000); // Poll every 5 seconds
  }

  // --- Orden de estación de servicio: se actualiza sola mientras está en curso ---

  private serviceRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private serviceRefreshInFlight = false;
  /** Llegó un aviso con la recarga en curso: esa respuesta puede venir vieja. */
  private refreshQueued = false;

  /** Activa o apaga el refresco según el estado de la atención. */
  private syncServiceLiveRefresh(orderId: number): void {
    const status = this.order()?.service_session?.status;
    const active = status === 'open' || status === 'paused';
    if (active && !this.serviceRefreshTimer) {
      this.serviceRefreshTimer = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        this.refreshOrderSilently(orderId);
      }, 15000);
    } else if (!active) {
      this.stopServiceLiveRefresh();
    }
  }

  private stopServiceLiveRefresh(): void {
    if (this.serviceRefreshTimer) {
      clearInterval(this.serviceRefreshTimer);
      this.serviceRefreshTimer = null;
    }
  }

  /** Recarga sin spinner: productos agregados, estado y pago aparecen solos. */
  private refreshOrderSilently(orderId: number): void {
    if (this.serviceRefreshInFlight) {
      this.refreshQueued = true;
      return;
    }
    this.serviceRefreshInFlight = true;
    this.account_service.getOrderDetail(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          this.serviceRefreshInFlight = false;
          if (this.refreshQueued) {
            this.refreshQueued = false;
            this.refreshOrderSilently(orderId);
            return;
          }
          if (!response.success) return;
          this.order.set(response.data);
          this.syncServiceLiveRefresh(orderId);
        },
        error: (err) => {
          this.serviceRefreshInFlight = false;
          this.refreshQueued = false;
          // Sesión vencida u orden inexistente/cerrada: reintentar no sirve.
          if (err?.status === 401 || err?.status === 404 || err?.status === 410) {
            this.stopServiceLiveRefresh();
          }
          // Otros fallos son transitorios: se reintenta en el siguiente ciclo.
        },
      });
  }

  loadOrder(order_id: number): void {
    this.is_loading.set(true);
    this.account_service.getOrderDetail(order_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => {
          if (response.success) {
            this.order.set(response.data);
            this.syncServiceLiveRefresh(order_id);
            this.sse.connectAccount(order_id, () =>
              this.refreshOrderSilently(order_id),
            );
          }
          this.is_loading.set(false);
        },
        error: () => {
          this.is_loading.set(false);
        },
      });
  }

  /**
   * The booking the customer can reschedule. Prefers the real row
   * (the canonical source of date/time/address), but falls back to
   * a synthetic booking derived from the order itself when:
   *  - The order is a service (hasServiceItems) but has no bookings
   *    row (e.g. older orders or test data where the booking insert
   *    was skipped)
   *  - The order has a `delivery_type` set (home_delivery / pickup)
   *    and a `shipping_address_snapshot` that we can use to derive
   *    the address for the reschedule modal
   *
   * The synthetic booking only carries the fields the modal actually
   * reads; it does NOT have a real `id` (passes 0) so the
   * PATCH /reschedule endpoint must validate it has a real id.
   * For the order-only path, the modal won't be functional but the
   * button still appears so the user knows the option exists.
   */
  readonly firstReschedulableBooking = computed(() => {
    const o = this.order();
    if (!o) return null;

    // 1) Real booking, if present and in a reschedulable status.
    const real = o.bookings?.[0];
    if (real) {
      const status = (real as any).status;
      if (status === 'pending' || status === 'confirmed') return real;
    }

    // 2) Synthetic fallback: show the "Reagendar reserva" CTA for ANY
    //    service-only order, even if the backend never persisted a
    //    `bookings` row (orphan from the pre-fix checkout silent-failure
    //    bug, or older orders). Without this the customer never sees
    //    the option to manage the reservation. The modal will detect
    //    `id === 0` and refuse to PATCH /reschedule, surfacing a clear
    //    message so the customer knows to create the booking first.
    //    QUI-1162: only a bookable service («Requiere reserva previa») can
    //    be rescheduled; a service bought like a product never offers it.
    if (!this.hasServiceItems()) return null;
    const firstServiceItem = o.items.find(
      (i) => i.product_type === 'service' && i.requires_booking === true,
    );
    if (!firstServiceItem) return null;

    // The backend maps the snapshot (or the live address row) onto
    // `shipping_address`; there is no `shipping_address_snapshot` key in the
    // response payload.
    const addr = (o as any).shipping_address as
      | {
          address_line1: string;
          address_line2: string | null;
          city: string;
          state_province: string | null;
          country_code: string;
          postal_code: string | null;
          phone_number: string | null;
        }
      | null
      | undefined;

    return {
      // id: 0 marks this as a synthetic row — the modal can still
      // display the address but the API PATCH won't be functional.
      id: 0,
      booking_number: o.order_number,
      date: o.placed_at ?? o.created_at,
      start_time: '',
      end_time: '',
      status: 'pending',
      product_id: firstServiceItem.product_id,
      product_name: firstServiceItem.product_name,
      // The "home vs shop" comes from the order's delivery_type
      service_location_type:
        o.delivery_type === 'pickup' ? 'shop' : 'home',
      service_address: addr
        ? {
            id: 0,
            address_line1: addr.address_line1,
            address_line2: addr.address_line2,
            city: addr.city,
            state_province: addr.state_province,
            country_code: addr.country_code,
            postal_code: addr.postal_code,
          }
        : null,
    };
  });

  openRescheduleModal(): void {
    const booking = this.firstReschedulableBooking();
    // Synthetic booking (id=0) means no reservation was ever persisted.
    // Mirror the admin flow: redirect to the product page so the customer
    // picks a real date/time and creates the reservation from scratch.
    if (!booking || booking.id === 0) {
      const productId = booking?.product_id;
      if (productId) {
        this.router.navigate(['/products', productId]);
      } else {
        this.toast.warning(
          'No se encontró el servicio para crear la reserva. Contacta soporte.',
        );
      }
      return;
    }
    // Appointment redesign phase 2 — if the customer already has a
    // PENDING reschedule request for this booking, block the action and
    // show a long-lived toast explaining the state. Once the admin
    // approves/rejects (status leaves 'pending'), the button re-enables.
    // Only matters when the store has approval enabled; when `direct`,
    // the booking just moves and there's no pending state.
    this.booking_service.listMyRescheduleRequests().subscribe({
      next: (rows) => {
        const pending = rows.find((r) => r.booking_id === booking.id);
        if (pending) {
          this.toast.info(
            'Ya enviaste una solicitud de reagenda para esta reserva. Espera la respuesta del administrador — te avisaremos por email y en la campanita (🔔) cuando sea aprobada o rechazada.',
            '⏳ Solicitud pendiente',
            9000,
          );
          return;
        }
        this.showRescheduleModal.set(true);
      },
      error: () => {
        // If the check fails, fall through to opening the modal —
        // the backend will still reject duplicate pending requests with
        // a 409, so this isn't a hard guarantee but keeps the UX alive
        // if /reschedule-requests is briefly down.
        this.showRescheduleModal.set(true);
      },
    });
  }

  closeRescheduleModal(): void {
    this.showRescheduleModal.set(false);
  }

  onRescheduleComplete(): void {
    this.closeRescheduleModal();
    // Refresh the order so the new date/time is reflected in the UI.
    const id = this.order()?.id;
    if (id) this.loadOrder(id);

    // Appointment redesign phase 2 — si la tienda requiere aprobación
    // (`settings.reservations.allow_direct_reschedule === false`), el
    // booking NO se mueve al instante: el backend crea una solicitud
    // pending y devuelve el booking ORIGINAL. Detectamos eso mirando
    // las solicitudes pendientes del customer — si hay una para este
    // booking, mostramos "Pendiente de aprobación" en lugar del toast
    // de éxito del reschedule directo.
    const booking = this.firstReschedulableBooking();
    if (booking?.id) {
      this.booking_service.listMyRescheduleRequests().subscribe({
        next: (rows) => {
          const isPending = rows.some((r) => r.booking_id === booking.id);
          if (isPending) {
            this.toast.info(
              'Tu solicitud de reagenda fue enviada al administrador. Te avisaremos por email y en la campanita de notificaciones (🔔 arriba a la derecha) cuando sea aprobada o rechazada.',
              '⏳ Solicitud pendiente de aprobación',
              9000,
            );
          } else {
            this.toast.success(
              'Tu reserva fue reagendada al instante.',
              '✅ Reagenda confirmada',
              5000,
            );
          }
        },
        error: () => {
          // Si falla el check de pendientes, caemos al éxito conservador.
          this.toast.success(
            'Tu reserva fue reagendada al instante.',
            '✅ Reagenda confirmada',
            5000,
          );
        },
      });
    } else {
      this.toast.success(
        'Tu reserva fue reagendada al instante.',
        '✅ Reagenda confirmada',
        5000,
      );
    }
  }

  /** Badge key: a paid booking waiting for the store reads «Por confirmar», not «Cancelada». */
  bookingBadgeKey(booking: { status: string; awaiting_store_contact?: boolean }): string {
    return booking.awaiting_store_contact ? 'awaiting_store_contact' : booking.status;
  }

  getBookingStatusLabel(status: string): string {
    const labels: Record<string, string> = {
      awaiting_store_contact: 'Por confirmar',
      pending: 'Pendiente',
      confirmed: 'Confirmada',
      completed: 'Completada',
      cancelled: 'Cancelada',
      no_show: 'No asistió',
    };
    return labels[status] || status;
  }

  getBookingBadgeVariant(
    status: string,
  ): 'warning' | 'info' | 'success' | 'error' | 'neutral' {
    const variants: Record<
      string,
      'warning' | 'info' | 'success' | 'error' | 'neutral'
    > = {
      awaiting_store_contact: 'warning',
      pending: 'warning',
      confirmed: 'info',
      completed: 'success',
      cancelled: 'error',
      no_show: 'error',
    };
    return variants[status] || 'neutral';
  }

  getInvoiceUrl(): string {
    return this.order()?.invoice_url || '#';
  }

  openInvoice(): void {
    const url = this.getInvoiceUrl();
    if (url && url !== '#') {
      window.open(url, '_blank', 'noopener');
    }
  }
}

import {
  Component,
  HostListener,
  inject,
  ElementRef,
  computed,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { map, timer } from 'rxjs';
import { IconComponent } from '../icon/icon.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  NotificationsFacade,
  AppNotification,
} from '../../../core/store/notifications';

@Component({
  selector: 'app-notifications-dropdown',
  standalone: true,
  imports: [IconComponent],
  template: `
    <div class="notif-dropdown-container" [class.open]="isOpen()">
      <!-- Bell trigger button -->
      <button
        class="notif-trigger"
        (click)="toggleDropdown($event)"
        [attr.aria-label]="'Notificaciones'"
        [attr.aria-expanded]="isOpen()"
      >
        <app-icon name="bell" [size]="18"></app-icon>
        @if (unreadCount(); as count) {
          <span class="notif-badge">
            {{ count > 99 ? '99+' : count }}
          </span>
        }
      </button>

      <!-- Dropdown panel -->
      <div class="notif-panel" [class.show]="isOpen()">
        <div class="notif-header">
          <span class="notif-title">Notificaciones</span>
          @if (unreadCount()! > 0) {
            <button class="notif-mark-all" (click)="markAllRead($event)">
              Marcar todo leído
            </button>
          }
        </div>

        <div class="notif-list">
          @for (n of notifications(); track n.id) {
            <div
              class="notif-item"
              [class.unread]="!n.is_read"
              (click)="onNotificationClick(n)"
            >
              <div class="notif-icon-wrap" [attr.data-type]="n.type">
                <app-icon
                  [name]="getIconForType(n.type)"
                  [size]="16"
                ></app-icon>
              </div>
              <div class="notif-content">
                <p class="notif-item-title">{{ n.title }}</p>
                <p class="notif-item-body" [class.full]="expandedId() === n.id">{{ n.body }}</p>
                @if (hasLongBody(n)) {
                  <button
                    type="button"
                    class="notif-expand"
                    [attr.aria-expanded]="expandedId() === n.id"
                    (click)="toggleBody($event, n)"
                  >
                    {{ expandedId() === n.id ? 'Ver menos' : 'Ver completo' }}
                  </button>
                }
                <span class="notif-item-time">{{
                  formatTime(n.created_at)
                }}</span>
              </div>
              @if (!n.is_read) {
                <div class="notif-dot"></div>
              }
            </div>
          }

          @if (notifications().length === 0) {
            <div class="notif-empty">
              <app-icon
                name="bell"
                [size]="32"
                class="notif-empty-icon"
              ></app-icon>
              <p>Sin notificaciones</p>
            </div>
          }
        </div>
      </div>
    </div>
  `,
  styleUrls: ['./notifications-dropdown.component.scss'],
})
export class NotificationsDropdownComponent {
  private notifFacade = inject(NotificationsFacade);
  private elementRef = inject(ElementRef);
  private router = inject(Router);
  private authFacade = inject(AuthFacade);

  readonly isOpen = signal(false);
  /** Notice whose whole text is shown. */
  readonly expandedId = signal<number | null>(null);
  private readonly relativeTimeNow = toSignal(
    timer(0, 60_000).pipe(map(() => Date.now())),
    { initialValue: Date.now() },
  );

  // Signal-based properties from facade
  readonly notifications = this.notifFacade.notifications;
  readonly unreadCount = computed(() => this.notifFacade.unreadCount());

  @HostListener('document:click', ['$event'])
  onClickOutside(event: MouseEvent) {
    if (!this.elementRef.nativeElement.contains(event.target)) {
      this.isOpen.set(false);
    }
  }

  @HostListener('keydown.escape')
  onEscape() {
    this.isOpen.set(false);
  }

  toggleDropdown(event: MouseEvent) {
    event.stopPropagation();
    this.isOpen.update((v) => !v);
  }

  markAllRead(event: MouseEvent) {
    event.stopPropagation();
    this.notifFacade.markAllRead();
  }

  /** QUI-1401: this notice lists every pending asset and no screen repeats it. */
  hasLongBody(n: AppNotification): boolean {
    return n.data?.alert_type === 'depreciation_pending_closed_month';
  }

  /** Reads the notice in place, without opening its screen. */
  toggleBody(event: MouseEvent, n: AppNotification) {
    event.stopPropagation();
    this.expandedId.update((id) => (id === n.id ? null : n.id));
  }

  onNotificationClick(n: AppNotification) {
    if (!n.is_read) {
      this.notifFacade.markRead(n.id);
    }
    this.isOpen.set(false);

    const route = this.getRouteForNotification(n);
    if (route) {
      this.router.navigateByUrl(route);
    }
  }

  private getRouteForNotification(n: AppNotification): string | null {
    const d = n.data;
    // QUI-1351 — quien maneja caja sin acceso a Mesas confirma desde la orden.
    if (
      (n.type === 'table_payment_pending' || n.type === 'table_payment_confirmed') &&
      d?.order_id &&
      !this.authFacade.hasPermission('store:table_sessions:read')
    ) {
      return `/admin/orders/${d.order_id}`;
    }
    const explicitRoute = this.getSafeRoute(d?.route ?? d?.url);
    if (explicitRoute) return explicitRoute;

    // QUI-658 — super-admin platform feed: PQRs open the global PQR oversight.
    if (this.authFacade.selectedAppType() === 'VENDIX_ADMIN') {
      if (n.type === 'pqr_new' || n.type === 'pqr_update') {
        return d?.ticket_id
          ? `/super-admin/support/pqrs/${d.ticket_id}`
          : '/super-admin/support/pqrs';
      }
      // QUI-1083 — resumen interno de alertas fiscales: abre el listado de
      // tiendas (el cuerpo trae cada tienda con su #id).
      if (
        n.type === 'certificate_expiry_fiscal' ||
        n.type === 'resolution_range_low_fiscal' ||
        n.type === 'onboarding_stale_fiscal'
      ) {
        return '/super-admin/stores';
      }
    }

    switch (n.type) {
      case 'new_order':
      case 'order_status_change':
      case 'payment_received':
      case 'kitchen_dispatch_failed':
      case 'credit_installment_reminder':
        return d?.order_id
          ? `/admin/orders/${d.order_id}`
          : '/admin/orders/sales';
      case 'new_customer':
        return d?.customer_id
          ? `/admin/customers/${d.customer_id}`
          : '/admin/customers/all';
      case 'low_stock':
        // Navigate to the consolidated stock-by-product view. The user
        // sees the product's stock across all warehouses — useful to
        // know that 'Camisa Polo está baja en Bodega X pero tiene 25 en Sur'.
        return d?.product_id
          ? `/admin/inventory/stock/${d.product_id}`
          : '/admin/products';
      case 'new_review':
        return d?.review_id
          ? `/admin/customers/reviews?review_id=${d.review_id}`
          : '/admin/customers/reviews';
      case 'layaway_payment_received':
      case 'layaway_payment_reminder':
      case 'layaway_overdue':
      case 'layaway_completed':
      case 'layaway_cancelled':
        return d?.plan_id
          ? `/admin/orders/layaway/${d.plan_id}`
          : '/admin/orders/layaway';
      case 'installment_reminder':
      case 'installment_overdue':
      case 'installment_paid':
      case 'credit_completed':
        return '/admin/orders/sales';
      // QUI-647 — cuotas de Cuentas por Pagar (lado proveedor). No hay pantalla
      // propia de CxP; el perfil del proveedor (QUI-656) es donde vive su deuda
      // con vencimientos, así que la notificación aterriza ahí. Sin
      // `supplier_id` se cae al listado, que es lo único que sabemos.
      case 'ap_installment_due_soon':
      case 'ap_installment_overdue':
        return d?.supplier_id
          ? `/admin/inventory/suppliers/${d.supplier_id}`
          : '/admin/inventory/suppliers';
      case 'booking_created':
      case 'booking_confirmed':
      case 'booking_cancelled':
      case 'booking_no_show':
      case 'booking_reminder':
      case 'booking_rescheduled':
      case 'booking_reschedule_requested':
      case 'booking_reschedule_approved':
      case 'booking_reschedule_rejected':
      case 'booking_reschedule_cancelled':
      case 'booking_started':
      case 'booking_completed':
      case 'booking_arrival':
      case 'booking_attending':
      case 'booking_check_in':
      case 'booking_confirmation_request':
      case 'booking_auto_cancelled':
        // Appointment redesign phase 2 — pending reschedule requests
        // surface in the `<app-reschedule-requests-panel>` at the top
        // of `/admin/reservations`, NOT in the booking detail modal.
        // The panel polls every 30s and shows the queue of pending
        // requests with Aprobar / Rechazar buttons. Sending the admin
        // to `/admin/reservations` (without `booking_id`) is what gets
        // them to the panel; the `booking_id` deep-link would drop
        // them into the booking detail modal where the request is not
        // actionable. So we strip the param here and go straight to
        // the queue.
        return '/admin/reservations';
      // Dine-in QR-por-mesa — staff flow (E2 deep-links).
      // `table_session_id` is the route param (under `tables/session/:id`)
      // so clicking a notification opens the mesero session page, where
      // the pending-payments section lives and where the mesero can
      // reconcile / fire / mark delivered.
      case 'table_payment_pending':
      case 'table_payment_confirmed':
      case 'table_request_bill':
        return d?.table_session_id
          ? `/admin/restaurant-ops/tables/session/${d.table_session_id}`
          : '/admin/restaurant-ops/tables';
      // Billing-warning detection — bell + email are emitted by the same
      // listener; the actionable destination is the PM-edit page where the
      // user can tokenise a recurring credential or replace the failed one.
      // `getSafeRoute()` only accepts leading-slash absolute paths, so
      // returning the hardcoded route is safe regardless of `d.route`.
      case 'auto_renew_disabled_no_credential':
      case 'auto_renew_charge_failed':
        return '/admin/subscription/payment';
      // QUI-1124: el backend manda `data.url`; esto es el respaldo.
      case 'dispatch_route_overdue':
        return d?.dispatch_route_id
          ? `/admin/orders/rutas/${d.dispatch_route_id}`
          : '/admin/orders/rutas';
      // QUI-1197 F4: the backend sends `data.route`; this is the fallback.
      case 'payment_receipt_suspicious':
      case 'payment_auto_validated':
      case 'payment_not_seen':
        return typeof d?.ref === 'string' && /^(order_payment|payment_request):\d+$/.test(d.ref)
          ? `/admin/payments/detail/${d.ref}`
          : '/admin/payments/queue';
      // Flujos: the backend outbox sends `data.url`; this is the fallback.
      case 'workflow_task':
        return d?.instance_id
          ? `/admin/workflows/instances/${d.instance_id}`
          : '/admin/workflows/inbox';
      // QUI-1083 — alertas fiscales: el backend manda `data.route`; esto es el respaldo.
      case 'certificate_expiry_fiscal':
        return '/admin/invoicing/dian-config';
      case 'resolution_range_low_fiscal':
        return '/admin/invoicing/resolutions';
      case 'onboarding_stale_fiscal':
        return '/admin/invoicing/activation';
      // Importación inteligente: the backend sends `data.url`; this is the fallback.
      case 'import_needs_review':
      case 'import_completed':
      case 'import_undo_expiring':
        return typeof d?.public_id === 'string' && d.public_id
          ? `/admin/settings/imports/${encodeURIComponent(d.public_id)}`
          : '/admin/settings/imports/history';
      default:
        return null;
    }
  }

  private getSafeRoute(route: unknown): string | null {
    if (typeof route !== 'string') return null;
    if (!route.startsWith('/') || route.startsWith('//')) return null;
    return route;
  }

  getIconForType(type: string): string {
    const map: Record<string, string> = {
      new_order: 'shopping-cart',
      order_status_change: 'refresh-cw',
      low_stock: 'alert-triangle',
      kitchen_dispatch_failed: 'printer',
      new_customer: 'user-plus',
      payment_received: 'credit-card',
      new_review: 'star',
      // QUI-1503 — preguntas de las rutas de aprendizaje.
      learning_question_new: 'help-circle',
      learning_question_answered: 'message-circle',
      layaway_payment_received: 'credit-card',
      // QUI-1197 F4 — «Comprobante sospechoso» (IA del asistente de pagos).
      payment_receipt_suspicious: 'shield-alert',
      // QUI-1449 — el asistente validó un pago solo.
      payment_auto_validated: 'shield-check',
      // QUI-1488 — una transferencia cobrada que el banco no ha avisado.
      payment_not_seen: 'alert-circle',
      layaway_payment_reminder: 'clock',
      credit_installment_reminder: 'calendar-clock',
      layaway_overdue: 'alert-triangle',
      layaway_completed: 'check-circle',
      layaway_cancelled: 'x-circle',
      installment_reminder: 'clock',
      installment_overdue: 'alert-triangle',
      installment_paid: 'check-circle',
      credit_completed: 'trophy',
      // QUI-647 — espejo de installment_* del lado proveedor.
      ap_installment_due_soon: 'clock',
      ap_installment_overdue: 'alert-triangle',
      // H4.3 — RNT renewal reminder (opens Configuración → Hotelería via data.route).
      lodging_rnt_renewal: 'hotel',
      // QUI-1124 — ruta de despacho pendiente de cierre (abre su detalle vía data.url).
      dispatch_route_overdue: 'truck',
      // Bookings — arrival & attending are the most urgent
      booking_created: 'calendar-plus',
      booking_confirmed: 'calendar-check',
      booking_cancelled: 'calendar-x',
      booking_no_show: 'user-x',
      booking_reminder: 'bell-ring',
      booking_rescheduled: 'calendar-clock',
      booking_reschedule_requested: 'inbox',
      booking_reschedule_approved: 'check-circle-2',
      booking_reschedule_rejected: 'x-circle',
      booking_reschedule_cancelled: 'rotate-ccw',
      booking_started: 'play-circle',
      booking_completed: 'check-circle-2',
      booking_arrival: 'door-open',
      booking_attending: 'user-check',
      booking_check_in: 'door-open',
      booking_confirmation_request: 'message-circle',
      booking_auto_cancelled: 'calendar-x',
      // Dine-in QR-por-mesa — llamados desde la mesa del comensal
      table_call_waiter: 'concierge-bell',
      table_request_bill: 'receipt',
      table_request_split: 'split',
      // Staff-side payment reconciliation (E2). `pending` is the loud
      // one (cash in hand, needs reconciliation); `confirmed` is the
      // success acknowledgement — info-tier to avoid burying pending.
      table_payment_pending: 'bell-ring',
      table_payment_confirmed: 'circle-check',
      // Billing-warning detection — paired with the banner and the paywall
      // variants. `no_credential` is recoverable (warning tone),
      // `charge_failed` is the imminent failure mode (danger tone) so the
      // octagon reads louder than the triangle in the bell list.
      auto_renew_disabled_no_credential: 'alert-triangle',
      auto_renew_charge_failed: 'alert-octagon',
      workflow_task: 'list-checks',
      reminder_due: 'notebook-pen',
      // QUI-1385 — cambio propuesto por una IA externa (abre su pantalla vía data.route).
      mcp_change_approval: 'bot',
      // QUI-658 — PQRS de plataforma (feed del superadmin).
      pqr_new: 'inbox',
      pqr_update: 'message-circle',
      // QUI-1083 — alertas fiscales (tienda y feed del superadmin).
      certificate_expiry_fiscal: 'shield-alert',
      resolution_range_low_fiscal: 'list-ordered',
      onboarding_stale_fiscal: 'hourglass',
      // Importación inteligente (§13.1).
      import_needs_review: 'help-circle',
      import_completed: 'check-circle',
      import_undo_expiring: 'clock',
    };
    return map[type] ?? 'bell';
  }

  formatTime(dateStr: string): string {
    try {
      const date = new Date(dateStr);
      const diff = this.relativeTimeNow() - date.getTime();
      const minutes = Math.floor(diff / 60000);
      const hours = Math.floor(diff / 3600000);

      if (minutes < 1) return 'Ahora';
      if (minutes < 60) return `hace ${minutes}m`;
      if (hours < 24) return `hace ${hours}h`;
      return date.toLocaleDateString('es', { day: 'numeric', month: 'short' });
    } catch {
      return '';
    }
  }
}

import { DecimalPipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  ToastService,
  TooltipComponent,
  partialCancelMaxUnits,
  partialCancelPromoNotice,
} from '../../../../../../../../../shared/components';
import type { BadgeVariant } from '../../../../../../../../../shared/components/badge/badge.component';
import { CurrencyPipe } from '../../../../../../../../../shared/pipes/currency/currency.pipe';
import { kitchenStatusVariant } from '../../../../../../../../../shared/utils/status-tone.util';
import { KitchenConfirmModalComponent } from '../../../../../../restaurant-ops/kds/components/kitchen-confirm-modal/kitchen-confirm-modal.component';
import type {
  FireConfirmPayload,
  FireItemExclusion,
  FirePreview,
} from '../../../../../../restaurant-ops/kds/interfaces';
import { KdsSseService, KitchenTicketsService } from '../../../../../../restaurant-ops/kds/services';
import { KitchenTicketPrintService } from '../../../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import { kitchenMutationErrorText } from '../../../../../../restaurant-ops/kds/utils/kitchen-mutation-error.util';
import { announceFireResult, buildFireOrderItemsPayload } from '../../../../../../restaurant-ops/kds/utils/kitchen-fire.util';
import {
  LineServicePhase,
  awaitingStationLabel,
  awaitingStationText,
  awaitsStation,
  canDeliverLine,
  deliverHintFor,
  lineServicePhase,
  latestKitchenStatus,
  lineRequiresKitchen,
  resolveKitchenStatus,
} from '../../../../../../restaurant-ops/kds/utils/order-item-service-state.util';
import type {
  KitchenTicketItemRef,
  KitchenTicketItemRefStatus,
} from '../../../../../../restaurant-ops/tables/interfaces/table.interface';
import {
  CANCEL_DELIVERED_BY_MANAGER,
  type DeliveredCancelGate,
} from '../../../../../../orders/components/delivered-item-cancellation/delivered-cancel.util';
import {
  DeliveredItemCancellationComponent,
  type DeliveredCancellationTarget,
} from '../../../../../../orders/components/delivered-item-cancellation/delivered-item-cancellation.component';
import { ServiceStationsService } from '../../../service-stations.service';
import { panelHour } from '../../../../../../../../../shared/utils/panel-reading.util';

/** A line of the attention account as `GET /service-sessions/:id` returns it (QUI-1192 fields included). */
export interface StationServiceLine {
  id: number;
  /** Production line whose production order already produced. */
  produced?: boolean;
  /** The service the attention was opened with: it ends with «Cerrar», it is not an item to hand over. */
  is_main_service?: boolean;
  /** Why the API refuses to remove this line (same function `removeItem` throws), or null. */
  remove_blocked_reason?: string | null;
  product_id: number | null;
  product_name: string;
  quantity: number | string;
  unit_price: number | string;
  total_price: number | string;
  final_unit_price?: number | string | null;
  tax_rate?: number | string | null;
  item_type?: string;
  notes?: string | null;
  /** Rental / extension time of the station: not a product, never delivered. */
  service_line_kind?: string | null;
  discount_amount?: number | string | null;
  weight?: number | string | null;
  cancelled_at?: string | null;
  /** Why the line was cancelled (kitchen or order); the backend already left it out of the totals. */
  cancellation_reason?: string | null;
  delivered_at?: string | null;
  delivered_by_user?: { id: number; first_name?: string | null; last_name?: string | null } | null;
  skip_kds?: boolean | null;
  fulfillment_destination?: string | null;
  inventory_consumed_at_fire?: boolean | null;
  products?: { product_type?: string | null } | null;
  kitchen_ticket_items?: KitchenTicketItemRef[] | null;
}

/** What the panel reads of the attention account. */
export interface StationAccount {
  grand_total: number | string;
  discount_amount?: number | string | null;
  delivered_cancel?: DeliveredCancelGate | null;
}

/** QUI-1210: the API reason of every line of a charged account (the only way out is the refund). */
export const CHARGED_LINE_TEXT = 'Ya está cobrado: reembólsalo desde el detalle de la orden';

const PHASE_LABEL: Record<LineServicePhase, string> = {
  to_fire: 'Sin enviar a cocina',
  in_kitchen: 'En cocina',
  to_deliver: 'Por entregar',
  delivered: 'Entregado',
  // Kitchen or order (D9): both cancel the KDS row too, so the origin is not told apart.
  cancelled: 'Cancelado',
};

const PHASE_VARIANT: Record<LineServicePhase, BadgeVariant> = {
  to_fire: 'neutral',
  in_kitchen: 'info',
  to_deliver: 'warning',
  delivered: 'success',
  cancelled: 'error',
};

/**
 * QUI-1192 — items of a station attention with the table service flow: each
 * line is pending delivery until «Entregar»; a kitchen dish goes «Enviar a
 * cocina» (same confirm modal and endpoint as the table) → KDS → ready →
 * «Entregar». The rules come from the shared `order-item-service-state.util`;
 * delivery is the station seam of `OrderFlowService.deliverOrderItem`.
 */
@Component({
  selector: 'app-session-items-panel',
  standalone: true,
  imports: [
    DecimalPipe,
    CurrencyPipe,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    TooltipComponent,
    KitchenConfirmModalComponent,
    DeliveredItemCancellationComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './session-items-panel.component.html',
})
export class SessionItemsPanelComponent {
  private readonly api = inject(ServiceStationsService);
  private readonly kitchenService = inject(KitchenTicketsService);
  private readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  private readonly kdsSse = inject(KdsSseService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly sessionId = input.required<number>();
  readonly orderId = input<number | null>(null);
  readonly items = input<StationServiceLine[]>([]);
  /** The store has the kitchen flow (restaurant industry), same gate as the table fire. */
  readonly kitchenEnabled = input(false);
  /** The attention is active: lines can be sent to the kitchen and delivered. */
  readonly serviceActive = input(false);
  /** The account is still a draft: lines can be removed. */
  readonly editable = input(false);
  /** Money of the account the delivered cancellation needs, and its rule from the API. */
  readonly account = input<StationAccount | null>(null);
  readonly mayCancelDelivered = input(false);
  readonly deliveredCancellation = signal<DeliveredCancellationTarget | null>(null);
  readonly deliveredByManagerText = CANCEL_DELIVERED_BY_MANAGER;
  readonly chargedText = CHARGED_LINE_TEXT;
  /** One notice for a charged account: any live line whose API reason is «charged». */
  readonly accountCharged = computed(() => this.items().some((item) => !item.cancelled_at && item.remove_blocked_reason === CHARGED_LINE_TEXT));
  readonly timezone = input<string | null>(null);
  /** QUI-1458: just added, the server is delivering them on its own: no «Entregar» meanwhile. */
  readonly autoDeliveringIds = input<ReadonlySet<number>>(new Set<number>());

  /** The backend returns the whole attention after a delivery. */
  readonly sessionChanged = output<unknown>();
  /** Reload the attention (after sending to the kitchen). */
  readonly refreshRequested = output<void>();
  readonly removeRequested = output<number>();

  protected readonly Number = Number;
  private readonly now = signal(Date.now());
  /** Live KDS state per order line, merged from the store-wide SSE stream. */
  private readonly liveKitchenState = signal<Map<number, KitchenTicketItemRefStatus>>(new Map());

  readonly deliveringItemId = signal<number | null>(null);
  readonly firingItemId = signal<number | null>(null);
  readonly kitchenConfirmOpen = signal(false);
  readonly kitchenPreview = signal<FirePreview | null>(null);
  readonly kitchenPreviewLoading = signal(false);
  readonly isFiring = signal(false);
  private readonly pendingFireIds = signal<number[]>([]);

  /** Lines with a service state: rental / extension time and the attention's own service are not delivered. */
  readonly serviceLines = computed(() =>
    this.items().filter((item) => this.hasServiceState(item)),
  );

  readonly hasKitchenLines = computed(
    () => this.kitchenEnabled() && this.serviceLines().some((item) => this.needsKitchen(item)),
  );

  /** One-glance counts (S1.5): not sent to the kitchen, in the kitchen, pending delivery, delivered. */
  readonly summary = computed(() => {
    let toFire = 0;
    let toDeliver = 0;
    let inKitchen = 0;
    let delivered = 0;
    for (const item of this.serviceLines()) {
      const phase = this.phase(item);
      if (phase === 'delivered') delivered++;
      else if (phase === 'in_kitchen') inKitchen++;
      else if (phase === 'to_fire') toFire++;
      else if (phase === 'to_deliver') toDeliver++;
    }
    return { toFire, toDeliver, inKitchen, delivered };
  });

  /** Kitchen dishes not sent yet: «Enviar N a cocina» sends them together. */
  readonly pendingFireLines = computed(() =>
    this.serviceLines().filter((item) => this.phase(item) === 'to_fire'),
  );

  constructor() {
    interval(60_000)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.now.set(Date.now()));

    // Seed from the snapshot read with the attention; the SSE refines it live.
    effect(() => {
      const items = this.items();
      untracked(() => {
        const next = new Map<number, KitchenTicketItemRefStatus>();
        for (const item of items) {
          const status = latestKitchenStatus(item);
          if (status) next.set(item.id, status);
        }
        this.liveKitchenState.set(next);
      });
    });

    // The KDS stream is store-wide; only this account's tickets are merged.
    effect(() => {
      if (!this.hasKitchenLines()) return;
      untracked(() => this.kdsSse.connect());
    });
    effect(() => {
      const orderId = this.orderId();
      const tickets = this.kdsSse.tickets();
      if (!orderId) return;
      untracked(() => {
        const relevant = tickets.filter((ticket) => ticket.order_id === orderId);
        if (!relevant.length) return;
        const liveIds = new Set(this.items().filter((item) => item.cancelled_at == null).map((item) => item.id));
        let cancelledLive = false;
        this.liveKitchenState.update((prev) => {
          const next = new Map(prev);
          for (const ticket of relevant) {
            for (const row of ticket.items ?? []) {
              if (row.status === 'cancelled' && prev.get(row.order_item_id) !== 'cancelled' && liveIds.has(row.order_item_id)) {
                cancelledLive = true;
              }
              next.set(row.order_item_id, row.status as KitchenTicketItemRefStatus);
            }
          }
          return next;
        });
        // D9: a line cancelled by the kitchen or from the order leaves the account; reload so the amount and the
        // totals follow the badge (the row's `cancelled_at` comes with the attention).
        if (cancelledLive) this.refreshRequested.emit();
      });
    });
  }

  // ---------- Line state (shared rules) ----------

  /** Same kitchen rule as the backend `canDeliverItem` (shared util): a prepared dish routed to the KDS. */
  needsKitchen(item: StationServiceLine): boolean {
    return lineRequiresKitchen({
      isRestaurant: this.kitchenEnabled(),
      item_type: item.item_type,
      product_type: item.products?.product_type,
      skip_kds: item.skip_kds,
      fulfillment_destination: item.fulfillment_destination,
      latestKitchenStatus: this.liveKitchenState().get(item.id) ?? latestKitchenStatus(item),
    });
  }

  kitchenStatus(item: StationServiceLine): KitchenTicketItemRefStatus | null {
    return resolveKitchenStatus(item, this.liveKitchenState());
  }

  isDelivered(item: StationServiceLine): boolean {
    return item.delivered_at != null || this.kitchenStatus(item) === 'delivered';
  }

  /** Sent to the kitchen (any KDS row): same predicate as the backend remove guard. */
  isFired(item: StationServiceLine): boolean {
    return !!item.inventory_consumed_at_fire || this.kitchenStatus(item) != null;
  }

  /** Cancelled by the kitchen or from the order (D9): shown like the table (not charged, no actions). */
  isCancelled(item: StationServiceLine): boolean {
    return item.cancelled_at != null;
  }

  phase(item: StationServiceLine): LineServicePhase {
    return lineServicePhase({
      delivered: this.isDelivered(item),
      cancelled: item.cancelled_at != null,
      needsKitchen: this.needsKitchen(item),
      kitchenStatus: this.kitchenStatus(item),
    });
  }

  /** QUI-1366 — la barra (u otra estación) aún no lo marca listo en su pantalla. */
  awaitsStation(item: StationServiceLine): boolean {
    return awaitsStation({
      isDeliveryOnly: item.kitchen_ticket_items?.[0]?.is_delivery_only,
      kitchenStatus: this.kitchenStatus(item),
      physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen(),
    });
  }

  stationNameOf(item: StationServiceLine): string | null {
    return item.kitchen_ticket_items?.[0]?.kitchen_ticket?.kds?.name ?? null;
  }

  phaseLabel(item: StationServiceLine): string {
    const phase = this.phase(item);
    if (this.awaitsStation(item)) return awaitingStationLabel(this.stationNameOf(item));
    if (phase === 'in_kitchen' && this.kitchenStatus(item) === 'in_preparation') return 'En preparación';
    if (phase === 'to_deliver' && this.needsKitchen(item)) return 'Listo para entregar';
    if (phase === 'to_deliver' && this.autoDeliveringIds().has(item.id)) return 'Entregando…';
    return PHASE_LABEL[phase];
  }

  phaseVariant(item: StationServiceLine): BadgeVariant {
    const status = this.kitchenStatus(item);
    if (this.needsKitchen(item) && status && !this.isDelivered(item)) return kitchenStatusVariant(status);
    return PHASE_VARIANT[this.phase(item)];
  }

  canDeliver(item: StationServiceLine): boolean {
    if (!this.serviceActive() || this.autoDeliveringIds().has(item.id)) return false;
    return canDeliverLine({
      delivered: this.isDelivered(item),
      cancelled: item.cancelled_at != null,
      needsKitchen: this.needsKitchen(item),
      kitchenStatus: this.kitchenStatus(item),
      physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen(),
    });
  }

  canFire(item: StationServiceLine): boolean {
    return this.serviceActive() && this.phase(item) === 'to_fire';
  }

  deliverHint(item: StationServiceLine): string {
    if (this.awaitsStation(item)) return awaitingStationText(this.stationNameOf(item));
    return deliverHintFor(this.kitchenStatus(item));
  }

  /** Rental / extension time and the attention's own service carry no delivery state. */
  hasServiceState(item: StationServiceLine): boolean {
    return !item.service_line_kind && !item.is_main_service;
  }

  /** The API's own reason (`findOne` computes it with the rule `removeItem` applies); no client copy of the rule. */
  removeBlockedReason(item: StationServiceLine): string | null {
    return item.remove_blocked_reason ?? null;
  }

  ticketNumber(item: StationServiceLine): number | null {
    return item.kitchen_ticket_items?.[0]?.kitchen_ticket?.daily_number ?? null;
  }

  firedMinutes(item: StationServiceLine): number | null {
    const firedAt = item.kitchen_ticket_items?.[0]?.kitchen_ticket?.fired_at;
    if (!firedAt) return null;
    return Math.max(0, Math.floor((this.now() - new Date(firedAt).getTime()) / 60_000));
  }

  /** "Entregado 10:42 · Ana Pérez" — who and when (S1.2). */
  deliveredLabel(item: StationServiceLine): string | null {
    if (!item.delivered_at) return null;
    const date = new Date(item.delivered_at);
    if (!Number.isFinite(date.getTime())) return null;
    const options: Intl.DateTimeFormatOptions = panelHour({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    let time: string;
    try {
      time = new Intl.DateTimeFormat('es-CO', { ...options, ...(this.timezone() ? { timeZone: this.timezone()! } : {}) }).format(date);
    } catch {
      time = new Intl.DateTimeFormat('es-CO', options).format(date);
    }
    const user = item.delivered_by_user;
    const name = user ? `${user.first_name ?? ''} ${user.last_name ?? ''}`.trim() : '';
    return name ? `${time} · ${name}` : time;
  }

  lineTotalWithTax(item: StationServiceLine): number {
    return item.final_unit_price != null
      ? Math.round(Number(item.final_unit_price) * Number(item.quantity) * 100) / 100
      : Number(item.total_price);
  }

  unitPrice(item: StationServiceLine): number {
    return Number(item.final_unit_price ?? item.unit_price);
  }

  // ---------- Deliver ----------

  deliver(item: StationServiceLine): void {
    if (!this.canDeliver(item) || this.deliveringItemId() != null) return;
    this.deliveringItemId.set(item.id);
    this.api
      .deliverItem(this.sessionId(), item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session: unknown) => {
          this.deliveringItemId.set(null);
          this.toast.success(`${item.product_name} entregado.`);
          if (session) this.sessionChanged.emit(session);
          else this.refreshRequested.emit();
        },
        error: (error: unknown) => {
          this.deliveringItemId.set(null);
          this.toast.error(kitchenMutationErrorText(error));
        },
      });
  }

  // ---------- Fire to kitchen (same modal and endpoint as the table) ----------

  fireItem(item: StationServiceLine): void {
    if (!this.canFire(item)) return;
    this.openFire([item.id], item.id);
  }

  fireAllPending(): void {
    const ids = this.pendingFireLines().map((item) => item.id);
    if (!ids.length) return;
    this.openFire(ids, null);
  }

  private openFire(orderItemIds: number[], singleItemId: number | null): void {
    const orderId = this.orderId();
    if (!orderId) return;
    this.pendingFireIds.set(orderItemIds);
    this.firingItemId.set(singleItemId);
    this.kitchenPreview.set(null);
    this.kitchenPreviewLoading.set(true);
    this.kitchenConfirmOpen.set(true);
    this.kitchenService
      .previewFire({ order_id: orderId, order_item_ids: orderItemIds })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.kitchenPreview.set(preview);
          this.kitchenPreviewLoading.set(false);
        },
        error: (error: unknown) => {
          this.kitchenPreviewLoading.set(false);
          this.kitchenConfirmOpen.set(false);
          this.firingItemId.set(null);
          this.toast.error(kitchenMutationErrorText(error));
        },
      });
  }

  onKitchenConfirmed(event: FireConfirmPayload | FireItemExclusion[]): void {
    const ids = this.pendingFireIds();
    const orderId = this.orderId();
    if (!ids.length || !orderId) return;
    this.kitchenConfirmOpen.set(false);
    this.isFiring.set(true);
    this.kitchenService
      .fireOrderItems(buildFireOrderItemsPayload(orderId, ids, event))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.isFiring.set(false);
          this.firingItemId.set(null);
          this.pendingFireIds.set([]);
          announceFireResult(res, this.toast, this.kitchenTicketPrint);
          this.refreshRequested.emit();
        },
        error: (error: unknown) => {
          this.isFiring.set(false);
          this.firingItemId.set(null);
          this.toast.error(kitchenMutationErrorText(error));
        },
      });
  }

  onKitchenCancelled(): void {
    this.kitchenConfirmOpen.set(false);
    this.kitchenPreview.set(null);
    this.pendingFireIds.set([]);
    this.firingItemId.set(null);
  }

  // ---------- Cancel a delivered product (QUI-1440, same window as the order detail and the table) ----------

  /** Delivered with a balance still due: it is cancelled, not refunded. */
  deliveredCancellable(item: StationServiceLine): boolean {
    return (
      this.serviceActive() &&
      this.hasServiceState(item) &&
      item.delivered_at != null &&
      !item.cancelled_at &&
      this.account()?.delivered_cancel === 'available'
    );
  }

  requestCancelDelivered(item: StationServiceLine): void {
    const orderId = this.orderId();
    if (!orderId || !this.mayCancelDelivered() || !this.deliveredCancellable(item)) return;
    const account = this.account();
    const maxUnits = partialCancelMaxUnits(item, account);
    this.deliveredCancellation.set({
      orderId,
      itemId: item.id,
      itemName: item.product_name,
      quantity: Number(item.quantity) || 1,
      maxUnits,
      partialNotice: partialCancelPromoNotice(item, account),
      currentTotal: Number(account?.grand_total ?? 0),
      // The server previews the whole line only: with units to choose, that total could be wrong.
      serverPreview: maxUnits === 1,
    });
  }

  onDeliveredRefundRequired(message: string): void {
    this.deliveredCancellation.set(null);
    this.toast.warning(message);
    this.refreshRequested.emit();
  }

  requestRemove(item: StationServiceLine): void {
    if (!this.editable() || this.removeBlockedReason(item)) return;
    this.removeRequested.emit(item.id);
  }
}

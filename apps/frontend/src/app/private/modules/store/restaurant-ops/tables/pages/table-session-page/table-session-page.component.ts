import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  OnInit,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { PaymentReceiptControlComponent } from '../../../../payment-center/components/payment-receipt-control/payment-receipt-control.component';
import {
  PAYMENT_CONFIRM_BY_CASHIER,
  canConfirmTablePayments,
} from '../../../../../../../core/utils/payment-confirm-permission.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize, forkJoin, interval, Observable, switchMap, tap } from 'rxjs';
import {
  CardComponent,
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
  BadgeComponent,
  BadgeVariant,
  ButtonComponent,
  IconComponent,
  ToastService,
  SpinnerComponent,
  DialogService,
  DropdownComponent,
  ModalComponent,
  ItemCancellationModalComponent,
  AlertBannerComponent,
  cancellationTypeForDestination,
  partialCancelFields,
  partialCancelMaxUnits,
  partialCancelPromoNotice,
} from '../../../../../../../shared/components/index';
import type { ItemCancellationSubmit } from '../../../../../../../shared/components/index';
import { CANCEL_REASON_PRESETS } from '../../../../../../../shared/constants/cancel-reasons.constant';
import {
  TimelineStep,
  TimelineVariant,
} from '../../../../../../../shared/components/timeline/timeline.interfaces';
import { CurrencyPipe } from '../../../../../../../shared/pipes/index';
import { kitchenStatusVariant } from '../../../../../../../shared/utils/status-tone.util';
import {
  Table,
  TableSession,
  TableSessionOrderItem,
  TableSessionAddItem,
  TableStatus,
  KitchenTicketItemRefStatus,
  PaymentPendingView,
  TransferResult,
  SplitResult,
  TableOrderReassignmentEvidence,
} from '../../interfaces';
import {
  TablesService,
  InformalNotesConflictError,
} from '../../services/tables.service';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import {
  KitchenTicketsService,
  KdsSseService,
} from '../../../kds/services';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import type {
  FireConfirmPayload,
  FireItemExclusion,
  FirePreview,
} from '../../../kds/interfaces';
import { KitchenConfirmModalComponent } from '../../../kds/components/kitchen-confirm-modal/kitchen-confirm-modal.component';
import {
  awaitingStationLabel,
  awaitingStationText,
  awaitsStation,
  canDeliverLine,
  deliverHintFor,
  kitchenLineLabel,
  latestKitchenStatus,
  lineServicePhase,
  LineServicePhase,
  resolveKitchenStatus,
} from '../../../kds/utils/order-item-service-state.util';
import { kitchenMutationErrorText } from '../../../kds/utils/kitchen-mutation-error.util';
import { announceFireResult, announceRecipeGaps, buildFireOrderItemsPayload } from '../../../kds/utils/kitchen-fire.util';
import { readInsufficientStockItems } from '../../../../../../../core/utils/parse-api-error';
import { formatStockShortageSummary } from '../../../../../../../core/utils/stock-shortage.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { resolvePosLayout } from '../../../../../../../core/utils/layout-mode.util';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
// QUI-1303: «Finalizar orden» tras cerrar una mesa cobrada con todo entregado.
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import {
  AddItemsAccountLine,
  AddItemsModalComponent,
} from '../../components/add-items-modal/add-items-modal.component';
import {
  GroupedTableItem,
  TableItemGroupsComponent,
} from '../../components/table-item-groups/table-item-groups.component';
import {
  TableItemLineAction,
  TableItemLineComponent,
  TableItemLineRemove,
  TableItemLineStatus,
  TableItemLineView,
} from '../../components/table-item-line/table-item-line.component';
import { isPastPrepTime } from '../../../kds/utils/kds-urgency.util';
import { isCounting } from '../../../kds/utils/kds-ticket-times.util';
import { elapsedLabel } from '../../utils/my-deliveries.util';
import { SplitAccountsPanelComponent } from '../../components/split-accounts-panel/split-accounts-panel.component';
import { SplitOrderModalComponent } from '../../components/split-order-modal/split-order-modal.component';
import {
  TablePaymentModalComponent,
  TablePaymentSubmit,
  TablePaymentConfirmSubmit,
} from '../../components/table-payment-modal/table-payment-modal.component';
import { AssignCustomerModalComponent } from '../../components/assign-customer-modal/assign-customer-modal.component';
import { QuickStatusModalComponent } from '../../components/quick-status-modal/quick-status-modal.component';
import { TransferTableModalComponent } from '../../components/transfer-table-modal/transfer-table-modal.component';
import { RoomChargeModalComponent } from '../../../../hospitality/reservations/components/room-charge-modal/room-charge-modal.component';
import { LodgingReservationsService } from '../../../../hospitality/reservations/services/lodging-reservations.service';
import { InHouseRoom } from '../../../../hospitality/reservations/interfaces/folio.interface';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';

/** Un producto de la cuenta, listo para pintar su línea (QUI-1346). */
interface SessionLine {
  item: TableSessionOrderItem;
  view: TableItemLineView;
  action: TableItemLineAction | null;
  remove: TableItemLineRemove | null;
}

/** One entry of the `Opciones` overflow menu (desktop dropdown + mobile action sheet). */
interface SecondaryAction {
  id:
    | 'pay'
    | 'split'
    | 'room-charge'
    | 'transfer'
    | 'reassign'
    | 'customer'
    | 'table-status'
    | 'history'
    | 'close';
  label: string;
  icon: string;
  disabled?: boolean;
  /** Motivo visible cuando está deshabilitada. */
  disabledReason?: string;
  danger?: boolean;
}

/**
 * Open-check / table administration page (zona A — administración de una mesa).
 *
 * The sticky header keeps ONLY the core flow: native back button, "Agregar
 * items", and (when `restaurant.enable_table_checkout` is ON) "Cobrar".
 * Everything else moved to context:
 *  - Resumen card → secondary actions (dividir, cambiar estado, asignar
 *    cliente, cerrar mesa) + the assigned customer + payment status.
 *  - Items card → per-dish actions: fire a single item, kitchen-state
 *    badge, "marcar entregado"; plus one "Enviar todos a cocina" button.
 *
 * Real-time kitchen state: subscribes to the store-wide KDS SSE stream and
 * filters by this session's `order_id`, merging ticket events into a
 * Map<order_item_id, status>. Badges derive from that map (live) with a
 * fallback to the `kitchen_ticket_items` carried by the findOne contract.
 * Degrades gracefully if SSE fails (polling/manual mode handled by the
 * shared `KdsSseService`).
 */
@Component({
  selector: 'app-table-session-page',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    StickyHeaderComponent,
    CardComponent,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    SpinnerComponent,
    DropdownComponent,
    ModalComponent,
    PaymentReceiptControlComponent,
    ItemCancellationModalComponent,
    CurrencyPipe,
    AddItemsModalComponent,
    TableItemGroupsComponent,
    TableItemLineComponent,
    SplitOrderModalComponent,
    SplitAccountsPanelComponent,
    TablePaymentModalComponent,
    AssignCustomerModalComponent,
    KitchenConfirmModalComponent,
    QuickStatusModalComponent,
    TransferTableModalComponent,
    RoomChargeModalComponent,
    AlertBannerComponent,
  ],
  templateUrl: './table-session-page.component.html',
  styleUrl: './table-session-page.component.scss',
})
export class TableSessionPageComponent implements OnInit {
  private readonly tablesService = inject(TablesService);
  private readonly kitchenService = inject(KitchenTicketsService);
  private readonly posTicket = inject(PosTicketService);
  protected readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  private readonly kdsSse = inject(KdsSseService);
  private readonly adminTablesSse = inject(AdminTablesSseService);
  private readonly settingsFacade = inject(StoreSettingsFacade);
  // C.7 (§5.3) — par del .html: la nota informativa necesita el gate fiscal.
  private readonly authFacade = inject(AuthFacade);
  private readonly toastService = inject(ToastService);
  private readonly dialogService = inject(DialogService);
  private readonly storeOrdersService = inject(StoreOrdersService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly panelHistory = inject(PanelHistoryService);
  private readonly destroyRef = inject(DestroyRef);

  readonly session = signal<TableSession | null>(null);
  readonly waiterName = computed(() => {
    const waiter = this.session()?.table?.waiter;
    return waiter ? `${waiter.first_name} ${waiter.last_name}`.trim() : null;
  });
  private readonly paidFromSseSessionId = signal<number | null>(null);
  readonly isLoading = signal(false);
  readonly isAddItemsOpen = signal(false);
  readonly isSplitOpen = signal(false);
  readonly hasFinancialSplit = signal(false);
  /** Cuentas de la división activa (null = no se conoce o no hay división). */
  readonly financialSplitAccountCount = signal<number | null>(null);
  /** Null until the order detail proves the closed check has no financial blockers. */
  readonly reassignmentEvidence = signal<TableOrderReassignmentEvidence | null>(null);
  readonly reassignmentFloorLoaded = signal(false);
  /** QUI-1343 — todas las cuentas de la división activa están pagadas. */
  readonly financialSplitSettled = signal(false);
  readonly splitRefreshKey = signal(0);
  readonly isPayOpen = signal(false);
  readonly isAssignCustomerOpen = signal(false);
  readonly isAddingItems = signal(false);
  readonly isFiring = signal(false);
  readonly firingItemId = signal<number | null>(null);
  /**
   * QUI-652 — spinner de la línea que se está entregando por el seam de mesa.
   * La entrega se dirige al item, no al ticket compartido con otros platos.
   */
  readonly deliveringItemId = signal<number | null>(null);
  /**
   * QUI-1396 — líneas que se muestran entregadas mientras responde el servidor.
   * Solo platos cuyo inventario ya se descontó en cocina: su entrega no mueve
   * existencias ni dinero. Si el servidor la rechaza, la línea vuelve atrás.
   */
  private readonly deliveringNow = signal<ReadonlySet<number>>(new Set());
  /**
   * QUI-655 — estado del modal de confirmacion de cocina. `pendingFireIds`
   * sobrevive al modal porque el confirm necesita los MISMOS ids que se
   * previsualizaron.
   */
  readonly kitchenConfirmOpen = signal(false);
  readonly kitchenPreview = signal<FirePreview | null>(null);
  readonly kitchenPreviewLoading = signal(false);
  private readonly pendingFireIds = signal<number[]>([]);
  private readonly pendingFireSingleId = signal<number | null>(null);
  readonly isSplitting = signal(false);
  readonly isClosing = signal(false);
  readonly isPaying = signal(false);
  readonly isAssigningCustomer = signal(false);
  /** Order-item id currently being removed (drives the per-row spinner). */
  readonly removingItemId = signal<number | null>(null);
  /** Order-item id whose note is currently being updated. */
  readonly updatingNoteItemId = signal<number | null>(null);
  /** QUI-898 — borrador local de las notas de la mesa (null = sin editar). */
  readonly informalNotesDraft = signal<string | null>(null);
  /**
   * QUI-1032 — versión de la nota sobre la que el mesero empezó su borrador.
   * Se fija con la primera modificación y viaja como `expected_version` al
   * guardar. No se lee en vivo de la sesión: cualquier refresco (agregar un
   * ítem, entregar un plato, SSE, pago) puede traer una versión nueva escrita
   * por otro mesero, y guardar contra esa pisaría una nota que nunca vio.
   * Al resolver el conflicto pasa a la versión del servidor; al guardar con
   * éxito o descartar el borrador vuelve a `null`.
   */
  readonly informalNotesBaseVersion = signal<number | null>(null);
  readonly isSavingInformalNotes = signal(false);
  /** QUI-1345 — ventana «Nota de la mesa», abierta desde el ícono del resumen. */
  readonly isInformalNotesOpen = signal(false);
  /** La mesa ya tiene nota guardada: el ícono se ve marcado. */
  readonly hasInformalNotes = computed(() => !!this.session()?.informal_notes?.trim());
  readonly informalNotesButtonLabel = computed(() => {
    if (this.isClosed()) return 'Ver la nota de la mesa';
    return this.hasInformalNotes()
      ? 'Ver o editar la nota de la mesa'
      : 'Agregar nota a la mesa';
  });
  readonly informalNotesMaxLength = 2000;
  readonly informalNotesText = computed(
    () => this.informalNotesDraft() ?? this.session()?.informal_notes ?? '',
  );
  readonly informalNotesDirty = computed(
    () =>
      this.informalNotesText().trim() !==
      (this.session()?.informal_notes ?? '').trim(),
  );
  /**
   * QUI-1032 — el último guardado chocó (409) con la nota que guardó otro
   * mesero. Mientras esté en `true` se muestra la nota vigente del servidor
   * junto al borrador y «Guardar notas» queda bloqueado hasta que el mesero
   * elija «Usar la nota actual» o «Combinar»: así nunca se pisa a ciegas una
   * nota que no vio.
   */
  readonly informalNotesConflict = signal(false);
  /** QUI-1032 — nota vigente en el servidor (la que se muestra en el conflicto). */
  readonly informalNotesServerText = computed(
    () => this.session()?.informal_notes ?? '',
  );
  readonly informalNotesTooLong = computed(
    () => this.informalNotesText().length > this.informalNotesMaxLength,
  );
  readonly canSaveInformalNotes = computed(
    () =>
      this.informalNotesDirty() &&
      !this.isSavingInformalNotes() &&
      !this.informalNotesConflict() &&
      !this.informalNotesTooLong(),
  );
  /**
   * D.4 — objetivo del modal compartido "Destino del plato" (solo preparados;
   * el resto conserva el flujo confirm+prompt). `null` = modal cerrado.
   */
  readonly cancellationTarget = signal<TableSessionOrderItem | null>(null);
  /** Error de red del último submit; se muestra dentro del modal sin cerrarlo. */
  readonly cancellationError = signal<string | null>(null);
  readonly cancellationModalOpen = computed(() => this.cancellationTarget() !== null);
  /** QUI-1333 — unidades elegibles: >1 muestra el selector del modal. */
  readonly cancellationMaxUnits = computed(() =>
    partialCancelMaxUnits(this.cancellationTarget(), this.session()?.order),
  );
  /** QUI-1333 r3 — promoción/descuento: solo se cancela la línea entera. */
  readonly cancellationPartialNotice = computed(() =>
    partialCancelPromoNotice(this.cancellationTarget(), this.session()?.order),
  );
  readonly cancellationQuantity = signal(1);
  readonly cancellationTitle = computed(() => {
    const item = this.cancellationTarget();
    return item && this.isPrepared(item) ? 'Destino del plato' : 'Cancelar ítem';
  });
  readonly cancellationPreparedFired = computed(
    () => this.cancellationTarget()?.inventory_consumed_at_fire === true,
  );
  readonly cancellationAutoRestorePending = computed(() => {
    const item = this.cancellationTarget();
    return !!item && this.cancellationPreparedFired() &&
      this.kitchenStatusFor(item) === 'pending';
  });
  readonly cancellationNeedsDisposition = computed(() =>
    this.cancellationPreparedFired() && !this.cancellationAutoRestorePending(),
  );
  /**
   * D.4 — mesa NO pasa preview: el GET de sesión no trae `order_item_taxes`
   * por línea ni `tip_*` de la orden, así que el espejo no puede correr
   * exacto y el modal muestra la nota de total actual. Mismo componente,
   * sin inventar el impuesto de la línea.
   */
  readonly mesaCancellationPreview = signal<null>(null);

  /**
   * Clock tick (ms), refreshed every 60s. Drives `elapsedSinceOpen` and
   * `elapsedLabel` without a per-row `setInterval` — a single ticker for
   * the whole page, cleaned up via `takeUntilDestroyed` in the constructor.
   */
  private readonly now = signal(Date.now());

  /** `···` overflow menu — desktop dropdown / mobile action sheet. */
  readonly isActionsSheetOpen = signal(false);
  /** Quick-status modal (table status change + history). */
  readonly isQuickStatusOpen = signal(false);
  readonly statusModalShowsHistory = signal(false);
  /** Transfer modal (cambiar de mesa / swap de cuentas). */
  readonly isTransferOpen = signal(false);
  readonly tableMoveMode = signal<'transfer' | 'reassign'>('transfer');

  // ── Pending payments (E2 — staff confirmation) ────────────────────
  /** Pending manual payments for the order backing this session. */
  readonly pendingPayments = signal<PaymentPendingView[]>([]);
  /** QUI-1351 — pagos ya recibidos: se les puede adjuntar el comprobante después. */
  readonly receivedPayments = signal<PaymentPendingView[]>([]);
  /** Solo confirma quien maneja caja; los demás leen «Lo confirma caja». */
  readonly canConfirmPayments = computed(() => canConfirmTablePayments(this.authFacade));
  protected readonly confirmedByCashier = PAYMENT_CONFIRM_BY_CASHIER;
  /** QUI-1347 — ventana con la lista, abierta desde el aviso del resumen. */
  readonly isPendingPaymentsOpen = signal(false);
  readonly isLoadingPendingPayments = signal(false);
  readonly isConfirmOpen = signal(false);
  readonly pendingConfirmPayment = signal<PaymentPendingView | null>(null);
  readonly isConfirmingPayment = signal(false);

  /**
   * Live kitchen state merged from SSE: order_item_id → kitchen status.
   * Seeded/refreshed from `kitchen_ticket_items` on every findOne, then
   * upserted by KDS ticket events that touch this order.
   */
  private readonly liveKitchenState = signal<
    Map<number, KitchenTicketItemRefStatus>
  >(new Map());

  // ── Derived state ─────────────────────────────────────────────────────

  readonly items = computed<TableSessionOrderItem[]>(
    () => this.session()?.order?.order_items ?? [],
  );

  /**
   * Líneas vivas de la cuenta para el selector "Agregar a la cuenta": el motor
   * cotiza la cuenta completa (compra mínima, monto fijo y tope ya consumidos).
   */
  readonly accountLines = computed<AddItemsAccountLine[]>(() =>
    this.items()
      .filter((item) => !item.cancelled_at)
      .map((item) => ({
        product_id: item.product_id ?? null,
        list_total:
          Number(
            item.total_before_discount ??
              item.final_total_price ??
              item.total_price ??
              0,
          ) || 0,
        has_discount: item.discounted_total_price != null,
      })),
  );

  readonly orderTotal = computed(() =>
    Number(this.session()?.order?.grand_total ?? 0),
  );

  readonly orderSubtotal = computed(() =>
    Number(this.session()?.order?.subtotal_amount ?? 0),
  );

  readonly orderTax = computed(() =>
    Number(this.session()?.order?.tax_amount ?? 0),
  );

  /** Base bruta de productos para la propina: subtotal + IVA de la orden. */
  readonly tipBase = computed(() => this.orderSubtotal() + this.orderTax());

  readonly orderDiscount = computed(() =>
    Number(this.session()?.order?.discount_amount ?? 0),
  );

  /** Average spend per guest (`orderTotal / guest_count`, floor 1 guest). */
  readonly perGuestAverage = computed(() => {
    const guests = Math.max(1, this.session()?.guest_count ?? 1);
    return this.orderTotal() / guests;
  });

  /**
   * C.7 (§5.3, base gross) — nota informativa fuera de la aritmética, sólo
   * con desglose respaldado (fail-closed: sin respaldo no hay fila fiscal).
   */
  readonly showTableVatNote = computed(
    () => this.authFacade.printsVatBreakdown() && this.orderTax() > 0,
  );

  readonly hasPendingPaymentsNotice = computed(
    () => !this.isClosed() && this.pendingPayments().length > 0,
  );

  /**
   * Elapsed since the session opened, degrading by magnitude so a stale
   * table never reads as "482 h 26 min": `< 1h` → "X min", `< 48h` →
   * "X h Y min", `>= 48h` → "X d Y h". Re-evaluates every 60s off the
   * shared `now` ticker.
   */
  readonly elapsedSinceOpen = computed(() => {
    const openedAt = this.session()?.opened_at;
    if (!openedAt) return '—';
    const diffMs = this.now() - new Date(openedAt).getTime();
    return this.formatElapsedMinutes(Math.max(0, Math.floor(diffMs / 60000)));
  });

  private formatElapsedMinutes(totalMinutes: number): string {
    if (totalMinutes < 60) {
      return `${totalMinutes} min`;
    }
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours < 48) {
      return `${hours} h ${minutes} min`;
    }
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return `${days} d ${remHours} h`;
  }

  readonly customer = computed(() => this.session()?.order?.customer ?? null);

  /**
   * carril D / lina — D1: alias del cliente cuando la venta es anónima pero
   * etiquetada (ej. "Mesa 5", "Para llevar"). Persistido en
   * `orders.customer_alias` (schema.prisma:1445, XOR con `customer_id`).
   * Se renderiza SOLO (sin etiqueta "CF" adyacente) en lugar del nombre
   * del cliente cuando este último está ausente, exactamente como pidió
   * el dueño: el alias existe precisamente para que el mesero no vea una
   * fila anónima.
   */
  readonly customerAlias = computed(
    () => this.session()?.order?.customer_alias ?? null,
  );

  readonly customerName = computed(() => {
    const c = this.customer();
    if (c) {
      // Hay cliente formal: gana el nombre sobre cualquier alias.
      return `${c.first_name} ${c.last_name}`.trim();
    }
    const alias = this.customerAlias();
    if (alias && alias.trim()) {
      // Sin cliente formal pero con alias: alias solo, sin "CF".
      return alias.trim();
    }
    // Sin cliente ni alias: consumidor final explícito.
    return 'Consumidor Final';
  });

  /**
   * Is the given order item a `prepared` dish (eligible for the kitchen
   * flow)? Backed by the `item_type` snapshot exposed by the backend
   * in `TableSessionView.order_items[].item_type`. Items without the
   * snapshot (legacy payloads) are treated as non-dish — the kitchen
   * controls stay hidden, never the other way around.
   */
  isPrepared(item: TableSessionOrderItem): boolean {
    return item.item_type === 'prepared';
  }

  /** QUI-1278 — producto que no se prepara con fila «Por entregar» en el KDS. */
  isKdsDelivery(item: TableSessionOrderItem): boolean {
    const row = item.kitchen_ticket_items?.[0];
    // El aviso de cocina puede llegar antes que la cuenta con la fila nueva.
    return row ? row.is_delivery_only === true : this.liveKdsDeliveryIds().has(item.id);
  }

  private readonly liveKdsDeliveryIds = computed<ReadonlySet<number>>(() => {
    const orderId = this.session()?.order?.id;
    return new Set(
      this.kdsSse
        .tickets()
        .filter((ticket) => ticket.order_id === orderId)
        .flatMap((ticket) => ticket.items ?? [])
        .filter((row) => row.is_delivery_only === true)
        .map((row) => row.order_item_id),
    );
  });

  /** QUI-1366 — la barra (u otra estación) aún no lo marca listo en su pantalla. */
  awaitsStation(item: TableSessionOrderItem): boolean {
    return awaitsStation({
      isDeliveryOnly: this.isKdsDelivery(item),
      kitchenStatus: this.kitchenStatusFor(item),
      physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen(),
    });
  }

  private stationNameOf(item: TableSessionOrderItem): string | null {
    return item.kitchen_ticket_items?.[0]?.kitchen_ticket?.station_name ?? null;
  }

  /** Pending items that are also `prepared` and still alive (visible kitchen targets). */
  private readonly pendingPreparedItems = computed<TableSessionOrderItem[]>(() =>
    this.items().filter(
      (it) => this.isPrepared(it) && !it.cancelled_at && !this.isItemFired(it),
    ),
  );

  /** True when at least one prepared dish is still pending fire. */
  readonly hasUnfiredItems = computed(() => this.pendingPreparedItems().length > 0);

  readonly isClosed = computed(() => !!this.session()?.closed_at);

  /**
   * carril D / lina — D1: la mesa fue pagada en POS (cobrada) pero NO
   * cerrada todavía. La fuente de verdad es `table_sessions.paid_at`
   * (migration `20260901120000_table_session_paid_at`); se persiste
   * dentro del `$transaction` del pago para que un rollback no deje
   * un `paid_at` fantasma.
   *
   * La mesa sigue `occupied` hasta que el mesero ejecute `closeSession`
   * (canónico), pero el frontend de mesa y el floor-map pintan el badge
   * "Pagada" sin esperar al cierre explícito.
   */
  readonly isPaid = computed(() => {
    const session = this.session();
    return !!session?.paid_at || (session != null && this.paidFromSseSessionId() === session.id);
  });

  /** Una venta reembolsada no se vuelve a cobrar: se cierra y se abre otra. */
  get accountPaidReason(): string {
    return this.session()?.order?.state === 'refunded'
      ? 'La cuenta se reembolsó. Cierra la mesa y ábrela de nuevo para cobrar.'
      : 'La cuenta ya está pagada';
  }
  readonly partiallyPaidRoomReason = 'La cuenta ya tiene pagos: cobra lo que falta';

  /**
   * QUI-1343 — no queda nada por cobrar. Manda el SALDO, no `paid_at`: esa marca
   * queda puesta aunque después se agreguen productos. Dividida, cuando todas
   * sus cuentas están pagadas.
   */
  readonly isAccountSettled = computed(() => {
    if (this.hasFinancialSplit()) return this.financialSplitSettled();
    const order = this.session()?.order;
    if (order?.balance_due == null) return this.isPaid();
    return order.has_settled_payment === true && order.balance_due <= 0.01;
  });

  /** Lo que falta cuando la cuenta ya tiene pagos; 0 si no aplica. */
  readonly pendingBalance = computed(() => {
    const order = this.session()?.order;
    if (this.hasFinancialSplit() || !order?.has_settled_payment) return 0;
    const due = order.balance_due ?? 0;
    return due > 0.01 ? due : 0;
  });

  /**
   * «Pagada» en pantalla. `paid_at` puede ser de un pago ya anulado: si no hay
   * pagos y se debe la cuenta, no se muestra pagada junto a «Cobrar» activo.
   * Un pago en línea completo no deja `paid_at`: manda el saldo.
   */
  readonly showsAsPaid = computed(() => {
    if (this.isAccountSettled()) return true;
    if (!this.isPaid() || this.pendingBalance() > 0) return false;
    const order = this.session()?.order;
    return this.hasFinancialSplit()
      || order?.has_settled_payment !== false
      || (order.balance_due ?? 0) <= 0.01;
  });

  /** Monto del cobro: el total, o solo lo que falta si ya hubo pagos. */
  readonly amountToCharge = computed(() => this.pendingBalance() || this.orderTotal());

  /**
   * QUI-1362 — propina que quedó en el total después de anular el cobro. Sin
   * pagos vigentes, una propina nueva la reemplaza en vez de sumarse.
   */
  readonly voidedTip = computed(() => {
    const order = this.session()?.order;
    return order?.has_settled_payment === false ? Number(order.tip_amount ?? 0) || 0 : 0;
  });

  /**
   * QUI-1343 — el servidor solo agrega productos a una cuenta sin cobrar. Se
   * dice antes de elegirlos, no con un error al guardar.
   */
  readonly addItemsBlockedReason = computed<string | null>(() => {
    if (this.hasFinancialSplit()) return this.splitLockedAddReason;
    const state = this.session()?.order?.state;
    return this.isAccountSettled() && state != null && state !== 'draft'
      ? 'La cuenta ya se cobró. Cierra la mesa y ábrela de nuevo para agregar productos.'
      : null;
  });

  /** Por qué no se puede confirmar un pago del comensal; `null` si se puede. */
  confirmBlockedReason(payment: PaymentPendingView): string | null {
    if (!this.canConfirmPayments()) return PAYMENT_CONFIRM_BY_CASHIER;
    if (this.isAccountSettled()) return this.accountPaidReason;
    const due = this.session()?.order?.balance_due;
    return due != null && Number(payment.amount) > due + 0.01
      ? 'Este pago supera lo que falta por cobrar. Usa «Cobrar».'
      : null;
  }

  /** Conservative UI gate; the backend re-reads all evidence under lock. */
  readonly canReassignClosedOrder = computed(() => {
    const session = this.session();
    const evidence = this.reassignmentEvidence();
    if (!session?.closed_at || !session.order || !session.table || this.isPaid() || this.hasFinancialSplit()) return false;
    if (!evidence || evidence.id !== session.order_id || !this.reassignmentFloorLoaded()) return false;
    if (this.tablesService.floorTables().some((table) =>
      table.active_session?.order_id === session.order_id)) return false;
    // add-items on a table session accepts only draft orders. Other backend-
    // eligible states are intentionally hidden until that flow supports them.
    if (session.order.state !== 'draft' || evidence.state !== 'draft') return false;
    if (evidence.active_financial_split_id != null || Number(evidence.total_paid) !== 0) return false;
    if (!Array.isArray(evidence.payments) || !Array.isArray(evidence.invoices)) return false;
    // The orders detail returns only its latest invoice. Any invoice row is
    // treated as uncertain and hidden here; the backend remains authoritative.
    if (evidence.invoices.length > 0) return false;
    return !evidence.payments.some((payment) =>
      ['succeeded', 'captured', 'partially_refunded', 'refunded'].includes(payment.state));
  });

  /** Reads `restaurant.enable_table_checkout` (loose JSON slice). */
  readonly checkoutEnabled = computed(
    () => this.settingsFacade.settings()?.restaurant?.enable_table_checkout === true,
  );

  /**
   * QUI-1321 — «Buscar productos por categorías»: ajuste de la tienda
   * (`restaurant.table_search_by_categories`). Apagado/ausente => el modal de
   * agregar productos busca y lista productos como siempre.
   */
  readonly searchByCategoriesEnabled = computed(
    () => this.settingsFacade.settings()?.restaurant?.table_search_by_categories === true,
  );
  /** QUI-1224 (36A): con el POS en tabla, este modal también lista en filas. */
  readonly tableLayoutEnabled = computed(
    () => resolvePosLayout(this.settingsFacade.settings()?.pos) === 'table',
  );

  /** Normalized table name avoiding duplicate "Mesa Mesa X" */
  readonly tableName = computed(() => {
    const raw = this.session()?.table?.name;
    if (!raw) return null;
    const trimmed = raw.trim();
    if (/^mesa\b/i.test(trimmed)) {
      return trimmed;
    }
    return `Mesa ${trimmed}`;
  });

  /**
   * Number of `prepared` items still pending fire-to-kitchen. Non-dish
   * items (bottled water, retail add-ons) are intentionally excluded —
   * they do not go through the kitchen flow.
   */
  readonly pendingCount = computed(() => this.pendingPreparedItems().length);

  /**
   * Mesa actual como origen del transfer, en `Table` mínimo: la sesión
   * solo trae la proyección `{ id, name, zone, status }`, así que el
   * resto viaja en nulos (el modal solo lee `id`/`name`/estado).
   */
  readonly transferSourceTable = computed<Table | null>(() => {
    const s = this.session();
    const t = s?.table;
    if (!s || !t) return null;
    return {
      id: t.id,
      store_id: s.store_id,
      name: t.name,
      zone: t.zone,
      capacity: null,
      status: (t.status as TableStatus) ?? 'occupied',
      pos_x: null,
      pos_y: null,
      created_at: s.opened_at,
      updated_at: s.opened_at,
    };
  });

  /** Current table status (drives the collapsed status timeline). */
  readonly tableStatus = computed<TableStatus | null>(
    () => (this.session()?.table?.status as TableStatus) ?? null,
  );

  /** Table status as a Spanish label — feeds the sticky header's `badgeText`. */
  readonly tableStatusLabel = computed(() => {
    const status = this.tableStatus();
    return status ? TablesService.statusLabel(status) : '';
  });

  /** Maps the table status to the sticky header's fixed badge color palette. */
  readonly tableStatusBadgeColor = computed<StickyHeaderBadgeColor>(() => {
    switch (this.tableStatus()) {
      case 'occupied':
        return 'yellow';
      case 'available':
        return 'green';
      case 'reserved':
        return 'blue';
      case 'cleaning':
        return 'gray';
      default:
        return 'gray';
    }
  });

  /**
   * Table status as a collapsed-timeline (reuses the shared `app-timeline`,
   * same component the order-details page uses). The lifecycle is presented
   * in the natural order available → reserved → occupied → cleaning; the
   * current status is `current`, prior ones `completed`, later ones
   * `upcoming`. `cleaning` is flagged as a `terminal/warning` step so it
   * reads as the closing/turnover stage.
   */
  readonly tableStatusSteps = computed<TimelineStep[]>(() => {
    const current = this.tableStatus();
    const order: TableStatus[] = [
      'available',
      'reserved',
      'occupied',
      'cleaning',
    ];
    const currentIdx = current ? order.indexOf(current) : -1;
    return order.map((status, i) => {
      let stepStatus: TimelineStep['status'];
      if (currentIdx === -1) {
        stepStatus = 'upcoming';
      } else if (i < currentIdx) {
        stepStatus = 'completed';
      } else if (i === currentIdx) {
        stepStatus = status === 'cleaning' ? 'terminal' : 'current';
      } else {
        stepStatus = 'upcoming';
      }
      const variant: TimelineVariant =
        status === 'cleaning' && i === currentIdx ? 'warning' : 'default';
      return {
        key: status,
        label: TablesService.statusLabel(status),
        status: stepStatus,
        variant,
      };
    });
  });

  /**
   * Primary action in the sticky header: `Cerrar mesa`.
   * Secondary / contextual actions (Cobrar, Dividir cuenta, Asignar cliente, etc.)
   * live inside `secondaryActions()`'s dropdown menu.
   */
  readonly headerActions = computed<StickyHeaderActionButton[]>(() => {
    return [
      // QUI-1302 (hotfix 18-dic): acceso directo al detalle de la orden de la
      // sesión. Solo visible cuando la sesión ya tiene orden.
      {
        id: 'view-order',
        label: 'Ver orden',
        icon: 'file-text',
        variant: 'secondary',
        visible: !!this.session()?.order_id,
      },
      {
        id: 'close',
        label: 'Cerrar mesa',
        icon: 'lock',
        variant: 'danger',
        disabled: this.isClosed(),
        title: this.isClosed()
          ? 'La mesa ya está cerrada'
          : 'Cerrar la mesa y finalizar la sesión',
      },
    ];
  });

  /**
   * Advanced actions grouped in the `Opciones` dropdown menu — a single source
   * of truth consumed by BOTH the desktop `app-dropdown` (projected into
   * the sticky header's `[actions-extra]` slot) and the mobile action
   * sheet (`app-modal`). A closed, eligible check keeps only reassignment.
   */
  readonly secondaryActions = computed<SecondaryAction[]>(() => {
    if (this.isClosed()) {
      return this.canReassignClosedOrder()
        ? [{ id: 'reassign', label: 'Volver a asignar mesa', icon: 'arrow-right-left' }]
        : [];
    }
    const actions: SecondaryAction[] = [];
    const settled = this.isAccountSettled();
    const paidReason = settled ? this.accountPaidReason : undefined;

    if (this.checkoutEnabled()) {
      const split = this.hasFinancialSplit();
      // «Ver cuentas» sigue disponible en una división ya pagada.
      const splitBlocked = settled && !split;
      actions.push(
        {
          id: 'pay',
          label: split ? 'Cobrar cuentas' : 'Cobrar',
          icon: 'credit-card',
          disabled: this.items().length === 0 || settled,
          disabledReason: paidReason,
        },
        {
          id: 'split',
          label: split ? 'Ver cuentas' : 'Dividir cuenta',
          icon: 'split',
          disabled: this.items().length === 0 || splitBlocked,
          disabledReason: splitBlocked ? paidReason : undefined,
        },
      );
    }

    // H3.6 — Hotelería: the bill goes to the folio of an in-house room.
    if (this.canChargeToRoom()) {
      actions.push({
        id: 'room-charge',
        label: 'Cargar a habitación',
        icon: 'bed-double',
        disabled:
          this.items().length === 0 || this.hasFinancialSplit() || settled || this.pendingBalance() > 0,
        disabledReason:
          paidReason ?? (this.pendingBalance() > 0 ? this.partiallyPaidRoomReason : undefined),
      });
    }

    actions.push(
      {
        id: 'transfer',
        label: 'Cambiar de mesa',
        icon: 'arrow-right-left',
      },
      {
        id: 'customer',
        label: this.customerName() ? 'Cambiar cliente' : 'Asignar cliente',
        icon: 'user-plus',
      },
      { id: 'table-status', label: 'Cambiar estado de mesa', icon: 'table' },
      { id: 'history', label: 'Historial de estados', icon: 'clock' },
      { id: 'close', label: 'Cerrar mesa', icon: 'lock', danger: true },
    );

    return actions;
  });

  constructor() {
    // Single page-wide clock tick driving `elapsedSinceOpen` + `firedMinutesFor`.
    interval(60_000)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.now.set(Date.now()));

    // Merge KDS SSE ticket events into the live kitchen-state map, scoped
    // to THIS session's order. The stream is store-wide; we filter by
    // order_id. Graceful: if the stream falls to manual/polling, the
    // shared service keeps `tickets()` fresh and this effect still reacts.
    effect(() => {
      const orderId = this.session()?.order?.id;
      const tickets = this.kdsSse.tickets();
      if (!orderId) return;
      untracked(() => this.mergeTicketsForOrder(orderId, tickets));
    });

    // QUI-1347: sin pagos no hay lista que mostrar.
    effect(() => {
      if (this.pendingPayments().length + this.receivedPayments().length === 0) {
        this.isPendingPaymentsOpen.set(false);
      }
    });

    // QUI-1351 — otra persona confirmó este mismo pago: no se ofrece dos veces.
    effect(() => {
      const target = this.pendingConfirmPayment();
      if (!target || !this.isConfirmOpen() || this.isConfirmingPayment()) return;
      const confirmed = this.receivedPayments().some((payment) => payment.id === target.id);
      // Se cobró la cuenta con «Cobrar»: el pago que esperaba se anuló.
      const cancelled =
        !confirmed &&
        this.isAccountSettled() &&
        !this.pendingPayments().some((payment) => payment.id === target.id);
      if (!confirmed && !cancelled) return;
      untracked(() => {
        this.isConfirmOpen.set(false);
        this.pendingConfirmPayment.set(null);
        this.toastService.info(
          confirmed ? 'Este pago ya se confirmó en otro equipo.' : this.accountPaidReason,
        );
      });
    });

    // The staff event carries the session identity, not its persisted paid_at.
    // Keep an optimistic flag while a silent detail read fetches the exact value.
    effect(() => {
      const event = this.adminTablesSse.lastEvent();
      if (event?.type !== 'session_paid') return;
      const sessionId = Number(this.route.snapshot.paramMap.get('id'));
      if (event.data.table_session_id !== sessionId) return;
      untracked(() => {
        this.paidFromSseSessionId.set(sessionId);
        // QUI-1343 — el aviso solo sale con la cuenta saldada: «Cobrar» se
        // apaga ya, sin esperar la recarga que trae los valores exactos.
        this.session.update((s) =>
          s?.id === sessionId && s.order
            ? { ...s, order: { ...s.order, has_settled_payment: true, balance_due: 0 } }
            : s,
        );
        this.loadSession(sessionId, { silent: true });
      });
    });

    // QUI-1343 — un pago parcial confirmado en otro equipo cambia lo que falta:
    // sin recargar, aquí se seguiría pidiendo el total.
    effect(() => {
      const event = this.adminTablesSse.lastEvent();
      if (!event) return;
      const sessionId = Number(this.route.snapshot.paramMap.get('id'));
      const data = event.data as Record<string, unknown> | undefined;
      const isPaymentEvent =
        event.type === 'payment.pending' ||
        event.type === 'payment.confirmed' ||
        event.type === 'table_payment_pending' ||
        event.type === 'table_payment_confirmed';
      // QUI-1351 — un pago nuevo, su confirmación desde la orden o su
      // comprobante también llegan como cambio de la orden de esta mesa.
      const isOrderPayment = event.type === 'order.list_updated' && data?.['reason'] === 'payment';
      if (isPaymentEvent) {
        if (Number(data?.['table_session_id']) !== sessionId) return;
      } else if (!isOrderPayment || Number(data?.['order_id']) !== untracked(this.session)?.order_id) {
        return;
      }
      untracked(() => {
        this.loadSession(sessionId, { silent: true });
        this.loadPendingPayments(sessionId, { silent: true });
        // En cuentas divididas, cada cuenta muestra sus propios pagos.
        this.splitRefreshKey.update((value) => value + 1);
      });
    });

    // QUI-1343 — otro equipo cobró mientras aquí estaba abierto el cobro. Se
    // siguen `isPaying`/`isChargingRoom`: si el aviso llega con un cobro en
    // curso, la ventana se cierra cuando ese cobro termina rechazado.
    effect(() => {
      if (!this.isAccountSettled() || this.hasFinancialSplit()) return;
      if (this.isPaying() || this.isChargingRoom()) return;
      untracked(() => {
        if (!this.isPayOpen() && !this.isSplitOpen() && !this.isRoomChargeOpen()) return;
        this.isPayOpen.set(false);
        this.isSplitOpen.set(false);
        this.isRoomChargeOpen.set(false);
        this.toastService.warning(this.accountPaidReason);
      });
    });
  }

  ngOnInit(): void {
    const id = Number(this.route.snapshot.paramMap.get('id') ?? NaN);
    if (!Number.isFinite(id) || id <= 0) {
      this.toastService.error('ID de sesión inválido');
      this.router.navigate(['/admin/restaurant-ops/tables']);
      return;
    }
    // Warm up the KDS SSE stream so badges update live. Idempotent.
    this.kdsSse.connect();
    this.adminTablesSse.connect();
    this.destroyRef.onDestroy(() => this.adminTablesSse.disconnect());
    this.loadSession(id);
    this.loadPendingPayments(id);
  }

  /**
   * Fetch the session by id and merge it into local state.
   *
   * `opts.silent = true` is used by post-action refetches (mark-delivered,
   * fire-to-kitchen) so the body does NOT re-enter the loading state — the
   * template wraps everything in `@if (!isLoading())` showing the
   * "Cargando sesión…" placeholder. Flipping that flag mid-action blanks
   * the page until getSession resolves; with silent refetch, the optimistic
   * local merge stays visible while the server snapshot lands in the
   * background. Initial load (ngOnInit) intentionally keeps the loading
   * state on for the first paint.
   */
  loadSession(id: number, opts: { silent?: boolean } = {}): void {
    if (!opts.silent) this.isLoading.set(true);
    this.tablesService
      .getSession(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          if (s.order_id) this.loadFinancialSplit(s.order_id);
          if (s.closed_at) this.loadReassignmentEvidence(s.order_id);
          else {
            this.reassignmentEvidence.set(null);
            this.reassignmentFloorLoaded.set(false);
          }
          if (!opts.silent) this.isLoading.set(false);
        },
        error: (err: unknown) => {
          if (!opts.silent) this.isLoading.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al cargar la sesión',
          );
        },
      });
  }

  /**
   * QUI-1032 — aplica una sesión que llegó del servidor sin dejar que una
   * respuesta vieja retroceda la nota de la mesa. Las respuestas no llegan
   * en orden: un GET que salió con la versión 1 puede aterrizar después de
   * que ya se aplicó la 2 (por el 409, por el propio guardado o por otro
   * refresco). La versión de la nota solo sube, así que si la que llega es
   * menor que la que ya hay en pantalla se conservan la nota y la versión
   * actuales y se aplica el resto de la sesión.
   */
  private applyServerSession(incoming: TableSession): void {
    const current = this.session();
    if (
      current &&
      current.id === incoming.id &&
      (incoming.informal_notes_version ?? 0) <
        (current.informal_notes_version ?? 0)
    ) {
      this.session.set({
        ...incoming,
        informal_notes: current.informal_notes,
        informal_notes_version: current.informal_notes_version,
      });
      return;
    }
    this.session.set(incoming);
  }

  private loadReassignmentEvidence(orderId: number): void {
    this.reassignmentEvidence.set(null);
    this.reassignmentFloorLoaded.set(false);
    forkJoin({
      evidence: this.tablesService.getOrderReassignmentEvidence(orderId),
      floor: this.tablesService.getFloorMap(),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ evidence }) => {
          if (this.session()?.order_id === orderId) {
            this.reassignmentEvidence.set(evidence);
            this.reassignmentFloorLoaded.set(true);
          }
        },
        error: () => {
          if (this.session()?.order_id === orderId) {
            this.toastService.error('No se pudo verificar esta orden para reasignarla. Recarga la página.');
          }
        },
      });
  }

  // ── Kitchen state (SSE + findOne seam) ─────────────────────────────────

  /**
   * Derive the active kitchen status for an item from the
   * `kitchen_ticket_items` carried by the findOne contract: prefer a
   * non-terminal row (in_preparation/ready/pending) over the most recent
   * terminal one. Returns null when never fired.
   */
  private deriveStaticKitchenStatus(
    item: TableSessionOrderItem,
  ): KitchenTicketItemRefStatus | null {
    // QUI-1192: most-recent-wins rule shared with the station attention.
    return latestKitchenStatus(item);
  }

  /** Seed the live map from the order's findOne `kitchen_ticket_items`. */
  private seedKitchenStateFromOrder(s: TableSession | null): void {
    const next = new Map<number, KitchenTicketItemRefStatus>();
    for (const item of s?.order?.order_items ?? []) {
      const status = this.deriveStaticKitchenStatus(item);
      if (status) next.set(item.id, status);
    }
    this.liveKitchenState.set(next);
  }

  /**
   * Merge store-wide KDS tickets that belong to this order into the live
   * kitchen-state map (order_item_id → status). Non-matching tickets are
   * ignored.
   */
  private mergeTicketsForOrder(
    orderId: number,
    tickets: { order_id: number; items: { order_item_id: number; status: string }[] }[],
  ): void {
    const relevant = tickets.filter((t) => t.order_id === orderId);
    if (relevant.length === 0) return;
    this.liveKitchenState.update((prev) => {
      const next = new Map(prev);
      for (const ticket of relevant) {
        for (const ti of ticket.items ?? []) {
          next.set(ti.order_item_id, ti.status as KitchenTicketItemRefStatus);
        }
      }
      return next;
    });
  }

  /** The order delivery fact outranks a stale KDS/SSE ready projection. */
  kitchenStatusFor(
    item: TableSessionOrderItem,
  ): KitchenTicketItemRefStatus | null {
    return resolveKitchenStatus(item, this.liveKitchenState());
  }

  /** True when the item has been fired to the kitchen (any ticket state). */
  isItemFired(item: TableSessionOrderItem): boolean {
    return item.inventory_consumed_at_fire || this.kitchenStatusFor(item) != null;
  }

  /**
   * QUI-1210: the account is charged: lines are refunded from the order detail. Live payments decide, as in the
   * server: `paid_at` outlives a voided charge and only counts when the payments are unknown.
   */
  readonly isAccountCharged = computed(() => this.session()?.order?.has_settled_payment ?? this.isPaid());

  readonly chargedLineText = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
  readonly firedOrDeliveredLineText = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
  readonly splitLockedAddReason = 'Cuenta dividida: quita la división para agregar productos';
  readonly splitLockedCancelReason = 'Cuenta dividida: quita la división para cancelar productos';

  /**
   * QUI-1210: the table only removes what was never sent to the kitchen, delivered or charged. The rest is
   * cancelled (fired / delivered) or refunded (charged) from the order detail. Presentation only: the backend
   * enforces the same rule.
   */
  canRemoveItem(item: TableSessionOrderItem): boolean {
    if (this.isClosed() || this.hasFinancialSplit()) return false;
    if (this.isAccountCharged()) return false;
    if (this.isDelivered(item)) return false;
    return !this.isItemFired(item) || this.isRemovableKdsDelivery(item);
  }

  /**
   * QUI-1278: a product that is not prepared, still «Por entregar» in the KDS (every live row is a
   * delivery-only one, waiting for its station or ready, and nothing was consumed at fire), can still be removed from the table; the
   * backend cancels its KDS row and releases its reservation.
   */
  private isRemovableKdsDelivery(item: TableSessionOrderItem): boolean {
    if (item.inventory_consumed_at_fire) return false;
    const live = (item.kitchen_ticket_items ?? []).filter((row) => row.status !== 'cancelled');
    const waits = (status: string | null) => status === 'pending' || status === 'ready';
    return (
      live.length > 0 &&
      live.every((row) => row.is_delivery_only === true && waits(row.status)) &&
      waits(this.kitchenStatusFor(item))
    );
  }

  /**
   * Reason of the disabled trash (visible, with tooltip): split lock first, then sent to kitchen / delivered.
   * A charged account renders no trash at all (one notice above the list), so it returns null.
   */
  removeDisabledReason(item: TableSessionOrderItem): string | null {
    if (this.isClosed()) return null;
    if (item.cancelled_at) return null;
    if (this.hasFinancialSplit()) return this.splitLockedCancelReason;
    if (this.isAccountCharged()) return null;
    if (this.isDelivered(item)) return this.firedOrDeliveredLineText;
    if (this.isItemFired(item) && !this.isRemovableKdsDelivery(item)) return this.firedOrDeliveredLineText;
    return null;
  }

  /** QUI-1014: the shared status scale, same color as KDS and the order detail. */
  kitchenBadgeVariant(status: KitchenTicketItemRefStatus): BadgeVariant {
    return kitchenStatusVariant(status);
  }

  kitchenStatusLabel(
    status: KitchenTicketItemRefStatus,
    item?: TableSessionOrderItem,
  ): string {
    // QUI-1278 — un producto que no se prepara: «Por entregar», no «Listo».
    return kitchenLineLabel(
      status,
      item?.kitchen_ticket_items?.[0]?.is_delivery_only,
      KitchenTicketsService.statusLabel(status),
    );
  }

  /** `kitchen_ticket.daily_number` of the item's most recent ticket row. */
  ticketNumberFor(item: TableSessionOrderItem): number | null {
    return (
      item.kitchen_ticket_items?.[0]?.kitchen_ticket?.daily_number ?? null
    );
  }

  // ── QUI-1346: grupos y línea de producto ───────────────────────────────

  /** Productos con el grupo que les toca; se recalcula con cada aviso de cocina. */
  readonly groupedItems = computed<GroupedTableItem<SessionLine>[]>(() =>
    this.items().map((item) => ({
      id: item.id,
      phase: this.linePhase(item),
      item: {
        item,
        view: this.lineView(item),
        action: this.lineAction(item),
        remove: this.lineRemove(item),
      },
    })),
  );

  /** Regla compartida con estaciones, con dos casos que la mesa debe dejar a la vista. */
  linePhase(item: TableSessionOrderItem): LineServicePhase {
    const phase = lineServicePhase({
      delivered: this.isDelivered(item),
      cancelled: item.cancelled_at != null,
      needsKitchen: this.needsKitchen(item),
      kitchenStatus: this.kitchenStatusFor(item),
    });
    // Cocina lo canceló pero sigue en la cuenta (se prepare o no): no se esconde
    // en «Cancelados» ni se anuncia como listo.
    const open = !item.cancelled_at && !this.isDelivered(item);
    if (open && this.kitchenStatusFor(item) === 'cancelled') return 'in_kitchen';
    // Consumido al enviar y sin ticket a la vista: ya no se puede enviar.
    if (phase === 'to_fire' && this.isItemFired(item)) return 'in_kitchen';
    return phase;
  }

  private lineView(item: TableSessionOrderItem): TableItemLineView {
    const total = item.discounted_total_price ?? item.final_total_price ?? item.total_price;
    return {
      lead: `${item.quantity}×`,
      image: this.stableImage(item.image_url),
      name: item.product_name,
      variant: item.variant_label,
      addons: (item.order_item_options ?? []).map((option) =>
        option.note ? `${option.option_name} · ${option.note}` : option.option_name,
      ),
      note: item.notes,
      takeaway: item.is_takeaway,
      promotion: item.promotion_label,
      status: this.lineStatus(item),
      cancelled: item.cancelled_at
        ? { reason: item.cancellation_reason, suffix: this.cancellationSuffix(item) }
        : null,
      total: Number(total),
      listTotal: this.itemListTotal(item),
      savings: this.itemSavings(item),
      unitPrice:
        item.quantity > 1 ? Number(item.final_unit_price ?? item.unit_price) : null,
    };
  }

  /** Foto ya mostrada → dirección con la que cargó. */
  private readonly shownImages = new Map<string, { url: string; at: number }>();

  /**
   * El servidor firma la foto de nuevo en cada aviso de cocina: con la dirección
   * nueva se descargaría otra vez y parpadearía. Se conserva la primera mientras
   * la firma (24 h) siga vigente.
   */
  private stableImage(url: string | null | undefined): string | null {
    if (!url) return null;
    const key = url.split('?')[0];
    const shown = this.shownImages.get(key);
    if (shown && Date.now() - shown.at < 12 * 60 * 60 * 1000) return shown.url;
    this.shownImages.set(key, { url, at: Date.now() });
    return url;
  }

  private cancellationSuffix(item: TableSessionOrderItem): string | null {
    switch (item.cancellation_type) {
      case 'after_fire_waste':
      case 'delivered_waste':
        return 'merma';
      case 'after_fire_reused':
      case 'delivered_restock':
        return 'reuso';
      default:
        return null;
    }
  }

  private lineStatus(item: TableSessionOrderItem): TableItemLineStatus {
    if (item.cancelled_at) {
      return this.isDelivered(item)
        ? {
            label: 'Entrega reversada',
            variant: 'error',
            icon: 'rotate-ccw',
            hint: 'La entrega de este plato fue reversada',
          }
        : { label: 'Cancelado', variant: 'error', icon: 'ban' };
    }
    const status = this.kitchenStatusFor(item);
    if (this.isDelivered(item)) {
      return {
        label: 'Entregado',
        variant: this.kitchenBadgeVariant('delivered'),
        icon: 'circle-check',
        ticketNumber: this.ticketNumberFor(item),
      };
    }
    if (status == null) {
      if (!this.needsKitchen(item)) {
        return { label: 'Por entregar', variant: this.kitchenBadgeVariant('ready'), icon: 'check' };
      }
      return this.isItemFired(item)
        ? { label: 'Enviado', variant: this.kitchenBadgeVariant('pending'), icon: 'chef-hat' }
        : { label: 'Sin enviar', variant: 'warning', icon: 'clock', hint: this.deliverHint(item) };
    }
    const waiting = this.awaitsStation(item);
    const closed = status === 'cancelled' || status === 'expired';
    const firedAt = item.kitchen_ticket_items?.[0]?.kitchen_ticket?.fired_at;
    return {
      label:
        status === 'cancelled'
          ? 'Cancelado en cocina'
          : waiting
            ? awaitingStationLabel(this.stationNameOf(item))
            : this.kitchenStatusLabel(status, item),
      variant: this.kitchenBadgeVariant(status),
      icon: waiting ? 'clock' : status === 'ready' ? 'check' : 'chef-hat',
      hint: this.deliverHint(item),
      ticketNumber: closed ? null : this.ticketNumberFor(item),
      elapsed:
        closed || !firedAt ? null : elapsedLabel(new Date(firedAt).getTime(), this.now()),
      late: this.isLate(item, status),
    };
  }

  /**
   * ¿El plato se demora? La misma regla de Cocina, plato por plato: sin tiempo de
   * preparación configurado cuenta 10 minutos, igual que allá. El dato llega en
   * los tickets de cocina en vivo; mientras no llegue el ticket, no se avisa.
   */
  private isLate(item: TableSessionOrderItem, status: KitchenTicketItemRefStatus): boolean {
    if (!isCounting(status)) return false;
    const ticketId = item.kitchen_ticket_items?.[0]?.kitchen_ticket_id;
    const ticket = this.kdsSse.tickets().find((t) => t.id === ticketId);
    const dish = ticket?.items?.find((line) => line.order_item_id === item.id);
    if (!ticket || !dish || dish.is_delivery_only) return false;
    return isPastPrepTime({ ...ticket, items: [dish] }, this.now());
  }

  /** Una sola acción por línea, según lo que falta. Mismas reglas de siempre. */
  lineAction(item: TableSessionOrderItem): TableItemLineAction | null {
    if (this.isClosed() || item.cancelled_at) return null;
    if (this.isPrepared(item) && !this.isItemFired(item)) {
      return {
        label: 'Enviar',
        labelRest: 'a cocina',
        icon: 'flame',
        tone: 'warning',
        ariaLabel: `Enviar a cocina: ${item.product_name}`,
        loading: this.isFiring() && this.firingItemId() === item.id,
      };
    }
    if (!this.canDeliver(item)) return null;
    return {
      label: 'Entregar',
      icon: 'check',
      tone: this.linePhase(item) === 'to_deliver' ? 'strong' : 'quiet',
      ariaLabel: `Entregar: ${item.product_name}`,
      hint: this.deliverHint(item),
      loading: this.deliveringItemId() === item.id,
    };
  }

  onLineAction(item: TableSessionOrderItem): void {
    if (this.isPrepared(item) && !this.isItemFired(item)) this.fireItem(item);
    else this.markDelivered(item);
  }

  /** Eliminar: disponible, visible con su motivo, o ausente. */
  lineRemove(item: TableSessionOrderItem): TableItemLineRemove | null {
    if (this.isClosed() || item.cancelled_at) return null;
    if (this.canRemoveItem(item)) {
      return {
        ariaLabel: `Eliminar ${item.product_name} de la cuenta`,
        loading: this.removingItemId() === item.id,
      };
    }
    const reason = this.removeDisabledReason(item);
    return reason
      ? { ariaLabel: `Eliminar ${item.product_name}: ${reason}`, disabledReason: reason }
      : null;
  }

  /**
   * El seam de orden admite preparados en `ready` o `expired` (QUI-761 P2-1),
   * sean para llevar o para mesa; con cocina física también en `pending`/
   * `in_preparation`. Los items sin cocina se pueden entregar directamente;
   * los ya entregados o cancelados no ofrecen de nuevo la acción.
   */
  canDeliver(item: TableSessionOrderItem): boolean {
    // QUI-1192: the rule lives in the shared util (also used by stations).
    return canDeliverLine({
      delivered: this.isDelivered(item),
      cancelled: item.cancelled_at != null,
      needsKitchen: this.needsKitchen(item),
      kitchenStatus: this.kitchenStatusFor(item),
      physicalKitchen: this.kitchenTicketPrint.isPhysicalKitchen(),
    });
  }

  /** Ids distintos de tickets de cocina no cancelados de la cuenta actual. */
  readonly printableTicketIds = computed<number[]>(() => {
    const ids = new Set<number>();
    for (const item of this.items()) {
      for (const row of item.kitchen_ticket_items ?? []) {
        if (row.status === 'cancelled' || row.kitchen_ticket?.status === 'cancelled') continue;
        ids.add(row.kitchen_ticket_id);
      }
    }
    return Array.from(ids);
  });

  /** Boton "Imprimir comanda" (cocina fisica o hibrida, QUI-1301): reimprime los tickets de la cuenta. */
  /** Hay orden con al menos una línea activa: habilita «Imprimir ticket». */
  readonly canPrintTicket = computed(
    () =>
      !this.isClosed() &&
      !!this.session()?.order &&
      this.items().some((item) => !item.cancelled_at),
  );

  /** «Imprimir ticket» en curso: deshabilita el botón (iframe + diálogo). */
  readonly ticketPrinting = signal(false);

  /**
   * QUI-1324 — «Imprimir ticket» de la cuenta: el MISMO camino que el botón del
   * detalle de la orden (la mesa siempre tiene orden). Con FE imprime la FE;
   * sin FE, el tiquete POS de la tienda, con «Pre-cuenta» pequeño mientras la
   * cuenta no esté pagada (propina sugerida y totales los pone el backend).
   */
  async printTicket(): Promise<void> {
    const orderId = this.session()?.order?.id;
    if (!orderId || this.ticketPrinting()) return;
    this.ticketPrinting.set(true);
    try {
      await this.posTicket.printOrderTicket(orderId);
    } catch (error) {
      console.error('Error al imprimir el ticket de la mesa:', error);
      this.toastService.error('No se pudo imprimir el ticket');
    } finally {
      this.ticketPrinting.set(false);
    }
  }

  printKitchenTickets(): void {
    this.kitchenTicketPrint.printTickets(this.printableTicketIds());
  }

  /**
   * ¿Este item pasa por cocina? Solo los platos preparados: el fire excluye
   * explícitamente todo lo demás (`kitchen-fire.service.ts`), así que para el
   * resto no existe ni existirá un `kitchen_ticket_item`.
   */
  needsKitchen(item: TableSessionOrderItem): boolean {
    return item.item_type === 'prepared';
  }

  /**
   * QUI-653 — ¿la cuenta mezcla consumo en la mesa con items para llevar?
   *
   * `computed` sobre la señal de sesión: el backend ya envía `is_mixed_order`
   * derivado, pero se recalcula localmente como respaldo para que el badge
   * responda al instante cuando la sesión se reemplaza tras agregar items, sin
   * depender de que ese campo viaje en cada respuesta.
   */
  readonly isMixedOrder = computed(() => {
    const items = this.session()?.order?.order_items ?? [];
    if (this.session()?.order?.is_mixed_order != null) {
      return this.session()!.order!.is_mixed_order === true;
    }
    return (
      items.some((it) => it.is_takeaway) && items.some((it) => !it.is_takeaway)
    );
  });

  /**
   * ¿Ya se le entregó al cliente? Lee el hecho de servicio en la línea de
   * pedido. Se acepta además el `delivered` del ticket como respaldo, porque el
   * reconciliador SSE puede adelantar el estado de cocina en vivo antes de que
   * la sesión se recargue y traiga `delivered_at`.
   */
  isDelivered(item: TableSessionOrderItem): boolean {
    return (
      item.delivered_at != null ||
      this.deliveringNow().has(item.id) ||
      this.kitchenStatusFor(item) === 'delivered'
    );
  }

  /** Operator-friendly hint explaining why `canDeliver` is/isn't true. */
  deliverHint(item: TableSessionOrderItem): string {
    if (this.awaitsStation(item)) return awaitingStationText(this.stationNameOf(item));
    return deliverHintFor(this.kitchenStatusFor(item));
  }

  // ── Add items ──────────────────────────────────────────────────────────

  openAddItems(): void {
    if (this.hasFinancialSplit()) {
      this.toastService.warning('La cuenta está dividida. Los importes están fijados; registra consumos nuevos en otra cuenta.');
      return;
    }
    if (this.isClosed()) {
      this.toastService.error('La mesa está cerrada');
      return;
    }
    const blocked = this.addItemsBlockedReason();
    if (blocked) {
      this.toastService.warning(blocked);
      return;
    }
    this.isAddItemsOpen.set(true);
  }

  onAddItems(items: TableSessionAddItem[]): void {
    if (this.hasFinancialSplit()) return;
    const id = this.session()?.id;
    if (!id) return;
    // QUI-1306: ids actuales para distinguir lo recién agregado si toca auto-enviar.
    const beforeIds = new Set((this.items() ?? []).map((it) => it.id));
    this.isAddingItems.set(true);
    this.tablesService
      .addItems(id, items)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.isAddingItems.set(false);
          this.isAddItemsOpen.set(false);
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          this.toastService.success(`${items.length} línea(s) agregada(s)`);
          // QUI-1306: flag «Enviar a cocina al agregar productos» (Configuración → Mesas).
          if (this.settingsFacade.settings()?.restaurant?.tables_auto_fire_on_add === true) {
            const newIds = (this.items() ?? [])
              .filter((it) => !beforeIds.has(it.id) && this.isPrepared(it) && !this.isItemFired(it))
              .map((it) => it.id);
            const order = this.session()?.order;
            if (newIds.length > 0 && order) {
              this.kitchenService
                .fireOrderItems(buildFireOrderItemsPayload(order.id, newIds, []))
                .pipe(takeUntilDestroyed(this.destroyRef))
                .subscribe({
                  next: (res) => {
                    announceFireResult(res, this.toastService, this.kitchenTicketPrint);
                    this.loadSession(this.session()?.id ?? order.id, { silent: true });
                  },
                  error: () => this.toastService.warning('Se agregaron los productos, pero no se pudieron enviar a cocina'),
                });
            }
          }
        },
        error: (err: unknown) => {
          this.isAddingItems.set(false);
          this.toastService.error(
            this.describeAddOrPayError(err, 'Error al agregar productos'),
          );
        },
      });
  }

  /**
   * No overselling — `INV_STOCK_INSUFFICIENT_LINES` / `INV_STOCK_002`.
   *
   * `TablesService.handleError` (fuera de este scope, ver `tables.service.ts`)
   * colapsa HOY todo error a un string plano, así que casi siempre `err` ya
   * trae el mensaje humano del backend armado — con el producto/insumo y las
   * cantidades, porque `isPresentableApiMessage` en `parse-api-error.ts` deja
   * pasar el texto del backend tal cual. Este helper es defensivo y
   * forward-compatible: si `err` alguna vez llega como objeto con `details`
   * estructurado (mismo contrato que ya preserva `pos-payment.service.ts`),
   * preferimos listar cada faltante en vez de un string genérico.
   */
  private describeAddOrPayError(err: unknown, fallback: string): string {
    if (typeof err === 'string') {
      return err;
    }
    const record =
      typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : null;
    const details =
      record?.['details'] ??
      (record?.['error'] as Record<string, unknown> | undefined)?.['details'];
    const shortages = readInsufficientStockItems(details);
    if (shortages.length) {
      return formatStockShortageSummary(shortages);
    }
    const message = record?.['message'];
    return typeof message === 'string' && message.trim() ? message : fallback;
  }

  // ── Remove item (Frente 2) ───────────────────────────────────────────

  /**
   * Cancel a single line from the open check (soft cancel).
   *
   * carril D / lina — D2: flujo nuevo. Antes era un hard delete
   * (`removeItem` DELETE legacy) que rompía la orden cuando el plato
   * ya estaba disparado a cocina o la orden salía de `draft`. Ahora:
   *  - Motivo obligatorio siempre (mín 3 chars). Se persiste en
   *    `order_items.cancellation_reason` para auditoría y para que el
   *    KDS y el listado de ordenes puedan mostrarlo.
   *  - El ítem NO se borra: queda VISIBLE marcado como cancelado pero
   *    EXCLUIDO del subtotal/tax/grand_total (filtro `cancelled_at IS
   *    NULL` en el recálculo del backend).
   *  - Stock: `before_fire` revierte; `after_fire_waste` queda como
   *    merma sin reversión (backend decide según
   *    `inventory_consumed_at_fire`).
   *  - KDS: si el ticket está en `pending`, se cancela in-tx y se emite
   *    `ticket.cancelled` SSE post-commit. Si ya avanzó de `pending`,
   *    no se toca el ticket del cocinero.
   *
   * UX: el motivo se pide con `DialogService.prompt` (PromptModalComponent
   * del design system) tras un `confirm` previo. Distinto copy entre
   * `firedPending` (merma) y resto (exclusión del total).
   *
   * D.4: los preparados (`item_type === 'prepared'`) NO pasan por aquí —
   * usan el modal compartido "Destino del plato" (motivo + destino) vía
   * `openItemCancellationModal`. Este flujo confirm+prompt queda solo para
   * ítems que nunca pasan por cocina.
   */
  onRemoveItem(item: TableSessionOrderItem): void {
    const sessionId = this.session()?.id;
    if (!sessionId || this.isClosed()) return;
    // Un plato a la vez: con una cancelación en vuelo no se abre otro flujo.
    if (this.removingItemId() !== null) return;
    if (!this.canRemoveItem(item)) return;
    // QUI-1333 — con más de una unidad, el modal deja elegir cuántas.
    const order = this.session()?.order;
    if (
      this.isPrepared(item) ||
      partialCancelMaxUnits(item, order) > 1 ||
      partialCancelPromoNotice(item, order) !== null
    ) {
      this.openItemCancellationModal(item);
      return;
    }
    const firedPending =
      this.isItemFired(item) &&
      !this.isKdsDelivery(item) &&
      this.kitchenStatusFor(item) === 'pending';
    this.dialogService
      .confirm({
        title: 'Cancelar plato',
        message: firedPending
          ? `¿Cancelar "${item.product_name}" de la cuenta? Se cancelará su ticket de cocina. Si el ticket ya pasó a preparación, queda como merma sin reversión de stock.`
          : `¿Cancelar "${item.product_name}" de la cuenta? El plato queda visible marcado como cancelado, pero se excluye del total.`,
        confirmText: 'Continuar',
        cancelText: 'Atrás',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        // Motivo obligatorio vía `DialogService.prompt` (PromptModalComponent
        // del design system). Resuelve `undefined` si el usuario cancela el
        // modal; el string con trim si confirma. Sustituye a `window.prompt`
        // nativo — mismo dato, modal compartido del design system.
        this.dialogService
          .prompt({
            title: 'Motivo de cancelación',
            message: firedPending
              ? 'Quedará registrado como merma.'
              : 'Quedará registrado en el pedido.',
            placeholder: 'Describe el motivo (mínimo 3 caracteres)',
            confirmText: 'Cancelar plato',
            cancelText: 'Atrás',
            suggestions: CANCEL_REASON_PRESETS,
          })
          .then((reasonInput) => {
            if (reasonInput === undefined) {
              this.toastService.error('Cancelación abortada');
              return;
            }
            const reason = reasonInput.trim();
            if (reason.length < 3) {
              this.toastService.error(
                'El motivo debe tener al menos 3 caracteres',
              );
              return;
            }
            // Doble clic: dos diálogos encolados llegan aquí; solo el
            // primero envía.
            if (this.removingItemId() !== null) return;
            this.removingItemId.set(item.id);
            this.tablesService
              .cancelOrderItem(sessionId, item.id, { reason })
              .pipe(takeUntilDestroyed(this.destroyRef))
              .subscribe({
                next: (s) => {
                  this.removingItemId.set(null);
                  this.applyServerSession(s);
                  this.seedKitchenStateFromOrder(s);
                  this.toastService.success(
                    firedPending
                      ? 'Plato cancelado como merma'
                      : 'Plato cancelado de la cuenta',
                  );
                },
                error: (err: unknown) => {
                  this.removingItemId.set(null);
                  this.toastService.error(
                    typeof err === 'string'
                      ? err
                      : 'Error al cancelar el plato',
                  );
                },
              });
          });
      });
  }

  /**
   * Abre un prompt modal para agregar o editar la nota de preparación del plato.
   * Si el texto se vacía, la nota se limpia (`null`).
   */
  openEditItemNote(item: TableSessionOrderItem): void {
    const sessionId = this.session()?.id;
    if (!sessionId || this.isClosed() || item.cancelled_at) return;

    this.dialogService
      .prompt({
        title: item.notes ? 'Editar nota del plato' : 'Agregar nota al plato',
        message: `Especificación o indicación para "${item.product_name}":`,
        defaultValue: item.notes ?? '',
        placeholder: 'Ej: Sin cebolla, término medio, etc.',
        confirmText: 'Guardar',
        cancelText: 'Cancelar',
      })
      .then((newNote) => {
        if (newNote === undefined) return;
        const trimmed = newNote.trim();
        if (trimmed === (item.notes ?? '').trim()) return;

        this.updatingNoteItemId.set(item.id);
        this.tablesService
          .updateItemNotes(sessionId, item.id, trimmed || null)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (s) => {
              this.updatingNoteItemId.set(null);
              this.applyServerSession(s);
              this.seedKitchenStateFromOrder(s);
              this.toastService.success(
                trimmed ? 'Nota actualizada' : 'Nota eliminada',
              );
            },
            error: (err: unknown) => {
              this.updatingNoteItemId.set(null);
              this.toastService.error(
                typeof err === 'string' ? err : 'Error al actualizar la nota',
              );
            },
          });
      });
  }

  onInformalNotesInput(event: Event): void {
    // QUI-1032 — la primera modificación fija la versión base del borrador.
    if (this.informalNotesBaseVersion() === null) {
      this.informalNotesBaseVersion.set(
        this.session()?.informal_notes_version ?? 0,
      );
    }
    this.informalNotesDraft.set((event.target as HTMLTextAreaElement).value);
  }

  /** QUI-898 — guarda las notas informales de la mesa. */
  saveInformalNotes(): void {
    const sessionId = this.session()?.id;
    if (!sessionId || this.isClosed()) return;
    // QUI-1032 — con un conflicto sin resolver no se guarda: el mesero aún
    // no decidió qué hacer con la nota que guardó el otro mesero.
    if (!this.canSaveInformalNotes()) return;

    const trimmed = this.informalNotesText().trim();

    // QUI-1033 — vaciar una nota que ya tenía contenido borra todo de golpe: se
    // pide confirmación con el diálogo del sistema (no `window.confirm`) antes
    // de enviar el cambio.
    const previous = (this.session()?.informal_notes ?? '').trim();
    if (!trimmed && previous.length > 0) {
      this.dialogService
        .confirm({
          title: 'Borrar la nota de la mesa',
          message: '¿Borrar la nota completa de esta mesa? No se puede deshacer.',
          confirmText: 'Borrar',
          cancelText: 'Atrás',
          confirmVariant: 'danger',
        })
        .then((confirmed) => {
          if (!confirmed) return;
          this.persistInformalNotes(trimmed);
        });
      return;
    }

    this.persistInformalNotes(trimmed);
  }

  /**
   * QUI-1345 — guarda de cierre de la ventana de la nota (X, Escape y
   * «Cancelar»). Con texto sin guardar pregunta antes de descartarlo; mientras
   * guarda no se cierra. Al cerrar, el borrador se suelta.
   */
  readonly canCloseInformalNotes = (): boolean | Promise<boolean> => {
    if (this.isSavingInformalNotes()) return false;
    if (this.isClosed() || !this.informalNotesDirty()) {
      this.useServerInformalNotes();
      return true;
    }
    return this.dialogService
      .confirm({
        title: 'Descartar cambios',
        message: 'La nota tiene texto sin guardar. ¿Cerrar y perder los cambios?',
        confirmText: 'Descartar',
        cancelText: 'Seguir editando',
        confirmVariant: 'danger',
      })
      .then((discard) => {
        if (discard) this.useServerInformalNotes();
        return discard;
      });
  };

  /** Envía las notas ya confirmadas (QUI-898/QUI-1033). */
  private persistInformalNotes(trimmed: string): void {
    const sessionId = this.session()?.id;
    if (!sessionId) return;
    this.isSavingInformalNotes.set(true);
    this.tablesService
      .updateInformalNotes(
        sessionId,
        trimmed || null,
        // QUI-1032 — la versión sobre la que se escribió el borrador (no la
        // que la sesión tenga ahora: un refresco pudo subirla en silencio).
        // Si otra persona guardó antes, el backend rechaza en vez de pisar.
        this.informalNotesBaseVersion() ??
          this.session()?.informal_notes_version ??
          0,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.isSavingInformalNotes.set(false);
          this.session.set(s);
          this.informalNotesDraft.set(null);
          this.informalNotesBaseVersion.set(null);
          this.informalNotesConflict.set(false);
          this.isInformalNotesOpen.set(false);
          this.toastService.success(
            trimmed ? 'Nota de la mesa guardada' : 'Nota de la mesa eliminada',
          );
        },
        error: (err: unknown) => {
          this.isSavingInformalNotes.set(false);
          if (err instanceof InformalNotesConflictError) {
            this.onInformalNotesConflict(sessionId, err);
            return;
          }
          // Red, 403, 500…: el borrador se conserva tal cual y no hay nada
          // nuevo que traer del servidor, así que no se recarga la sesión.
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al guardar la nota de la mesa',
          );
        },
      });
  }

  /**
   * QUI-1032 — otro mesero guardó antes. Se conserva el borrador, se pone en
   * pantalla la nota vigente del servidor y se bloquea el guardado hasta que
   * el mesero resuelva. Si el 409 trajo la nota y la versión vigentes no se
   * recarga nada (una recarga en vuelo solo podría traer algo igual o más
   * viejo); solo sin esos datos se pide la sesión al servidor.
   */
  private onInformalNotesConflict(
    sessionId: number,
    err: InformalNotesConflictError,
  ): void {
    this.informalNotesConflict.set(true);
    const { currentNotes, currentVersion } = err;
    if (currentNotes !== undefined && currentVersion !== null) {
      this.session.update((s) =>
        s && s.id === sessionId
          ? {
              ...s,
              informal_notes: currentNotes,
              informal_notes_version: currentVersion,
            }
          : s,
      );
      this.toastService.warning(err.message);
      return;
    }
    this.toastService.warning(err.message);
    this.loadSession(sessionId, { silent: true });
  }

  /** QUI-1032 — «Usar la nota actual»: descarta el borrador del mesero. */
  useServerInformalNotes(): void {
    this.informalNotesDraft.set(null);
    this.informalNotesBaseVersion.set(null);
    this.informalNotesConflict.set(false);
  }

  /**
   * QUI-1032 — «Combinar»: deja en el cuadro la nota vigente del servidor y
   * debajo el borrador del mesero, editable. La nota del servidor va primero
   * porque se guardó antes. Si una contiene a la otra no se duplica el texto.
   * Queda pendiente de guardar contra la versión nueva.
   */
  mergeInformalNotes(): void {
    const server = this.informalNotesServerText().trim();
    const mine = (this.informalNotesDraft() ?? '').trim();
    let combined: string;
    if (!server || server === mine || mine.includes(server)) combined = mine;
    else if (!mine || server.includes(mine)) combined = server;
    else combined = `${server}\n${mine}`;
    this.informalNotesDraft.set(combined);
    // El borrador combinado ya incluye la nota vigente: su base es la versión
    // del servidor.
    this.informalNotesBaseVersion.set(
      this.session()?.informal_notes_version ?? 0,
    );
    this.informalNotesConflict.set(false);
  }

  /**
   * D.4 — abre el modal compartido "Destino del plato" para un preparado de
   * la cuenta. El destino elegido viaja como `cancellation_type` canónico
   * (`after_fire_waste` / `after_fire_reused`); sin disparo a cocina se omite
   * y el backend resuelve `before_fire` por `inventory_consumed_at_fire`.
   */
  openItemCancellationModal(item: TableSessionOrderItem): void {
    if (!this.session()?.id || this.cancellationTarget()) return;
    this.cancellationError.set(null);
    this.cancellationTarget.set(item);
  }

  closeItemCancellationModal(): void {
    if (this.removingItemId() !== null) return;
    this.cancellationTarget.set(null);
    this.cancellationError.set(null);
  }

  /** D.4 — submit del modal compartido: motivo + destino → seam de mesa. */
  onCancellationConfirmed(result: ItemCancellationSubmit): void {
    const item = this.cancellationTarget();
    const sessionId = this.session()?.id;
    if (!item || !sessionId || this.removingItemId() !== null) return;
    const reason = result.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      this.cancellationError.set('El motivo debe tener entre 3 y 500 caracteres.');
      return;
    }
    const autoRestorePending = this.cancellationAutoRestorePending();
    const needsDisposition = this.cancellationNeedsDisposition();
    const cancellation_type = cancellationTypeForDestination(result.destination, needsDisposition);
    // QUI-1333 — N de las unidades + la cantidad vista (idempotencia).
    const lineQuantity = Number(item.quantity) || 1;
    const units =
      this.cancellationMaxUnits() > 1 ? (result.quantity ?? lineQuantity) : lineQuantity;
    const unitFields =
      this.cancellationMaxUnits() > 1 ? partialCancelFields(lineQuantity, units) : {};
    const partial = units < lineQuantity;
    this.removingItemId.set(item.id);
    this.cancellationError.set(null);
    this.tablesService
      .cancelOrderItem(sessionId, item.id, {
        reason,
        ...(cancellation_type ? { cancellation_type } : {}),
        ...unitFields,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.removingItemId.set(null);
          this.cancellationTarget.set(null);
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          // QUI-1333 — petición vieja: no se canceló nada, no se anuncia éxito.
          if (s.item_cancel_stale) {
            this.toastService.warning('La línea cambió antes de cancelar (otro equipo o doble clic): no se canceló nada. Revisa las cantidades.');
            return;
          }
          this.kitchenTicketPrint.printCorrection(s.kitchen_correction_document_ids);
          this.toastService.success(
            partial
              ? `${units} de ${lineQuantity} canceladas; quedan ${lineQuantity - units}`
              : autoRestorePending || (needsDisposition && result.destination === 'reuse')
              ? 'Plato cancelado; insumos reintegrados al inventario'
              : needsDisposition
                ? 'Plato cancelado como merma'
                : 'Plato cancelado de la cuenta',
          );
        },
        error: (err: unknown) => {
          this.removingItemId.set(null);
          this.cancellationError.set(
            typeof err === 'string' ? err : 'Error al cancelar el plato',
          );
        },
      });
  }

  // ── Split bill ─────────────────────────────────────────────────────────

  openSplit(): void {
    if (!this.checkoutEnabled()) return;
    if (this.hasFinancialSplit()) {
      this.isSplitOpen.set(true);
      return;
    }
    if (this.isClosed()) {
      this.toastService.error('La mesa está cerrada');
      return;
    }
    if (this.items().length === 0) {
      this.toastService.error('Agrega al menos un ítem antes de dividir');
      return;
    }
    if (this.isAccountSettled()) {
      this.toastService.warning(this.accountPaidReason);
      return;
    }
    this.isSplitOpen.set(true);
  }

  onFinancialSplitLoaded(result: SplitResult | null): void {
    const active = !!result?.split_group_id;
    const payable = (result?.accounts ?? []).filter((account) => account.role !== 'paid_original');
    this.financialSplitSettled.set(
      active && payable.length > 0 && payable.every((account) => account.payment_state === 'paid'),
    );
    this.hasFinancialSplit.set(active);
    this.financialSplitAccountCount.set(
      active ? (result?.accounts?.length ?? 0) + (result?.retained_account ? 1 : 0) : null,
    );
  }

  /** Lee la división activa sin montar el panel (no hay poll): la mesa sin cobro en mesa la necesita para la franja informativa. */
  private loadFinancialSplit(orderId: number): void {
    this.tablesService
      .getFinancialSplit(orderId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          if (this.session()?.order_id === orderId) this.onFinancialSplitLoaded(result);
        },
        error: () => undefined,
      });
  }

  onFinancialSplitChanged(result: SplitResult | null): void {
    this.onFinancialSplitLoaded(result);
    const id = this.session()?.id;
    if (id) this.loadSession(id, { silent: true });
  }

  onSplitCompleted(result: SplitResult): void {
    this.onFinancialSplitChanged(result);
    this.splitRefreshKey.update((value) => value + 1);
  }

  // ── Fire to kitchen ────────────────────────────────────────────────────

  /** Fire a single dish from its row. */
  fireItem(item: TableSessionOrderItem): void {
    if (this.isClosed()) return;
    this.fire([item.id], item.id);
  }

  /**
   * QUI-1344 — «Enviar todos a cocina»: un toque envía todo lo pendiente, sin
   * ventana. Sin exclusiones ni notas en el cuerpo equivale a confirmar la
   * ventana sin tocar nada: el backend toma la receta completa, las adiciones
   * de cada línea y la nota guardada en `order_items.notes`. Las recetas se
   * consultan justo antes, solo para avisar qué platos van sin ingredientes.
   */
  fireAllPending(): void {
    if (this.isClosed() || this.isFiring()) return;
    const ids = this.pendingPreparedItems().map((it) => it.id);
    if (ids.length === 0) return;
    this.executeFire(ids, null, [], true);
  }

  /**
   * QUI-655 — el envío de UN plato pasa por el modal de confirmación: ahí se
   * quitan ingredientes. No se escribe NADA antes de confirmar: primero se
   * previsualiza el árbol de receta y el inventario se consume tras el confirm.
   */
  private fire(orderItemIds: number[], singleItemId: number | null): void {
    const order = this.session()?.order;
    if (!order) return;

    this.pendingFireIds.set(orderItemIds);
    this.pendingFireSingleId.set(singleItemId);
    this.kitchenPreviewLoading.set(true);
    this.kitchenConfirmOpen.set(true);

    this.kitchenService
      .previewFire({ order_id: order.id, order_item_ids: orderItemIds })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.kitchenPreview.set(preview);
          this.kitchenPreviewLoading.set(false);
        },
        error: (err: unknown) => {
          this.kitchenPreviewLoading.set(false);
          this.kitchenConfirmOpen.set(false);
          this.onKitchenMutationError(err);
        },
      });
  }

  /** Confirma el envio con las exclusiones y notas que dejo el modal. */
  onKitchenConfirmed(event: FireConfirmPayload | FireItemExclusion[]): void {
    const ids = this.pendingFireIds();
    if (ids.length === 0) return;
    this.kitchenConfirmOpen.set(false);
    this.executeFire(ids, this.pendingFireSingleId(), event);
  }

  /** Cancelar no consume inventario ni crea tickets: el modal abre ANTES de escribir. */
  onKitchenCancelled(): void {
    this.kitchenConfirmOpen.set(false);
    this.kitchenPreview.set(null);
    this.pendingFireIds.set([]);
    this.pendingFireSingleId.set(null);
  }

  private executeFire(
    orderItemIds: number[],
    singleItemId: number | null,
    confirmed: FireConfirmPayload | FireItemExclusion[],
    checkRecipes = false,
  ): void {
    const order = this.session()?.order;
    if (!order) return;
    this.isFiring.set(true);
    this.firingItemId.set(singleItemId);
    const fire = () =>
      this.kitchenService.fireOrderItems(
        buildFireOrderItemsPayload(order.id, orderItemIds, confirmed),
      );
    let preview: FirePreview | null = null;
    // Con consulta previa NO se corta al salir de la pantalla: si el mesero
    // toca «Enviar todos» y vuelve al mapa, el envío todavía no ha salido y se
    // perdería en silencio. Las dos peticiones terminan solas.
    const request$ = checkRecipes
      ? this.kitchenService
          .previewFire({ order_id: order.id, order_item_ids: orderItemIds })
          .pipe(
            tap((res) => (preview = res)),
            switchMap(fire),
          )
      : fire().pipe(takeUntilDestroyed(this.destroyRef));
    request$.subscribe({
      next: (res) => {
        this.isFiring.set(false);
        this.firingItemId.set(null);
        // «Enviar todos»: los platos dejan de estar pendientes ya, sin esperar
        // la recarga; un segundo toque en ese hueco no vuelve a enviarlos.
        if (singleItemId === null && res?.kitchen_ticket_id) {
          this.liveKitchenState.update(
            (prev) =>
              new Map([
                ...prev,
                ...(res.fired_item_ids ?? orderItemIds).map((id) => [id, 'pending'] as const),
              ]),
          );
        }
        // QUI-1192: same announcement as the station (ticket confirmed, comanda printed, stock warnings).
        announceFireResult(res, this.toastService, this.kitchenTicketPrint);
        announceRecipeGaps(preview, res, this.toastService);
        // Refetch by SESSION id (the route param drives getSession → /store/table-sessions/:id).
        // Using order.id here previously triggered a 404 that — even with `silent: true` —
        // raced with the optimistic SSE merge and blanked the page.
        this.loadSession(this.session()?.id ?? order.id, { silent: true });
      },
      error: (err: unknown) => {
        this.isFiring.set(false);
        this.firingItemId.set(null);
        this.onKitchenMutationError(err);
      },
    });
  }

  // ── Mark delivered ─────────────────────────────────────────────────────

  /**
   * La entrega desde la mesa siempre se dirige a una línea de pedido, incluso
   * si el plato es para llevar. El seam de mesa sincroniza su estado de cocina
   * sin entregar por accidente las demás líneas del mismo ticket. El endpoint
   * de entrega de cocina queda reservado al tablero KDS.
   */
  markDelivered(item: TableSessionOrderItem): void {
    this.deliverTableSessionItem(item);
  }

  /**
   * Entrega por el seam de mesa (`PATCH .../items/:id/deliver`): escribe el
   * hecho de servicio contra la línea de pedido y sincroniza el ticket.
   *
   * Cubre items sin cocina y preparados en `ready`, tanto dine-in como
   * takeaway. El endpoint de cocina es takeaway-only y actúa por ticket;
   * el mesero siempre entrega una sola línea por clic.
   *
   * Usa `deliveringItemId` porque el spinner debe seguir la línea seleccionada,
   * no el ticket compartido.
   */
  private deliverTableSessionItem(item: TableSessionOrderItem): void {
    const sessionId = this.session()?.id;
    if (sessionId == null) return;

    this.deliveringItemId.set(item.id);
    if (item.inventory_consumed_at_fire) this.showAsDelivered(item.id, true);
    this.tablesService
      .markItemDelivered(sessionId, item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) => {
          this.deliveringItemId.set(null);
          // El backend devuelve la sesión completa ya recalculada, así que se
          // reemplaza en vez de recargar: una llamada menos y sin ventana en la
          // que la fila muestre el estado viejo.
          this.applyServerSession(session);
          this.showAsDelivered(item.id, false);
          this.toastService.success('Item marcado como entregado');
        },
        error: (err: unknown) => {
          this.deliveringItemId.set(null);
          this.showAsDelivered(item.id, false);
          this.onKitchenMutationError(err);
        },
      });
  }

  private showAsDelivered(itemId: number, on: boolean): void {
    if (this.deliveringNow().has(itemId) === on) return;
    this.deliveringNow.update((prev) => {
      const next = new Set(prev);
      if (on) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }

  /**
   * Shared error mapper for kitchen-fire mutations invoked from the table
   * session page (markDelivered, fireOrderItems). Mirrors the KDS board's
   * `onMutationError` so the operator gets a SPECIFIC message instead of
   * a generic "Error al …":
   *   - `KitchenMutationError.code` → looked up in `ERROR_MESSAGES`
   *     (parseApiError handles the fallback to DEFAULT_ERROR_MESSAGE).
   *   - Plain string error       → shown as-is (network/auth path).
   *   - Anything else             → generic fallback.
   *
   * The success toast belongs only to the HTTP success callback in
   * `deliverTableSessionItem`; rejected writes arrive here. `canDeliver`
   * also hides the action for pending kitchen items.
   */
  private onKitchenMutationError(err: unknown): void {
    // QUI-1192: same message rules as the station attention (shared util).
    this.toastService.error(kitchenMutationErrorText(err));
  }

  // ── `···` overflow menu (desktop dropdown + mobile action sheet) ───────

  /**
   * Single dispatch point for every `secondaryActions()` entry, invoked from
   * both the desktop `app-dropdown` items and the mobile action sheet.
   */
  onSecondaryAction(id: SecondaryAction['id']): void {
    this.isActionsSheetOpen.set(false);
    switch (id) {
      case 'pay':
        this.openPay();
        return;
      case 'split':
        this.openSplit();
        return;
      case 'room-charge':
        if (
          this.canChargeToRoom() &&
          this.items().length > 0 &&
          !this.hasFinancialSplit() &&
          !this.isAccountSettled() &&
          this.pendingBalance() === 0
        ) {
          this.isRoomChargeOpen.set(true);
        }
        return;
      case 'transfer':
        if (this.isClosed()) return;
        this.tableMoveMode.set('transfer');
        this.isTransferOpen.set(true);
        return;
      case 'reassign':
        if (this.canReassignClosedOrder()) {
          this.tableMoveMode.set('reassign');
          this.isTransferOpen.set(true);
        }
        return;
      case 'customer':
        this.openAssignCustomer();
        return;
      case 'table-status':
        this.openQuickStatusModal(false);
        return;
      case 'history':
        this.openQuickStatusModal(true);
        return;
      case 'close':
        this.closeSession();
        return;
    }
  }

  /**
   * Opens the shared `app-quick-status-modal` (already used by the floor
   * map) with the history timeline collapsed or expanded depending on which
   * menu entry triggered it.
   */
  openQuickStatusModal(showHistory: boolean): void {
    this.statusModalShowsHistory.set(showHistory);
    this.isQuickStatusOpen.set(true);
  }

  /**
   * The modal already calls `TablesService.update` itself (Frente 3 reuse);
   * this just refreshes the session snapshot so `table.status` — and every
   * computed derived from it — reflects the change.
   */
  onTableStatusChanged(_status: TableStatus): void {
    const id = this.session()?.id;
    if (id) this.loadSession(id, { silent: true });
  }

  /**
   * Transfer confirmado: el modal ya hizo el POST y toasteó sus propios
   * errores, así que aquí solo va el toast de éxito + refetch silencioso
   * (mismo `id` de sesión, sin blankeo) + cierre.
   */
  onTransferConfirmed(result: TransferResult): void {
    this.toastService.success(
      result.mode === 'swap'
        ? 'Cuentas intercambiadas entre mesas'
        : 'Cuenta trasladada a la mesa de destino',
    );
    const id = this.session()?.id;
    if (id) this.loadSession(id, { silent: true });
    this.isTransferOpen.set(false);
  }

  onReassignmentConfirmed(newSession: TableSession): void {
    this.isTransferOpen.set(false);
    this.reassignmentEvidence.set(null);
    this.reassignmentFloorLoaded.set(false);
    this.session.set(newSession);
    this.seedKitchenStateFromOrder(newSession);
    this.toastService.success('Orden devuelta a una mesa con una sesión nueva');
    this.loadSession(newSession.id, { silent: true });
    void this.kdsSse.refreshSnapshot().catch(() => {
      this.toastService.error('La mesa se reasignó, pero no se pudo refrescar cocina. Actualiza el tablero KDS.');
    });
    this.panelHistory.finish();
    void this.router.navigate(['/admin/restaurant-ops/tables/session', newSession.id]);
  }

  // ── Assign / change customer ───────────────────────────────────────────

  openAssignCustomer(): void {
    if (this.isClosed()) {
      this.toastService.error('La mesa está cerrada');
      return;
    }
    this.isAssignCustomerOpen.set(true);
  }

  onAssignCustomer(customerId: number | null): void {
    const id = this.session()?.id;
    if (!id) return;
    this.isAssigningCustomer.set(true);
    this.tablesService
      .assignCustomer(id, customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.isAssigningCustomer.set(false);
          this.isAssignCustomerOpen.set(false);
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          this.toastService.success(
            customerId == null
              ? 'Cliente removido de la cuenta'
              : 'Cliente asignado a la cuenta',
          );
        },
        error: (err: unknown) => {
          this.isAssigningCustomer.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al asignar el cliente',
          );
        },
      });
  }

  // ── Checkout (cobro) ───────────────────────────────────────────────────

  openPay(): void {
    if (this.isAccountSettled()) {
      this.toastService.warning(this.accountPaidReason);
      return;
    }
    if (this.hasFinancialSplit()) {
      this.isSplitOpen.set(true);
      return;
    }
    if (this.isClosed()) {
      this.toastService.error('La mesa ya está cerrada');
      return;
    }
    if (this.items().length === 0) {
      this.toastService.error('No hay items para cobrar');
      return;
    }
    this.isPayOpen.set(true);
  }

  onPay(payload: TablePaymentSubmit): void {
    if (this.hasFinancialSplit()) { this.isSplitOpen.set(true); return; }
    const sessionId = this.session()?.id;
    if (!sessionId || this.isClosed()) return;
    if (this.isAccountSettled()) {
      this.isPayOpen.set(false);
      this.toastService.warning(this.accountPaidReason);
      return;
    }
    this.isPaying.set(true);
    this.tablesService
      .payTableSession({
        table_session_id: sessionId,
        store_payment_method_id: payload.store_payment_method_id,
        seller_code: payload.seller_code,
        subtotal: this.orderSubtotal(),
        total_amount: this.orderTotal(),
        expected_amount_due: this.amountToCharge(),
        amount_received: payload.amount_received,
        payment_reference: payload.payment_reference,
        // `0` explícito: el cajero quitó la propina del cobro anulado.
        ...(payload.tip_amount != null
          ? {
              tip_amount: payload.tip_amount,
              tip_type: payload.tip_type,
              tip_value: payload.tip_value,
              tip_waiter_id: payload.tip_waiter_id ?? undefined,
            }
          : {}),
        // QUI-728 (E.1) — el cobro de mesa va a POST /store/payments/pos
        // (CreatePosPaymentDto); el bank_account_id viaja con él.
        bank_account_id: payload.bank_account_id,
        // Multimétodo: `TablePaymentSubmit.payments?` (solo 2+ tramos);
        // `payTableSession` lo prefiere sobre el contrato escalar.
        payments: payload.payments,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isPaying.set(false);
          this.isPayOpen.set(false);
          // QUI-704: the POS sale confirmation does not close the table.
          // QUI-1303: after the charge the waiter decides (or, with nothing
          // left to deliver and the bill settled, it closes on its own).
          this.afterTablePayment(sessionId);
        },
        error: (err: unknown) => {
          this.isPaying.set(false);
          this.toastService.error(
            this.describeAddOrPayError(err, 'Error al procesar el cobro'),
          );
          // Otro equipo pudo cobrar primero: se trae el saldo real.
          this.loadSession(sessionId, { silent: true });
        },
      });
  }

  // ── Pending payments (E2 — staff confirmation) ────────────────────

  /**
   * Fetch pending manual payments for the order backing this session.
   * Renders the "Pagos por confirmar" list + per-row "Confirmar" CTA.
   * Silent: post-action refetches don't trigger the global loading state.
   *
   * QUI-1396 — un solo cobro llega como dos o tres avisos seguidos. Mientras
   * hay una lectura en curso no se lanza otra: se anota y se repite UNA vez al
   * terminar, así la lista queda con lo último sin pedirla de más.
   */
  private paymentsLoading = false;
  private paymentsStale = false;
  loadPendingPayments(sessionId: number, opts: { silent?: boolean } = {}): void {
    if (opts.silent && this.paymentsLoading) {
      this.paymentsStale = true;
      return;
    }
    this.paymentsLoading = true;
    const settled = () => {
      this.paymentsLoading = false;
      if (!this.paymentsStale) return;
      this.paymentsStale = false;
      this.loadPendingPayments(sessionId, { silent: true });
    };
    if (!opts.silent) this.isLoadingPendingPayments.set(true);
    this.tablesService
      .listPayments(sessionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.pendingPayments.set((rows ?? []).filter((row) => row.state === 'pending'));
          this.receivedPayments.set((rows ?? []).filter((row) => row.state !== 'pending'));
          if (!opts.silent) this.isLoadingPendingPayments.set(false);
          settled();
        },
        error: () => {
          // Don't toast on refetch failures — they are usually background
          // and the next interaction will retry. Initial load still gets
          // a clear empty state.
          if (!opts.silent) {
            this.pendingPayments.set([]);
            this.receivedPayments.set([]);
            this.isLoadingPendingPayments.set(false);
          }
          settled();
        },
      });
  }

  /** Tras subir un comprobante: quién y cuándo salen del servidor. */
  onPaymentReceiptChanged(): void {
    const sessionId = this.session()?.id;
    if (sessionId) this.loadPendingPayments(sessionId, { silent: true });
  }

  /** Open the modal in 'confirm' mode for a single pending row. */
  openConfirmPayment(payment: PaymentPendingView): void {
    const blocked = this.confirmBlockedReason(payment);
    if (blocked) {
      this.toastService.warning(blocked);
      return;
    }
    this.pendingConfirmPayment.set(payment);
    this.isConfirmOpen.set(true);
  }

  /**
   * Staff confirms a pending payment. Transitions the row to `succeeded`
   * on the backend, refreshes the pending list, and refreshes the session
   * so order balance + summary reflect the new state. The session
   * REMAINS OPEN — staff can chain confirms until the order is fully paid.
   */
  onConfirmPayment(payload: TablePaymentConfirmSubmit): void {
    const sessionId = this.session()?.id;
    if (!sessionId || this.isConfirmingPayment()) return;
    this.isConfirmingPayment.set(true);
    this.tablesService
      .confirmPayment(sessionId, payload.payment_id, {
        ...(payload.tip_amount != null && payload.tip_amount > 0
          ? { tip_amount: payload.tip_amount }
          : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.isConfirmingPayment.set(false);
          this.isConfirmOpen.set(false);
          this.pendingConfirmPayment.set(null);
          this.toastService.success('Pago confirmado');
          // Silent refetch: keeps the page body intact while the
          // pending row disappears and the order balance updates.
          this.loadPendingPayments(sessionId, { silent: true });
          this.loadSession(sessionId, { silent: true });
        },
        error: (err: unknown) => {
          this.isConfirmingPayment.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al confirmar el pago',
          );
          // La cuenta pudo cambiar en otro equipo: se trae el saldo real.
          this.loadSession(sessionId, { silent: true });
          this.loadPendingPayments(sessionId, { silent: true });
        },
      });
  }

  // ── H3.6 Cargar a habitación ────────────────────────────────────────────
  private readonly lodgingReservations = inject(LodgingReservationsService);
  readonly isRoomChargeOpen = signal(false);
  readonly isChargingRoom = signal(false);

  /** Hotel store (Hotelería) and the folio charge permission. */
  readonly canChargeToRoom = computed(
    () =>
      this.authFacade.isHospitality() &&
      this.authFacade.userPermissions().includes('store:lodging:folio:charge'),
  );

  /**
   * Closes the bill without money: its lines move to the room folio, the
   * table is freed and the guest pays everything at check-out.
   */
  onRoomChargeConfirmed(room: InHouseRoom): void {
    const sessionId = this.session()?.id;
    if (!sessionId || this.isChargingRoom()) return;
    this.isChargingRoom.set(true);
    this.lodgingReservations
      .chargeToRoom({ reservation_room_id: room.reservation_room_id, table_session_id: sessionId })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.isChargingRoom.set(false);
          this.isRoomChargeOpen.set(false);
          this.toastService.success(result.message);
          this.panelHistory.finish();
          this.router.navigate(['/admin/restaurant-ops/tables']);
        },
        error: (err: unknown) => {
          this.isChargingRoom.set(false);
          this.toastService.error(typeof err === 'string' ? err : 'No se pudo cargar a la habitación');
        },
      });
  }

  /** Operator-friendly label for a payment method. */
  paymentMethodLabel(p: PaymentPendingView): string {
    return p.method?.display_name || p.method?.type || '—';
  }

  /** TrackBy for the pending list (avoid DOM thrash on row swaps). */
  trackByPaymentId(_i: number, p: PaymentPendingView): number {
    return p.id;
  }

  // ── Close session ──────────────────────────────────────────────────────

  closeSession(): void {
    const id = this.session()?.id;
    if (!id) return;
    this.dialogService
      .confirm({
        title: 'Cerrar mesa',
        message: this.showsAsPaid()
          ? '¿Cerrar la mesa? La cuenta ya está pagada; los cobros registrados se conservarán.'
          : '¿Cerrar la mesa? La cuenta seguirá activa para ser cobrada después.',
        confirmText: 'Cerrar mesa',
        cancelText: 'Volver',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (!confirmed) return;
        this.closeSession$(id).subscribe({
          next: () => this.toastService.success('Mesa cerrada correctamente'),
          error: (err: unknown) => this.toastService.error(this.closeErrorText(err)),
        });
      });
  }

  /**
   * «Cerrar mesa» (`POST table-sessions/:id/close`): el único cierre de la
   * pantalla, lo usan el botón y el cobro (QUI-1303). Aplica la sesión
   * devuelta; los mensajes los decide quien llama.
   */
  private closeSession$(id: number): Observable<TableSession> {
    this.isClosing.set(true);
    return this.tablesService.closeSession(id).pipe(
      tap((s) => {
        // Cerrada, «Atrás» ya no la reabre (QUI-1374).
        this.panelHistory.finish();
        this.applyServerSession(s);
        this.seedKitchenStateFromOrder(s);
        this.loadReassignmentEvidence(s.order_id);
      }),
      finalize(() => this.isClosing.set(false)),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  private closeErrorText(err: unknown): string {
    return typeof err === 'string' ? err : 'Error al cerrar la mesa';
  }

  // ── Después de cobrar (QUI-1303) ───────────────────────────────────────

  /**
   * QUI-1303 — después de cobrar desde la mesa se relee la cuenta (el cobro
   * pudo dejarla saldada o no, y la mesa sigue abierta: QUI-704):
   *  - saldada y sin nada por entregar → se cierra sola con «Cerrar mesa» y
   *    la orden se finaliza («Finalizar orden»), sin preguntar;
   *  - si no → «¿Desea cerrar mesa?» con «No cerrar mesa» / «Sí cerrar mesa».
   * El cobro ya quedó hecho: nada de esto lo toca ni lo revierte.
   */
  private afterTablePayment(sessionId: number): void {
    this.tablesService
      .getSession(sessionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          if (s.closed_at) {
            this.panelHistory.finish();
            this.toastService.success('Cobro realizado');
            this.leaveToFloor();
          } else if (s.paid_at && !this.hasPendingDelivery(s)) {
            this.autoCloseSettledTable(sessionId);
          } else {
            this.offerCloseAfterPayment(sessionId);
          }
        },
        // Sin la cuenta fresca no se cierra nada solo: se pregunta.
        error: () => this.offerCloseAfterPayment(sessionId),
      });
  }

  /** ¿Queda alguna línea activa sin entregar al cliente? */
  private hasPendingDelivery(s: TableSession): boolean {
    return (s.order?.order_items ?? []).some(
      (it) =>
        it.cancelled_at == null &&
        it.delivered_at == null &&
        latestKitchenStatus(it) !== 'delivered',
    );
  }

  private offerCloseAfterPayment(sessionId: number): void {
    const name = this.session()?.table?.name;
    this.dialogService
      .confirm({
        title: '¿Desea cerrar mesa?',
        message: `El cobro se registró. ¿Desea cerrar la mesa${name ? ` «${name}»` : ''}?`,
        confirmText: 'Sí cerrar mesa',
        cancelText: 'No cerrar mesa',
        confirmVariant: 'primary',
        // En `sm` los dos botones no caben y se recortan (QUI-1362).
      }, { size: 'md' })
      .then((confirmed) => {
        if (!confirmed) {
          this.toastService.success(
            'Cobro realizado. La mesa sigue abierta: ciérrala desde «Cerrar mesa».',
          );
          this.leaveToFloor();
          return;
        }
        this.closeSession$(sessionId).subscribe({
          next: () => {
            this.toastService.success('Cobro realizado y mesa cerrada');
            this.leaveToFloor();
          },
          // La mesa queda abierta en pantalla para que el mesero vea el motivo.
          error: (err: unknown) => this.toastService.error(this.closeErrorText(err)),
        });
      });
  }

  /**
   * Cuenta saldada y todo entregado: «Cerrar mesa» y luego «Finalizar orden»
   * (el mismo `flow/confirm-delivery` del detalle de la orden, que vuelve a
   * exigir saldo cero y cocina entregada). Una orden que el cobro ya dejó
   * finalizada no se toca.
   */
  private autoCloseSettledTable(sessionId: number): void {
    this.closeSession$(sessionId).subscribe({
      next: (closed) => {
        const state = closed.order?.state;
        if (state !== 'processing' && state !== 'delivered') {
          this.toastService.success('Cobro realizado. Todo estaba entregado: mesa cerrada.');
          this.leaveToFloor();
          return;
        }
        this.storeOrdersService
          .flowConfirmDelivery(String(closed.order_id))
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.toastService.success(
                'Cobro realizado. Todo estaba entregado: mesa cerrada y orden finalizada.',
              );
              this.leaveToFloor();
            },
            error: (err: unknown) => {
              const reason = (err as { message?: string } | null)?.message;
              this.toastService.warning(
                `Mesa cerrada, pero la orden no se pudo finalizar${reason ? `: ${reason}` : '.'} Finalízala desde el detalle de la orden.`,
              );
              this.leaveToFloor();
            },
          });
      },
      error: (err: unknown) => this.toastService.error(this.closeErrorText(err)),
    });
  }

  private leaveToFloor(): void {
    this.router.navigate(['/admin/restaurant-ops/tables']);
  }

  // ── UI helpers ─────────────────────────────────────────────────────────

  trackById(_i: number, item: TableSessionOrderItem): number {
    return item.id;
  }

  onHeaderAction(actionId: string): void {
    switch (actionId) {
      case 'view-order': {
        const orderId = this.session()?.order_id;
        if (orderId) {
          void this.router.navigate(['/admin/orders', orderId], {
            queryParams: { return_to: this.router.url },
          });
        }
        return;
      }
      case 'close':
        this.closeSession();
        return;
      case 'pay':
        this.openPay();
        return;
      case 'add-items':
        this.openAddItems();
        return;
    }
  }

  /**
   * Precio de lista (con impuesto) de una línea con promo, para el tachado y
   * el ahorro de la cuenta. Sale de `total_before_discount`, el mismo campo
   * del detalle de la orden, así ambas pantallas muestran la misma cifra.
   * `null` = el backend no lo informó o no supera lo cobrado: no se tacha
   * nada (mejor no mostrar que mostrar la base como si fuera el precio).
   */
  itemListTotal(item: TableSessionOrderItem): number | null {
    if (item.discounted_total_price == null) return null;
    if (item.total_before_discount == null) return null;
    const list = Number(item.total_before_discount);
    const charged = Number(item.discounted_total_price);
    return Number.isFinite(list) && list > charged ? list : null;
  }

  /** Ahorro de la línea con impuesto: lista − cobrado. `null` sin tachado. */
  itemSavings(item: TableSessionOrderItem): number | null {
    const list = this.itemListTotal(item);
    if (list == null) return null;
    return (
      Math.round((list - Number(item.discounted_total_price)) * 100) / 100
    );
  }
}

import { Component, computed, effect, inject, OnInit, signal, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { ReportPaymentLauncherComponent } from '../../../../reported-payments/components/report-payment-launcher.component';
import { reportedByLabel } from '../../../../reported-payments/reported-payments.model';
import { PaymentReceiptControlComponent } from '../../../../payment-center/components/payment-receipt-control/payment-receipt-control.component';
import {
  PAYMENT_CONFIRM_BY_CASHIER,
  canConfirmTablePayments,
} from '../../../../../../../core/utils/payment-confirm-permission.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { interval, timeout, tap } from 'rxjs';
import {
  CardComponent,
  StickyHeaderComponent,
  StickyHeaderActionButton,
  StickyHeaderBadgeColor,
  BadgeComponent,
  BadgeVariant,
  ButtonComponent,
  IconComponent,
  SpinnerComponent,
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
import {
  DeliveredItemCancellationComponent,
  type DeliveredCancellationTarget,
} from '../../../../orders/components/delivered-item-cancellation/delivered-item-cancellation.component';
import {
  CANCEL_DELIVERED_BY_MANAGER,
  canCancelDelivered,
} from '../../../../orders/components/delivered-item-cancellation/delivered-cancel.util';
import { CANCEL_REASON_PRESETS } from '../../../../../../../shared/constants/cancel-reasons.constant';
import { CurrencyPipe } from '../../../../../../../shared/pipes/index';
import { kitchenStatusVariant } from '../../../../../../../shared/utils/status-tone.util';
import { TableSessionOrderItem, KitchenTicketItemRefStatus, PaymentPendingView } from '../../interfaces';
import {
  TablesService,
  InformalNotesConflictError,
} from '../../services/tables.service';
import { KitchenTicketsService } from '../../../kds/services';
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
  lineServicePhase,
  LineServicePhase,
} from '../../../kds/utils/order-item-service-state.util';
import { printableKitchenTicketIds } from '../../../kds/utils/printable-tickets.util';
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
import {
  TablePaymentModalComponent,
  TablePaymentConfirmSubmit,
} from '../../components/table-payment-modal/table-payment-modal.component';
import { PanelDatePipe } from '../../../../../../../shared/pipes/panel-date.pipe';
import { TableAccountActions } from '../../account/table-account-actions.base';
import { TableAccountWindowsComponent } from '../../components/table-account-windows/table-account-windows.component';
import type { TableAccountAction, TableAccountActionId } from '../../utils/table-actions.util';
import { VexFabClearDirective } from '../../../../../../../shared/components/vex-floating-avatar/vex-fab-clear.directive';
import { LoyaltyPanelComponent } from '../../../../loyalty-counter/loyalty-panel.component';
import { finishInBackground } from '../../../../../../../core/utils/finish-in-background.util';

/** Un producto de la cuenta, listo para pintar su línea (QUI-1346). */
interface SessionLine {
  item: TableSessionOrderItem;
  view: TableItemLineView;
  action: TableItemLineAction | null;
  remove: TableItemLineRemove | null;
}

/** «Opciones» de la cuenta: agregar, enviar, imprimir y «Ver orden» ya tienen su botón. */
const HEADER_MENU_ACTIONS: readonly TableAccountActionId[] = [
  'pay',
  'split',
  'room-charge',
  'transfer',
  'customer',
  'table-status',
  'history',
  'close',
];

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
    PanelDatePipe,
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
    DeliveredItemCancellationComponent,
    CurrencyPipe,
    TableItemGroupsComponent,
    TableItemLineComponent,
    SplitAccountsPanelComponent,
    TablePaymentModalComponent,
    KitchenConfirmModalComponent,
    TableAccountWindowsComponent,
    AlertBannerComponent,
    VexFabClearDirective,
    ReportPaymentLauncherComponent,
    LoyaltyPanelComponent,
  ],
  templateUrl: './table-session-page.component.html',
  styleUrl: './table-session-page.component.scss',
})
export class TableSessionPageComponent extends TableAccountActions implements OnInit {
  private readonly route = inject(ActivatedRoute);

  protected override accountSessionId(): number {
    return Number(this.route.snapshot.paramMap.get('id'));
  }

  protected override onAccountPaymentEvent(sessionId: number): void {
    this.loadPendingPayments(sessionId, { silent: true });
  }

  readonly waiterName = computed(() => {
    const waiter = this.session()?.table?.waiter;
    return waiter ? `${waiter.first_name} ${waiter.last_name}`.trim() : null;
  });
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

  // ── Pending payments (E2 — staff confirmation) ────────────────────
  /** Pending manual payments for the order backing this session. */
  readonly pendingPayments = signal<PaymentPendingView[]>([]);
  /** QUI-1488 — todos ya se confirmaron aquí y solo falta verificarlos en Pagos. */
  readonly onlyAwaitingBank = computed(() => this.pendingPayments().every((payment) => payment.awaiting_bank));
  /** QUI-1519 — caja registra lo avisado en el cobro de la mesa, que abre con todo puesto. */
  protected readonly canRegisterReports = computed(() => this.canConfirmPayments());
  protected readonly hasReports = computed(() => this.pendingPayments().some((payment) => payment.reported));
  /** «Avisar pago» se vuelve a consultar cuando cambian la cuenta o sus pagos. */
  protected readonly reportsKey = computed(() =>
    [
      this.orderTotal(),
      this.session()?.order?.balance_due,
      ...this.pendingPayments().map((payment) => `${payment.id}:${payment.amount}:${payment.awaiting_bank}:${payment.bank_rejected}`),
    ].join('|'),
  );

  protected reporterOf(payment: PaymentPendingView): string | null {
    const mark = payment.reported;
    return mark ? reportedByLabel({ source: mark.source, reported_by: mark.by_name }) : null;
  }

  protected override registerReports(): void {
    this.isPendingPaymentsOpen.set(false);
    super.registerReports();
  }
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

  // ── Derived state ─────────────────────────────────────────────────────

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

  /** Por qué no se puede confirmar un pago del comensal; `null` si se puede. */
  confirmBlockedReason(payment: PaymentPendingView): string | null {
    if (!this.canConfirmPayments()) return PAYMENT_CONFIRM_BY_CASHIER;
    if (this.isAccountSettled()) return this.accountPaidReason;
    if (payment.bank_rejected) return 'En Pagos marcaron que no llegó. Pide un comprobante nuevo o usa «Cobrar».';
    const due = this.session()?.order?.balance_due;
    return due != null && Number(payment.amount) > due + 0.01
      ? 'Este pago supera lo que falta por cobrar. Usa «Cobrar».'
      : null;
  }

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
  readonly secondaryActions = computed<TableAccountAction[]>(() => {
    if (this.isClosed()) {
      return this.canReassignClosedOrder()
        ? [{ id: 'reassign', label: 'Volver a asignar mesa', icon: 'arrow-right-left' }]
        : [];
    }
    return this.accountActions().filter((action) => HEADER_MENU_ACTIONS.includes(action.id));
  });

  constructor() {
    super();
    // Single page-wide clock tick driving `elapsedSinceOpen` + `firedMinutesFor`.
    interval(60_000)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.now.set(Date.now()));

    // QUI-1519 — se llegó desde un aviso de pago (`?cobrar=1`): se abre el cobro una vez.
    let payOnLoad = this.route.snapshot.queryParamMap?.get('cobrar') === '1';
    effect(() => {
      if (!payOnLoad || this.isLoading() || !this.session()?.order_id) return;
      payOnLoad = false;
      untracked(() => {
        if (this.canRegisterReports() && this.checkoutEnabled()) this.openPay();
      });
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

  // ── Kitchen state (SSE + findOne seam) ─────────────────────────────────

  /**
   * QUI-1210: the account is charged: lines are refunded from the order detail. Live payments decide, as in the
   * server: `paid_at` outlives a voided charge and only counts when the payments are unknown.
   */
  readonly isAccountCharged = computed(() => this.session()?.order?.has_settled_payment ?? this.isPaid());

  readonly chargedLineText = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
  readonly partlyPaidLineText = 'La cuenta tiene un pago parcial: cancélalo desde el detalle de la orden';
  readonly invoicedLineText = 'Esta orden ya tiene factura electrónica: se corrige con una nota crédito';
  readonly firedOrDeliveredLineText = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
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

  // ── QUI-1440: cancelar un producto ya entregado ─────────────────────────
  readonly deliveredCancellation = signal<DeliveredCancellationTarget | null>(null);
  readonly mayCancelDelivered = computed(() => canCancelDelivered(this.authFacade));

  /** Queda saldo por pagar: lo entregado se cancela aunque haya un abono (lo decide el servidor). */
  private deliveredCancellable(item: TableSessionOrderItem): boolean {
    return (
      !this.isClosed() &&
      !this.hasFinancialSplit() &&
      !item.cancelled_at &&
      item.delivered_at != null &&
      this.session()?.order?.delivered_cancel === 'available'
    );
  }

  /** Hay un pago pero todavía se debe: ya no es «reembólsalo». */
  readonly isPartlyPaid = computed(
    () => this.isAccountCharged() && this.session()?.order?.delivered_cancel === 'available',
  );

  /** Con factura emitida, lo entregado se corrige con nota crédito. */
  readonly isInvoiced = computed(() => this.session()?.order?.delivered_cancel === 'invoiced');

  private openDeliveredCancellation(item: TableSessionOrderItem): void {
    const order = this.session()?.order;
    if (!order || this.deliveredCancellation() || !this.mayCancelDelivered()) return;
    this.deliveredCancellation.set({
      orderId: order.id,
      itemId: item.id,
      itemName: item.product_name,
      quantity: Number(item.quantity) || 1,
      maxUnits: partialCancelMaxUnits(item, order),
      partialNotice: partialCancelPromoNotice(item, order),
      currentTotal: Number(order.grand_total) || 0,
      serverPreview: Number(order.discount_amount) > 0,
    });
  }

  onDeliveredCancellationChanged(): void {
    const sessionId = this.session()?.id;
    if (sessionId) this.loadSession(sessionId, { silent: true });
  }

  onDeliveredRefundRequired(message: string): void {
    this.deliveredCancellation.set(null);
    this.toastService.warning(message);
    this.onDeliveredCancellationChanged();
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
    if (this.deliveredCancellable(item)) {
      return this.mayCancelDelivered() ? null : CANCEL_DELIVERED_BY_MANAGER;
    }
    if (this.isInvoiced() && this.isDelivered(item)) return this.invoicedLineText;
    if (this.isPartlyPaid()) return this.partlyPaidLineText;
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
        if (this.autoDelivery.waiting().has(item.id)) {
          return { label: 'Entregando…', variant: this.kitchenBadgeVariant('delivered'), icon: 'check' };
        }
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
    if (this.deliveredCancellable(item) && this.mayCancelDelivered()) {
      return {
        ariaLabel: `Cancelar ${item.product_name}, ya entregado`,
        loading: this.deliveredCancellation()?.itemId === item.id,
      };
    }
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
    // QUI-1458: el servidor ya la está entregando.
    if (this.autoDelivery.waiting().has(item.id)) return false;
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
  readonly printableTicketIds = computed<number[]>(() =>
    printableKitchenTicketIds(
      this.items(),
      this.session()?.order?.kitchen_paper_ticket_ids,
      this.kitchenTicketPrint.isHybridKitchen(),
    ),
  );

  /** Boton "Imprimir comanda" (cocina fisica o hibrida, QUI-1301): reimprime los tickets de la cuenta. */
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
    if (this.deliveredCancellable(item)) {
      this.openDeliveredCancellation(item);
      return;
    }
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
                  if (s.loyalty_reward_released) {
                    this.toastService.info('El premio volvió a la tarjeta del cliente: lo puede usar en otra compra.');
                  }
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
          if (s.loyalty_reward_released) {
            this.toastService.info('El premio volvió a la tarjeta del cliente: lo puede usar en otra compra.');
          }
        },
        error: (err: unknown) => {
          this.removingItemId.set(null);
          this.cancellationError.set(
            typeof err === 'string' ? err : 'Error al cancelar el plato',
          );
        },
      });
  }

  // ── Fire to kitchen ────────────────────────────────────────────────────

  /** Fire a single dish from its row. */
  fireItem(item: TableSessionOrderItem): void {
    if (this.isClosed()) return;
    this.fire([item.id], item.id);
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

  // ── `···` overflow menu (desktop dropdown + mobile action sheet) ───────

  /**
   * Single dispatch point for every `secondaryActions()` entry, invoked from
   * both the desktop `app-dropdown` items and the mobile action sheet.
   */
  onSecondaryAction(id: TableAccountActionId): void {
    this.isActionsSheetOpen.set(false);
    this.runAccountAction(id);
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
      // Con mala señal, una lectura colgada no puede frenar los avisos siguientes.
      .pipe(timeout(15_000), takeUntilDestroyed(this.destroyRef))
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
    const orderId = this.session()?.order_id;
    const since = Date.now();
    this.tablesService
      .confirmPayment(sessionId, payload.payment_id, {
        ...(payload.tip_amount != null && payload.tip_amount > 0
          ? { tip_amount: payload.tip_amount }
          : {}),
        // Se perdió la respuesta: si quedó confirmado, aquí no se puede reintentar.
      }, () => void this.saleTicket.afterCharge(orderId, { invoice: false, uncertain: true, since }))
      .pipe(
        tap((result) => {
          // Si otro equipo ya lo había confirmado, él imprimió el ticket.
          // Confirmar el pago del comensal no emite la factura: no se espera.
          if (result?.payment_confirmation_applied !== false) {
            void this.saleTicket.afterCharge(orderId, { invoice: false });
            if (orderId && result?.awaiting_transfer) this.saleTicket.trackTransfer(orderId, result);
          } else if (result.lost_since !== undefined) {
            void this.saleTicket.afterCharge(orderId, { invoice: false, uncertain: true, since: result.lost_since });
          }
        }),
        finishInBackground(),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          this.isConfirmingPayment.set(false);
          this.isConfirmOpen.set(false);
          this.pendingConfirmPayment.set(null);
          if (result?.awaiting_transfer) {
            this.toastService.info(
              'Transferencia por verificar en Pagos. La cuenta sigue pendiente y la mesa queda abierta.',
            );
          } else {
            this.toastService.success('Pago confirmado');
          }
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

  /** Operator-friendly label for a payment method. */
  paymentMethodLabel(p: PaymentPendingView): string {
    return p.method?.display_name || p.method?.type || '—';
  }

  /** TrackBy for the pending list (avoid DOM thrash on row swaps). */
  trackByPaymentId(_i: number, p: PaymentPendingView): number {
    return p.id;
  }

  // ── UI helpers ─────────────────────────────────────────────────────────

  trackById(_i: number, item: TableSessionOrderItem): number {
    return item.id;
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'view-order' || actionId === 'close' || actionId === 'pay' || actionId === 'add-items') {
      this.runAccountAction(actionId);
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

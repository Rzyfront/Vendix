import { printFailureMessage } from '../../../../../../shared/services/vendix-print/direct-print.service';
import { computed, DestroyRef, Directive, effect, inject, signal, untracked } from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { auditTime, filter, finalize, forkJoin, Observable, Subject, switchMap, tap, throttleTime } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components/index';
import {
  TimelineStep,
  TimelineVariant,
} from '../../../../../../shared/components/timeline/timeline.interfaces';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { parseApiError, readInsufficientStockItems } from '../../../../../../core/utils/parse-api-error';
import { formatStockShortageSummary } from '../../../../../../core/utils/stock-shortage.util';
import { canConfirmTablePayments } from '../../../../../../core/utils/payment-confirm-permission.util';
import { resolvePosLayout } from '../../../../../../core/utils/layout-mode.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  KitchenTicketItemRefStatus,
  SplitResult,
  Table,
  TableOrderReassignmentEvidence,
  TableSession,
  TableSessionAddItem,
  TableSessionOrderItem,
  TableStatus,
  TransferResult,
} from '../interfaces';
import { AutoDeliveryWait, offerUndoAdded } from '../utils/auto-delivery-ui.util';
import { TablesService } from '../services/tables.service';
import { AdminTablesSseService } from '../services/admin-tables-sse.service';
import { KdsSseService, KitchenTicketsService } from '../../kds/services';
import { KitchenTicketPrintService } from '../../kds/services/kitchen-ticket-print.service';
import type { FireConfirmPayload, FireItemExclusion, FirePreview } from '../../kds/interfaces';
import {
  latestKitchenStatus,
  resolveKitchenStatus,
} from '../../kds/utils/order-item-service-state.util';
import { kitchenMutationErrorText } from '../../kds/utils/kitchen-mutation-error.util';
import {
  announceFireResult,
  announceRecipeGaps,
  buildFireOrderItemsPayload,
} from '../../kds/utils/kitchen-fire.util';
import { PosTicketService } from '../../../pos/services/pos-ticket.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';
import { StoreOrdersService } from '../../../orders/services/store-orders.service';
import { LodgingReservationsService } from '../../../hospitality/reservations/services/lodging-reservations.service';
import type { InHouseRoom } from '../../../hospitality/reservations/interfaces/folio.interface';
import type {
  LoyaltyReward,
  LoyaltySaleCustomer,
  LoyaltySaleLine,
  PreparedLoyaltyReward,
} from '../../../loyalty-counter/loyalty-counter.model';
import { LoyaltyCounterService } from '../../../loyalty-counter/loyalty-counter.service';
import { hasRewardProduct, saleSummary } from '../../../loyalty-counter/loyalty-counter.util';
import type { AddItemsAccountLine } from '../components/add-items-modal/add-items-modal.component';
import type { TablePaymentSubmit } from '../components/table-payment-modal/table-payment-modal.component';
import {
  ACCOUNT_CHARGED_ADD_REASON,
  ACCOUNT_PAID_REASON,
  AWAITING_TRANSFER_REASON,
  buildTableAccountActions,
  TableAccountActionId,
  TableAccountState,
} from '../utils/table-actions.util';

/** Ventana que junta las relecturas de la cuenta por avisos en vivo. */
export const LIVE_RELOAD_WINDOW_MS = 700;

export const ACCOUNT_CHANGED_WHILE_CHARGING =
  'La cuenta cambió en otro equipo. Revisa el total antes de cobrar.';

/** QUI-1492 — un premio que espera a que su producto entre a esta cuenta. */
interface WaitingTableReward extends PreparedLoyaltyReward {
  session_id: number;
  customer_id: number;
  name: string;
}

/**
 * QUI-1389 — la cuenta abierta de una mesa y todo lo que se hace con ella:
 * cobrar, dividir, agregar, enviar a cocina, cambiar de mesa, cliente, estado,
 * cargo a habitación, imprimir y cerrar.
 *
 * La heredan la pantalla de la cuenta (`TableSessionPageComponent`) y el menú
 * rápido del plano y «Ocupadas» (`TableQuickActionsComponent`): hay UN solo
 * camino de cobro. Las ventanas están en `TableAccountWindowsComponent`.
 */
@Directive()
export abstract class TableAccountActions {
  protected readonly tablesService = inject(TablesService);
  protected readonly loyalty = inject(LoyaltyCounterService);
  protected readonly currencyFormat = inject(CurrencyFormatService);
  protected readonly kitchenService = inject(KitchenTicketsService);
  protected readonly posTicket = inject(PosTicketService);
  protected readonly saleTicket = inject(SaleTicketAutoPrintService);
  protected readonly kitchenTicketPrint = inject(KitchenTicketPrintService);
  protected readonly kdsSse = inject(KdsSseService);
  protected readonly adminTablesSse = inject(AdminTablesSseService);
  protected readonly settingsFacade = inject(StoreSettingsFacade);
  protected readonly authFacade = inject(AuthFacade);
  protected readonly toastService = inject(ToastService);
  protected readonly dialogService = inject(DialogService);
  protected readonly storeOrdersService = inject(StoreOrdersService);
  protected readonly router = inject(Router);
  protected readonly panelHistory = inject(PanelHistoryService);
  protected readonly destroyRef = inject(DestroyRef);
  /** QUI-1458 — lo recién agregado que el servidor está entregando solo. */
  protected readonly autoDelivery = new AutoDeliveryWait(this.destroyRef);
  /** Relecturas de la cuenta pedidas por avisos en vivo. */
  private readonly liveReload$ = new Subject<number>();
  /** Productos cambiados en otro equipo: se juntan en una sola lectura. */
  private readonly itemsChanged$ = new Subject<number>();
  /** Último aviso recibido al pedir la lectura más reciente de la cuenta. */
  private readMark = this.adminTablesSse.currentSeq();
  /** Lecturas pedidas y última aplicada: una más vieja no pisa a una más nueva. */
  private reads = 0;
  private lastAppliedRead = 0;
  /** Sube con lo que se hace aquí: una lectura pedida antes no lo deshace. */
  private localChanges = 0;

  readonly session = signal<TableSession | null>(null);

  /** Cuenta que atiende esta pantalla, aunque aún no haya cargado. */
  protected abstract accountSessionId(): number;

  /** Un pago de esta cuenta cambió en otro equipo. */
  protected onAccountPaymentEvent(_sessionId: number): void {}

  /** El proceso de esta pantalla terminó: «Atrás» ya no la reabre (QUI-1374). */
  protected finishScreen(): void {
    this.panelHistory.finish();
  }

  /** Terminó con la mesa: se vuelve al plano. */
  protected leaveToFloor(): void {
    this.router.navigate(['/admin/restaurant-ops/tables']);
  }

  protected readonly paidFromSseSessionId = signal<number | null>(null);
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

  readonly isSplitting = signal(false);
  readonly isClosing = signal(false);
  readonly isPaying = signal(false);
  readonly isAssigningCustomer = signal(false);

  /** Quick-status modal (table status change + history). */
  readonly isQuickStatusOpen = signal(false);
  readonly statusModalShowsHistory = signal(false);
  /** Transfer modal (cambiar de mesa / swap de cuentas). */
  readonly isTransferOpen = signal(false);
  readonly tableMoveMode = signal<'transfer' | 'reassign'>('transfer');

  /**
   * Live kitchen state merged from SSE: order_item_id → kitchen status.
   * Seeded/refreshed from `kitchen_ticket_items` on every findOne, then
   * upserted by KDS ticket events that touch this order.
   */
  protected readonly liveKitchenState = signal<
    Map<number, KitchenTicketItemRefStatus>
  >(new Map());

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

  /** Pending `prepared` items still alive, plus what only goes on the paper ticket (QUI-1507). */
  protected readonly pendingPreparedItems = computed<TableSessionOrderItem[]>(() =>
    this.items().filter(
      (it) =>
        !it.cancelled_at &&
        ((this.isPrepared(it) && !this.isItemFired(it)) || this.paperPendingIds().has(it.id)),
    ),
  );

  /** QUI-1507 — cocina física e híbrida: lo elegido que no se prepara y aún no sale en la comanda. */
  protected readonly paperPendingIds = computed<ReadonlySet<number>>(
    () => new Set(this.session()?.order?.kitchen_paper_pending_item_ids ?? []),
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
      : ACCOUNT_PAID_REASON;
  }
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

  /** QUI-1488 — «Esperar la confirmación»: ya se cobró y falta verificar la transferencia. */
  readonly awaitsTransfer = computed(() => this.session()?.order?.awaiting_transfer === true);

  /** Por qué no se puede cobrar ahora; `null` si se puede. */
  readonly chargeBlockedReason = computed(() =>
    this.isAccountSettled()
      ? this.accountPaidReason
      : this.awaitsTransfer()
        ? AWAITING_TRANSFER_REASON
        : this.loyaltyPending()
          ? 'Se está poniendo el premio del cliente. Espera un momento.'
          : null,
  );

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
    // QUI-1488: si solo espera el pago de un comensal, la cuenta sigue abierta y se le agrega.
    const state = this.session()?.order?.state;
    if (this.awaitsTransfer() && state !== 'draft') return AWAITING_TRANSFER_REASON;
    return this.isAccountSettled() && state != null && state !== 'draft'
      ? ACCOUNT_CHARGED_ADD_REASON
      : null;
  });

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

  /** Lo que decide qué se puede hacer con la cuenta. */
  protected readonly accountState = computed<TableAccountState>(() => ({
    checkoutEnabled: this.checkoutEnabled(),
    canChargeToRoom: this.canChargeToRoom(),
    hasItems: this.items().length > 0,
    canPrint: this.canPrintTicket(),
    pendingFire: this.pendingPreparedItems().length,
    split: this.hasFinancialSplit(),
    settled: this.isAccountSettled(),
    paidReason: this.accountPaidReason,
    awaitingTransfer: this.awaitsTransfer(),
    reportsToRegister:
      this.session()?.order?.has_reported_payments === true && canConfirmTablePayments(this.authFacade),
    pendingBalance: this.pendingBalance(),
    addItemsBlockedReason: this.addItemsBlockedReason(),
    hasCustomer: !!this.customer() || !!this.customerAlias()?.trim(),
  }));

  /**
   * QUI-1389 — acciones de la cuenta abierta con sus condiciones. La pantalla de
   * la cuenta muestra una parte en «Opciones»; el plano y «Ocupadas», solo las
   * que se pueden hacer (`buildTableMenuActions`).
   */
  readonly accountActions = computed(() => buildTableAccountActions(this.accountState()));

  constructor() {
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

    // QUI-1396 — un solo cobro trae varios avisos seguidos: el primero relee ya y
    // los demás se juntan en una lectura final, con todo guardado. Solo para
    // avisos: lo que se lee para actuar o después de actuar va directo.
    this.liveReload$
      .pipe(
        throttleTime(LIVE_RELOAD_WINDOW_MS, undefined, { leading: true, trailing: true }),
        takeUntilDestroyed(),
      )
      .subscribe((sessionId) => this.loadSession(sessionId, { silent: true }));

    // Otro equipo agregó, quitó o cambió productos, o volvió la conexión: una
    // sola lectura por ráfaga, y ninguna si ya se leyó después del aviso.
    const changeSeq = computed(() => {
      const session = this.session();
      return session?.order_id && !session.closed_at
        ? this.adminTablesSse.accountChangeSeq(session.order_id)
        : 0;
    });
    effect(() => {
      if (changeSeq() <= this.readMark) return;
      const sessionId = untracked(this.session)?.id;
      if (sessionId) this.itemsChanged$.next(sessionId);
    });
    this.itemsChanged$
      .pipe(auditTime(LIVE_RELOAD_WINDOW_MS), takeUntilDestroyed())
      .subscribe((sessionId) => {
        if (this.session()?.id !== sessionId || changeSeq() <= this.readMark) return;
        this.loadSession(sessionId, { silent: true, fromOtherDevice: true });
      });

    // The staff event carries the session identity, not its persisted paid_at.
    // Keep an optimistic flag while a silent detail read fetches the exact value.
    effect(() => {
      const event = this.adminTablesSse.lastEvent();
      if (event?.type !== 'session_paid') return;
      const sessionId = this.accountSessionId();
      if (event.data.table_session_id !== sessionId) return;
      untracked(() => {
        this.localChanges++;
        this.paidFromSseSessionId.set(sessionId);
        // QUI-1343 — el aviso solo sale con la cuenta saldada: «Cobrar» se
        // apaga ya, sin esperar la recarga que trae los valores exactos.
        this.session.update((s) =>
          s?.id === sessionId && s.order
            ? { ...s, order: { ...s.order, has_settled_payment: true, balance_due: 0 } }
            : s,
        );
        this.liveReload$.next(sessionId);
      });
    });

    // QUI-1343 — un pago parcial confirmado en otro equipo cambia lo que falta:
    // sin recargar, aquí se seguiría pidiendo el total.
    effect(() => {
      const event = this.adminTablesSse.lastEvent();
      if (!event) return;
      const sessionId = this.accountSessionId();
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
        this.liveReload$.next(sessionId);
        this.onAccountPaymentEvent(sessionId);
        // En cuentas divididas, cada cuenta muestra sus propios pagos.
        this.splitRefreshKey.update((value) => value + 1);
      });
    });

    // QUI-1458 — algo no se pudo entregar solo (p. ej. sin existencias): se dice
    // por qué y la línea recupera su botón «Entregar».
    effect(() => {
      const event = this.adminTablesSse.lastEvent();
      if (event?.type !== 'order.list_updated') return;
      const data = event.data as Record<string, unknown> | undefined;
      const failed = data?.['auto_delivery_failed'];
      if (!Array.isArray(failed) || Number(data?.['order_id']) !== untracked(this.session)?.order_id) {
        return;
      }
      untracked(() => {
        const lines = failed as Array<{ order_item_id: number; product_name: string; reason: string }>;
        this.autoDelivery.release(lines.map((line) => line.order_item_id));
        this.toastService.warning(
          `Quedó por entregar: ${lines.map((line) => `${line.product_name} (${line.reason})`).join(', ')}`,
        );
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
   *
   * `opts.fromOtherDevice`: la pidió un aviso de productos. Si cambia lo que se
   * debe con una ventana de cobro abierta, se dice: el total cambia en pantalla
   * justo cuando la persona puede estar por cobrar.
   */
  loadSession(id: number, opts: { silent?: boolean; fromOtherDevice?: boolean } = {}): void {
    if (!opts.silent) this.isLoading.set(true);
    const read = ++this.reads;
    const localChanges = this.localChanges;
    this.readMark = this.adminTablesSse.currentSeq();
    this.tablesService
      .getSession(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          if (opts.silent && read < this.lastAppliedRead) return;
          if (opts.silent && localChanges !== this.localChanges) {
            // Se pidió antes de lo que se acaba de hacer aquí: se vuelve a leer.
            this.readMark = -1;
            this.itemsChanged$.next(id);
            return;
          }
          this.lastAppliedRead = read;
          const due = this.amountToCharge();
          this.applyServerSession(s);
          this.localChanges = localChanges;
          if (
            opts.fromOtherDevice &&
            (this.isPayOpen() || this.isRoomChargeOpen()) &&
            !this.isPaying() &&
            !this.isAccountSettled() &&
            Math.abs(this.amountToCharge() - due) > 0.01
          ) {
            this.toastService.warning(ACCOUNT_CHANGED_WHILE_CHARGING);
          }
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
  protected applyServerSession(incoming: TableSession): void {
    this.localChanges++;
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

  protected loadReassignmentEvidence(orderId: number): void {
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

  /**
   * Derive the active kitchen status for an item from the
   * `kitchen_ticket_items` carried by the findOne contract: prefer a
   * non-terminal row (in_preparation/ready/pending) over the most recent
   * terminal one. Returns null when never fired.
   */
  protected deriveStaticKitchenStatus(
    item: TableSessionOrderItem,
  ): KitchenTicketItemRefStatus | null {
    // QUI-1192: most-recent-wins rule shared with the station attention.
    return latestKitchenStatus(item);
  }

  /** Seed the live map from the order's findOne `kitchen_ticket_items`. */
  protected seedKitchenStateFromOrder(s: TableSession | null): void {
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
  protected mergeTicketsForOrder(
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

  readonly splitLockedAddReason = 'Cuenta dividida: quita la división para agregar productos';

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
      // QUI-1492 — recién cobrada, los sellos alcanzan a salir en el tiquete.
      if (this.loyalty.open() && this.loyaltyCustomer() && this.isAccountSettled()) {
        await this.loyalty.saleReady(orderId);
      }
      await this.posTicket.printOrderTicket(orderId);
    } catch (error) {
      console.error('Error al imprimir el ticket de la mesa:', error);
      this.toastService.error(printFailureMessage(error, 'No se pudo imprimir el ticket'));
    } finally {
      this.ticketPrinting.set(false);
    }
  }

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
    // Un segundo toque mientras se guarda agregaría (y enviaría) todo dos veces.
    if (!id || this.isAddingItems()) return;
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
          this.announceAdded(items.length, beforeIds);
          this.applyWaitingReward();
          if (s.loyalty_reward_released) {
            this.toastService.info('El premio ya no aplica en esta cuenta y volvió a la tarjeta del cliente.');
          }
          // QUI-1306: flag «Enviar a cocina al agregar productos» (Configuración → Mesas).
          // QUI-1484: manda el servidor; los ajustes de este equipo pueden ser viejos.
          if (
            s.auto_fire_on_add ??
            this.settingsFacade.settings()?.restaurant?.tables_auto_fire_on_add === true
          ) {
            const newIds = (this.items() ?? [])
              .filter(
                (it) =>
                  !beforeIds.has(it.id) &&
                  ((this.isPrepared(it) && !this.isItemFired(it)) ||
                    this.paperPendingIds().has(it.id)),
              )
              .map((it) => it.id);
            const order = this.session()?.order;
            if (newIds.length > 0 && order) {
              this.isFiring.set(true);
              this.kitchenService
                .fireOrderItems(buildFireOrderItemsPayload(order.id, newIds, []))
                .pipe(takeUntilDestroyed(this.destroyRef))
                .subscribe({
                  next: (res) => {
                    this.isFiring.set(false);
                    announceFireResult(res, this.toastService, this.kitchenTicketPrint);
                    this.loadSession(this.session()?.id ?? order.id, { silent: true });
                  },
                  error: () => {
                    this.isFiring.set(false);
                    this.toastService.warning('Se agregaron los productos, pero no se pudieron enviar a cocina');
                  },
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
   * QUI-1458 — con «Entregas automáticas», lo que no se prepara queda entregado
   * al agregarlo: por unos segundos se puede deshacer. Apagada, el aviso de siempre.
   */
  private announceAdded(count: number, beforeIds: ReadonlySet<number>): void {
    const message = `${count} línea(s) agregada(s)`;
    const orderId = this.session()?.order_id;
    const lines = (this.items() ?? []).filter(
      (it) =>
        !beforeIds.has(it.id) && !it.cancelled_at && !this.isPrepared(it) && !this.isItemFired(it),
    );
    const added = lines.map((it) => it.id);
    if (
      this.settingsFacade.settings()?.restaurant?.auto_delivery !== true ||
      !orderId ||
      added.length === 0
    ) {
      this.toastService.success(message);
      return;
    }
    // Lo que va a producción no se entrega solo: no espera nada.
    this.autoDelivery.start(
      lines.filter((it) => it.fulfillment_destination !== 'production').map((it) => it.id),
    );
    offerUndoAdded(
      this.toastService,
      this.destroyRef,
      message,
      () => this.tablesService.undoAddedItems(orderId, added),
      () => {
        const id = this.session()?.id;
        if (id) this.loadSession(id, { silent: true });
      },
    );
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
  protected describeAddOrPayError(err: unknown, fallback: string): string {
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
    const blocked = this.chargeBlockedReason();
    if (blocked) {
      this.toastService.warning(blocked);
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
  protected loadFinancialSplit(orderId: number): void {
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

  protected executeFire(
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
        this.localChanges++;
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
  protected onKitchenMutationError(err: unknown): void {
    // QUI-1192: same message rules as the station attention (shared util).
    this.toastService.error(kitchenMutationErrorText(err));
  }

  /** Única puerta de las acciones de la cuenta, venga de donde venga el toque. */
  runAccountAction(id: TableAccountActionId): void {
    switch (id) {
      case 'pay':
        this.openPay();
        return;
      case 'register-payment':
        this.registerReports();
        return;
      case 'add-items':
        this.openAddItems();
        return;
      case 'fire':
        this.fireAllPending();
        return;
      case 'split':
        this.openSplit();
        return;
      case 'room-charge':
        if (
          this.canChargeToRoom() &&
          this.items().length > 0 &&
          !this.hasFinancialSplit() &&
          !this.chargeBlockedReason() &&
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
      case 'print':
        void this.printTicket();
        return;
      case 'view-order':
        this.viewOrder();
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

  /** QUI-1519 — registra lo avisado en la mesa; si la tienda no cobra ahí, desde la orden. */
  protected registerReports(): void {
    if (this.checkoutEnabled()) {
      this.openPay();
      return;
    }
    const orderId = this.session()?.order_id;
    if (orderId) void this.router.navigate(['/admin/orders', orderId], { queryParams: { pagar: 1 } });
  }

  /** Detalle de la orden, con regreso a la pantalla desde donde se abrió. */
  protected viewOrder(): void {
    const orderId = this.session()?.order_id;
    if (!orderId) return;
    void this.router.navigate(['/admin/orders', orderId], {
      queryParams: { return_to: this.router.url },
    });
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
    this.finishScreen();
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

  // ── QUI-1492 — tarjeta de fidelidad ────────────────────────────────────

  readonly loyaltyCustomer = computed<LoyaltySaleCustomer | null>(() => {
    const customer = this.customer();
    // «Consumidor final» es la ficha de todas las cuentas sin nombre: aquí es no tener cliente.
    return customer && !customer.is_final_consumer
      ? { id: customer.id, name: `${customer.first_name} ${customer.last_name ?? ''}`.trim() }
      : null;
  });

  readonly loyaltyLines = computed<LoyaltySaleLine[]>(() =>
    this.items()
      .filter((item) => !item.cancelled_at)
      .map((item) => ({
        product_id: item.product_id ?? undefined,
        variant_id: item.product_variant_id ?? undefined,
        quantity: Math.max(1, Math.round(Number(item.quantity) || 1)),
        total: Number(item.total_before_discount ?? item.final_total_price ?? item.total_price ?? 0) || 0,
      })),
  );

  readonly loyaltyDiscounts = computed(() => {
    const order = this.session()?.order;
    const gross = this.loyaltyLines().reduce((sum, line) => sum + line.total, 0);
    return Math.max(0, gross - (this.orderTotal() - (Number(order?.tip_amount ?? 0) || 0)));
  });

  /** Cambiar el código de la cuenta es editar la orden: lo permite el mismo permiso. */
  readonly canUseLoyaltyReward = computed(() =>
    this.authFacade.userPermissions().includes('store:orders:update'),
  );

  readonly showsLoyalty = computed(
    () => !this.isClosed() && !this.isAccountSettled() && !this.awaitsTransfer(),
  );

  readonly loyaltyBusy = signal(false);
  /** El premio elegido mientras su producto entra a la cuenta. */
  private readonly loyaltyWaiting = signal<WaitingTableReward | null>(null);
  /** El total todavía no descuenta el premio. Si falta elegir el producto, la cuenta se puede cobrar. */
  private readonly loyaltyPending = computed(
    () => this.loyaltyBusy() || (this.loyaltyWaiting() !== null && this.isAddingItems()),
  );
  readonly loyaltyNote = computed(() => {
    const waiting = this.loyaltyWaiting();
    return waiting && this.isWaitingHere(waiting) && !this.loyaltyPending()
      ? `Agrega «${waiting.name}» a la cuenta para aplicar el premio.`
      : '';
  });

  /** Deja el premio puesto antes de cobrar; si falta su producto, lo agrega. */
  onUseLoyaltyReward(reward: LoyaltyReward): void {
    const customer = this.loyaltyCustomer();
    const session_id = this.session()?.id;
    if (!customer || !session_id || this.loyaltyBusy() || this.hasFinancialSplit() || this.isAddingItems()) return;
    this.loyaltyBusy.set(true);
    this.loyaltyWaiting.set(null);
    this.loyalty
      .prepare(reward.id, customer.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (prepared) => {
          this.loyaltyBusy.set(false);
          this.putLoyaltyReward({
            ...prepared,
            session_id,
            customer_id: customer.id,
            name: reward.product_name ?? 'el producto',
          });
        },
        error: (error: unknown) => {
          this.loyaltyBusy.set(false);
          this.toastService.error(parseApiError(error).userMessage);
        },
      });
  }

  /** El premio vuelve a la tarjeta; el producto queda en la cuenta a su precio. */
  onRemoveLoyaltyReward(): void {
    this.setAccountCode(null, 'El premio volvió a la tarjeta del cliente.');
  }

  private putLoyaltyReward(reward: WaitingTableReward): void {
    if (!this.isWaitingHere(reward)) return;
    this.loyaltyWaiting.set(reward);
    if (reward.product_id == null || hasRewardProduct(this.loyaltyLines(), reward)) {
      this.applyWaitingReward();
      return;
    }
    // Si pide variante u opciones, el servidor lo dice y el premio espera a que lo agreguen a mano.
    this.onAddItems([
      { product_id: reward.product_id, product_variant_id: reward.variant_id ?? undefined, quantity: 1 },
    ]);
  }

  /** Pone el premio que esperaba, si su producto ya está en la cuenta. */
  private applyWaitingReward(): void {
    const reward = this.loyaltyWaiting();
    if (!reward) return;
    const here = this.isWaitingHere(reward);
    if (here && !hasRewardProduct(this.loyaltyLines(), reward)) return;
    this.loyaltyWaiting.set(null);
    if (here) this.setAccountCode(reward.coupon_code, 'Premio aplicado');
  }

  private isWaitingHere({ session_id, customer_id }: WaitingTableReward): boolean {
    return this.session()?.id === session_id && this.loyaltyCustomer()?.id === customer_id;
  }

  /** Lo que la cuenta cobrada dejó en la tarjeta. La caja lo dice en su confirmación. */
  private announceLoyalty(session: TableSession): void {
    const customer = session.order?.customer;
    const customer_id = customer && !customer.is_final_consumer ? customer.id : null;
    if (!this.loyalty.open() || !customer_id || !(session.paid_at || session.closed_at)) return;
    this.loyalty.forget(customer_id);
    // Sin `takeUntilDestroyed`: al cobrar se vuelve al plano y el aviso llega después. Termina solo.
    this.loyalty
      .saleResult(session.order_id)
      .pipe(filter((sale) => sale.status === 'done'))
      .subscribe((sale) => {
        const text = saleSummary(sale, (value) => this.currencyFormat.format(value));
        if (text) this.toastService.info(text);
      });
  }

  private setAccountCode(code: string | null, done: string): void {
    const session = this.session();
    if (!session || this.loyaltyBusy()) return;
    this.loyaltyBusy.set(true);
    this.storeOrdersService
      .applyOrderCoupon(session.order_id, code)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.loyaltyBusy.set(false);
          this.toastService.success(done);
          this.loadSession(session.id, { silent: true });
        },
        error: (error: unknown) => {
          this.loyaltyBusy.set(false);
          this.toastService.error(this.describeAddOrPayError(error, 'No se pudo cambiar el premio de la cuenta'));
          // El producto pudo entrar y el total no bajar: se relee para no mostrar algo viejo.
          this.loadSession(session.id, { silent: true });
        },
      });
  }

  onLoyaltyCustomerPicked(customerId: number): void {
    const current = this.loyaltyCustomer();
    if (current?.id === customerId) {
      this.toastService.info(`Tarjeta de ${current.name} lista en esta cuenta.`);
      return;
    }
    this.onAssignCustomer(customerId);
  }

  onAssignCustomer(customerId: number | null): void {
    const id = this.session()?.id;
    if (!id) return;
    const previous = this.customer()?.id;
    this.isAssigningCustomer.set(true);
    this.tablesService
      .assignCustomer(id, customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.isAssigningCustomer.set(false);
          this.isAssignCustomerOpen.set(false);
          if (previous && previous !== customerId) this.loyalty.forget(previous);
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          this.toastService.success(
            customerId == null
              ? 'Cliente removido de la cuenta'
              : 'Cliente asignado a la cuenta',
          );
          if (s.loyalty_reward_released) {
            this.toastService.info('El premio volvió a la tarjeta del cliente anterior.');
          }
        },
        error: (err: unknown) => {
          this.isAssigningCustomer.set(false);
          this.toastService.error(
            typeof err === 'string' ? err : 'Error al asignar el cliente',
          );
        },
      });
  }

  openPay(): void {
    const blocked = this.chargeBlockedReason();
    if (blocked) {
      this.toastService.warning(blocked);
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
    if (!sessionId || this.isClosed() || this.isPaying()) return;
    const blocked = this.chargeBlockedReason();
    if (blocked) {
      this.isPayOpen.set(false);
      this.toastService.warning(blocked);
      return;
    }
    this.isPaying.set(true);
    const orderId = this.session()?.order_id;
    const since = Date.now();
    // Sin `takeUntilDestroyed`: salir de la pantalla no corta el cobro ni su
    // ticket, solo lo que tocaría la pantalla.
    let destroyed = false;
    const unregister = this.destroyRef.onDestroy(() => (destroyed = true));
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
        // Se perdió la respuesta: la mesa puede quedar pagada y no se cobra otra vez.
      }, () => void this.saleTicket.afterCharge(orderId, { uncertain: true, since }))
      .subscribe({
        next: (result) => {
          void this.saleTicket.afterCharge(orderId);
          if (orderId && result?.order?.awaiting_transfer) this.saleTicket.trackTransfer(orderId, result);
          if (destroyed) return;
          unregister();
          this.isPaying.set(false);
          this.isPayOpen.set(false);
          // QUI-1488: la plata aún no llega. No se ofrece cerrar ni cobrar otra vez.
          if (result?.order?.awaiting_transfer) {
            this.toastService.info(
              'Transferencia por verificar en Pagos. La cuenta sigue pendiente y la mesa queda abierta.',
            );
            this.leaveToFloor();
            return;
          }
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
          if (destroyed) return;
          unregister();
          // Otro equipo pudo cobrar primero: se trae el saldo real.
          this.loadSession(sessionId, { silent: true });
        },
      });
  }

  protected readonly lodgingReservations = inject(LodgingReservationsService);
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
          this.finishScreen();
          this.leaveToFloor();
        },
        error: (err: unknown) => {
          this.isChargingRoom.set(false);
          this.toastService.error(typeof err === 'string' ? err : 'No se pudo cargar a la habitación');
        },
      });
  }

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
          error: (err: unknown) => this.onCloseFailed(err),
        });
      });
  }

  /**
   * «Cerrar mesa» (`POST table-sessions/:id/close`): el único cierre de la
   * pantalla, lo usan el botón y el cobro (QUI-1303). Aplica la sesión
   * devuelta; los mensajes los decide quien llama.
   */
  protected closeSession$(id: number): Observable<TableSession> {
    this.isClosing.set(true);
    return this.tablesService.closeSession(id).pipe(
      tap((s) => {
        // Cerrada, «Atrás» ya no la reabre (QUI-1374).
        this.finishScreen();
        this.applyServerSession(s);
        this.seedKitchenStateFromOrder(s);
        this.loadReassignmentEvidence(s.order_id);
      }),
      finalize(() => this.isClosing.set(false)),
      takeUntilDestroyed(this.destroyRef),
    );
  }

  /** La mesa sigue abierta: se dice por qué. */
  protected onCloseFailed(err: unknown): void {
    this.toastService.error(typeof err === 'string' ? err : 'Error al cerrar la mesa');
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
  protected afterTablePayment(sessionId: number): void {
    this.tablesService
      .getSession(sessionId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.applyServerSession(s);
          this.seedKitchenStateFromOrder(s);
          this.announceLoyalty(s);
          if (s.closed_at) {
            this.finishScreen();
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
  protected hasPendingDelivery(s: TableSession): boolean {
    return (s.order?.order_items ?? []).some(
      (it) =>
        it.cancelled_at == null &&
        it.delivered_at == null &&
        latestKitchenStatus(it) !== 'delivered',
    );
  }

  protected offerCloseAfterPayment(sessionId: number): void {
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
          error: (err: unknown) => this.onCloseFailed(err),
        });
      });
  }

  /**
   * Cuenta saldada y todo entregado: «Cerrar mesa» y luego «Finalizar orden»
   * (el mismo `flow/confirm-delivery` del detalle de la orden, que vuelve a
   * exigir saldo cero y cocina entregada). Una orden que el cobro ya dejó
   * finalizada no se toca.
   */
  protected autoCloseSettledTable(sessionId: number): void {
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
      error: (err: unknown) => this.onCloseFailed(err),
    });
  }
}

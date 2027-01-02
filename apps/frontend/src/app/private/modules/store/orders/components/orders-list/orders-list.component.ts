import { printFailureMessage } from '../../../../../../shared/services/vendix-print/direct-print.service';
import {Component,
  DestroyRef,
  ElementRef,
  InjectionToken,
  inject,
  input,
  output,
  signal,
  computed, effect, inputBinding, outputBinding, untracked, viewChild,
  TemplateRef,
  ViewContainerRef } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { ActivatedRoute, ParamMap, Router } from '@angular/router';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { auditTime, skip, switchMap } from 'rxjs';

import {
  TableColumn,
  TableAction,
  DialogService,
  ToastService,
  ResponsiveDataViewComponent,
  ItemListCardConfig,
  ListSearchBarComponent,
  InputsearchComponent,
  OptionsDropdownComponent,
  FilterConfig,
  FilterValues,
  DropdownAction,
  HeaderPinConfig,
  ButtonComponent,
  IconComponent,
  PaginationComponent,
  EmptyStateComponent,
  CardComponent,
  TableComponent,
} from '../../../../../../shared/components/index';
import { StoreOrdersService } from '../../services/store-orders.service';
// Carril B - B2: el dropdown del filtro por mesa se llena con
// GET /store/tables via TablesService. Si la tienda no tiene mesas,
// el filtro no se pinta (mayoria de tiendas de Vendix no son restaurante).
import { TablesService } from '../../../restaurant-ops/tables/services/tables.service';
import { ServiceStationsService } from '../../../reservations/components/service-stations/service-stations.service';
import { Table } from '../../../restaurant-ops/tables/interfaces/table.interface';
import {
  OrderPaymentSealComponent,
  OrderPaymentSealsReader,
} from '../../../payment-center/components/order-payment-seal/order-payment-seal.component';
import type { OrderPaymentSeal } from '../../../payment-center/interfaces/payment-center.interface';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  Order,
  OrderQuery,
  OrderState,
  OrderChannel,
  PaymentStatus,
} from '../../interfaces/order.interface';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { orderStateColor } from '../../../../../../shared/utils/status-tone.util';
import { currentStoreDay, formatStoreDateTime } from '../../../../../../shared/utils/date.util';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { OrderPrintService } from '../../services/order-print.service';
import { OrdersListSseService } from '../../services/orders-list-sse.service';
import { KitchenTicketsService } from '../../../restaurant-ops/kds/services/kitchen-tickets.service';
import {
  KitchenTicketPrintService,
  kitchenPrintFailureText,
} from '../../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import {
  summarizeOrderKitchen,
  kitchenProgressLabel,
  kitchenStatusLabel,
} from './order-kitchen-summary.util';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ERROR_MESSAGES } from '../../../../../../core/utils/error-messages';
import {
  cancelCreditNoteConfirm,
  readCancelCreditNoteRequired,
} from '../../utils/cancel-credit-note.util';
import { isEmptiedOrder } from '../../utils/emptied-order.util';
import { shortOrderNumber } from '../../utils/short-order-number.util';
import { canSendOrder } from '../../utils/order-dispatch.util';
import type { DispatchMethod } from '../dispatch-method-selector-modal/dispatch-method-selector-modal.component';
import {
  LAST_24H_RANGE,
  formatOrderDateRange,
  parseOrderDateRange,
} from '../../utils/order-date-range.util';
import { ReportDownloadService } from '../../../../../../shared/services/report-download.service';
import { STORE_TIMEZONE } from '../../../../../../shared/services/store-timezone.token';
import { environment } from '../../../../../../../environments/environment';
import { CANCEL_REASON_PRESETS } from '../../../../../../shared/constants/cancel-reasons.constant';
import { PRINT_FORMATS_MENU_PATH } from '../../../../../../shared/constants/templates-module.constant';
import { rememberInHomePanel } from '../../../dashboard/home-panels/home-panel-memory.service';
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';

/**
 * QUI-1328 — listado incrustado en otra vista («Mi restaurante»): barra
 * compacta, SIEMPRE tabla, filtros locales (ni la URL ni los filtros fijados de
 * Órdenes se tocan) y recarga en vivo de la página visible. Es un token y no un
 * input porque la primera carga ocurre en el constructor, antes de los inputs.
 */
export const ORDERS_LIST_EMBEDDED = new InjectionToken<boolean>(
  'ORDERS_LIST_EMBEDDED',
);

/** Ventana que junta una ráfaga de eventos en una sola relectura. */
export const ORDERS_LIVE_WINDOW_MS = 1_000;

/** Filas por página del listado incrustado. */
const EMBEDDED_PAGE_SIZE = 20;

/** Filtros de un toque del listado incrustado. */
export type OrdersQuickFilter = 'all' | 'unpaid' | 'to_ship';

interface OrderPaymentMethodOption {
  id: number;
  display_name: string | null;
  system_payment_method: { display_name: string };
}

/**
 * Paso 4 del plan dashboard-sales-filters-pin-multiselect-sse: pin "Fijar" en
 * el header del dropdown de filtros. Misma semántica que `fix_period` del
 * dashboard (QUI-847): escribe su key en `FilterValues` (`'true'` | `null`),
 * NO cuenta como filtro activo, y persiste el set completo de filtros por
 * tienda en localStorage. Debe coincidir con el `key` del `[headerPin]` del
 * template.
 */
const SALES_FILTERS_PIN_KEY = 'pin_filters';

/** Prefijo de la key de localStorage donde se recuerda el set fijado. */
const SALES_FILTERS_STORAGE_PREFIX = 'vendix_sales_filters_';

/**
 * Forma serializada en localStorage del set de filtros fijado. Solo filtros
 * (sin page/limit/sort): al restaurar se arranca en página 1.
 */
interface PinnedSalesFilters {
  search?: string;
  status?: string[];
  channel?: string[];
  payment_status?: string[];
  payment_method_id?: number;
  date_range?: string;
  table_id?: number;
  dispatchable?: boolean;
  pending_balance?: boolean;
}

/**
 * QUI-1151 — notices the backend attaches to a cancellation from the list
 * (`PATCH /store/orders/:id` → `data.warnings`), e.g. a booking kept by its
 * deposit that has to be cancelled from Reservas.
 */
function cancellationWarnings(res: unknown): string[] {
  const data = (res as { data?: { warnings?: unknown } } | null | undefined)?.data;
  const warnings = data?.warnings;
  return Array.isArray(warnings)
    ? warnings.filter((w): w is string => typeof w === 'string' && w.length > 0)
    : [];
}

@Component({
  selector: 'app-orders-list',
  standalone: true,
  imports: [
    FormsModule,
    ResponsiveDataViewComponent,
    ListSearchBarComponent,
    InputsearchComponent,
    OptionsDropdownComponent,
    EmptyStateComponent,
    IconComponent,
    ButtonComponent,
    PaginationComponent,
    CardComponent,
    TableComponent,
    OrderPaymentSealComponent,
  ],
  templateUrl: './orders-list.component.html',
  styleUrls: ['./orders-list.component.css'],
})
export class OrdersListComponent {
  private currencyService = inject(CurrencyFormatService);
  private printService = inject(OrderPrintService);
  private ordersService = inject(StoreOrdersService);
  private http = inject(HttpClient);
  private tablesService = inject(TablesService);
  private stationsService = inject(ServiceStationsService);
  private dialogService = inject(DialogService);
  private toastService = inject(ToastService);
  private readonly downloads = inject(ReportDownloadService);
  /** Descarga en curso: un segundo toque en «Exportar» no la repite. */
  private readonly exporting = signal(false);
  private destroyRef = inject(DestroyRef);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  // QUI-777: SSE push para refrescar `state` en la lista sin F5 cuando el
  // KDS marca todos los tickets de una orden como delivered (o revierte).
  // El servicio es root-provided; lo abrimos en el constructor y lo
  // cerramos en `destroyRef.onDestroy` para que el ciclo de vida siga al
  // del componente (no del injector root).
  private ordersListSse = inject(OrdersListSseService);
  private readonly recoveryBaseline = this.ordersListSse.recoveredConnection();
  private kitchenTicketsService = inject(KitchenTicketsService);
  private kitchenTicketPrint = inject(KitchenTicketPrintService);
  // T10 B3 — predicado único de industria (canónica: AuthFacade.isRestaurant).
  // Antes este componente era "presentacional: no consulta AuthFacade"; ese
  // límite se rompe porque la columna Mesa debe responder a la industria del
  // tenant, no solo a si hay datos. Si en el futuro hay que re-evaluar si
  // este componente debe seguir siendo presentacional, la respuesta sigue
  // siendo la misma: consultar la canónica, no escribir un duplic.
  private authFacade = inject(AuthFacade);
  /** QUI-1328 — ver `ORDERS_LIST_EMBEDDED`. */
  readonly embedded = inject(ORDERS_LIST_EMBEDDED, { optional: true }) === true;
  /** Solo la tabla incrustada muestra la hora, siempre en la zona de la tienda. */
  private readonly storeSettings = this.embedded ? inject(StoreSettingsFacade) : null;
  /** T10 B3 — gate de industria reusado por `columns` y `cardConfig`. */
  readonly isRestaurant = computed<boolean>(() => this.authFacade.isRestaurant());
  /** Gate de industria para la columna Estación (espejo de Mesa). */
  readonly isServiceIndustry = computed<boolean>(() => this.authFacade.isServiceIndustry());

  /** Timestamp (epoch ms) del momento en que se cargó la lista actual. */
  private loadedAt = 0;
  /** IDs de órdenes ya abiertas por el usuario (no deben volver a parpadear). */
  private seenOrderIds: Set<string> = new Set();
  private readonly SEEN_KEY = 'vendix-orders-flash-seen';
  private readonly NEW_WINDOW_MS = 5 * 60 * 1000; // 5 minutos
  /** Signal puente para forzar reevaluación de rowClassFn cuando se marca una orden como vista. */
  private readonly seenVersion = signal(0);

  // State
  readonly orders = signal<Order[]>([]);
  /** QUI-1520 — sello de Vendix por orden; vacío = el listado se ve como siempre. */
  private readonly sealsReader = inject(OrderPaymentSealsReader);
  readonly seals = signal<ReadonlyMap<number, OrderPaymentSeal>>(new Map());
  private readonly sealCell = viewChild<TemplateRef<unknown>>('sealCell');
  private readonly sealCard = viewChild<TemplateRef<unknown>>('sealCard');
  readonly loading = signal(false);
  readonly totalItems = signal(0);
  readonly searchTerm = signal('');
  // Paso 4: multi-select — `[]` = sin filtro (nunca se guarda `[]` en
  // `_filters`; vacío viaja como `undefined` al backend y a la URL).
  readonly selectedStatus = signal<string[]>([]);
  readonly selectedChannel = signal<string[]>([]);
  readonly selectedPaymentStatus = signal<string[]>([]);
  readonly selectedPaymentMethod = signal('');
  readonly paymentMethods = signal<OrderPaymentMethodOption[]>([]);
  readonly selectedDateRange = signal('');
  private readonly storeTimezone = inject(STORE_TIMEZONE);
  readonly dispatchableFilter = signal(false);
  /** QUI-1314 — botón «Sin pagar»: solo órdenes con saldo por cobrar. */
  readonly pendingBalanceFilter = signal(false);
  // Carril B - B2: mesa seleccionada (string para empatar con FilterValues;
  // '' = sin filtro, sino el id de la mesa). El numero viaja al backend
  // como table_id en _filters; '' NO viaja porque OrderQueryDto.table_id
  // valida con @IsInt() @Min(1) y un vacio da 400.
  readonly selectedTable = signal('');
  /** Mesas de la tienda; se cargan al init y solo si hay >=1 pintamos el filtro. */
  readonly tables = signal<Table[]>([]);
  /** La tienda tiene ≥1 estación (gate de datos de la columna Estación). */
  readonly hasStations = signal(false);
  private stationsGateLoaded = false;

  // Outputs
  readonly create = output<void>();
  readonly viewOrder = output<string>();
  readonly refresh = output<void>();
  /**
   * CP-orders-sales-sse-realtime: se emite tras insertar una orden creada en
   * vivo para que el padre refresque SOLO los stats (`loadOrderStats`),
   * sin recargar la lista. No se reutiliza `refresh` porque ese tickea
   * `reloadTrigger` y recargaria toda la tabla (flicker + GET redundante).
   */
  readonly statsChanged = output<void>();

  /**
   * QUI-599: afordancia del item "Operaciones masivas". El permiso lo lee el
   * componente de página (`orders.component.ts:canBulkOrderOperations`) y baja
   * como input, igual que `canBulkEdit` en `product-list.component.ts:80`.
   *
   * AuthFacade: este componente consume la canónica SOLO para el gate de
   * industria (`isRestaurant` reusado por `columns` y `cardConfig`, T10 B3);
   * no la consulta para permisos, roles ni scopes — esos siguen llegando
   * por inputs desde el componente de página. La excepción al límite
   * "presentacional" anterior está documentada en el comentario de la
   * inyección (:77-82).
   */
  readonly canBulkOperations = input(false);

  /** Permission is resolved by the orders host; visibility stays local to this store. */
  readonly canCreateKitchenFire = input(false);
  /**
   * QUI-1460 — formas de despacho que ofrece la tienda y puede usar esta
   * persona. Vacío (sin permiso o sin ninguna activa) = no hay «Enviar».
   */
  readonly dispatchMethods = input<DispatchMethod[]>([]);
  /** Orden que se está enviando: uno a la vez, y sin doble toque. */
  readonly sendingOrderId = signal<number | null>(null);
  private readonly viewContainer = inject(ViewContainerRef);
  readonly firingOrderIds = signal<ReadonlySet<number>>(new Set());
  readonly firedKitchenOrderIds = signal<ReadonlySet<number>>(new Set());
  readonly staleKitchenOrderIds = signal<ReadonlySet<number>>(new Set());
  private readonly hydrationVersions = new Map<number, number>();
  private readonly hydrationQueue: number[] = [];
  private readonly hydrationInFlight = new Set<number>();
  private readonly hydrationRetries = new Map<number, number>();
  private readonly hydrationRetryTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private listLoadGeneration = 0;
  /** QUI-1328 — llegó un evento durante otra carga: se relee al terminar. */
  private liveReloadPending = false;
  /** QUI-1328 — hay una relectura en vivo en curso; nunca dos a la vez. */
  private liveReloadInFlight = false;
  readonly canShowKitchenFire = computed(
    () =>
      this.isRestaurant() &&
      this.authFacade.isModuleVisible('restaurant_ops') &&
      this.canCreateKitchenFire(),
  );

  readonly kitchenAction: TableAction = {
    label: (order: Order) => this.kitchenActionLabel(order),
    tooltip: (order: Order) => this.kitchenActionTooltip(order),
    tooltipComponent: true,
    tooltipColor: (order: Order) => this.kitchenTooltipColor(order),
    icon: 'flame',
    variant: (order: Order) => this.kitchenStatusColor(order),
    show: (order: Order) =>
      this.canShowKitchenFire() && this.kitchenSummary(order).eligibleItems.length > 0,
    action: (order: Order) => this.firePendingKitchenItems(order),
  };

  private firePendingKitchenItems(order: Order): void {
    if (this.staleKitchenOrderIds().has(order.id)) {
      this.hydrationRetries.set(order.id, 0);
      this.queueKitchenHydration(order.id);
      this.toastService.info('Actualizando el estado de cocina…');
      return;
    }
    const summary = this.kitchenSummary(order);
    if (this.firingOrderIds().has(order.id)) return;
    if (this.hasKitchenFireStarted(order) || summary.pendingItemIds.length === 0) {
      return;
    }

    this.firingOrderIds.update((current) => new Set(current).add(order.id));
    this.kitchenTicketsService
      .fireOrderItems({ order_id: order.id, order_item_ids: summary.pendingItemIds })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.firedKitchenOrderIds.update((current) => new Set(current).add(order.id));
          this.firingOrderIds.update((current) => {
            const next = new Set(current);
            next.delete(order.id);
            return next;
          });
          this.toastService.success(`Platos de ${order.order_number} enviados a cocina`);
          let printFailureReported = false;
          this.kitchenTicketPrint.printAfterFire(
            result.kitchen_ticket_ids ?? [result.kitchen_ticket_id],
            (_ticketId, error) => {
              if (printFailureReported) return;
              printFailureReported = true;
              this.toastService.warning(
                kitchenPrintFailureText(
                  error,
                  `${order.order_number} ya fue enviada a cocina. Abre el detalle de la orden e imprime la comanda; no vuelvas a enviarla.`,
                ),
              );
            },
            order.id,
          );
          if (result.stock_warnings?.length) {
            this.toastService.warning('La cocina recibió la orden, pero hay advertencias de inventario.');
          }
          this.queueKitchenHydration(order.id);
        },
        error: (error: unknown) => {
          this.firingOrderIds.update((current) => {
            const next = new Set(current);
            next.delete(order.id);
            return next;
          });
          this.toastService.error(
            extractApiErrorMessage(error) || 'No se pudo enviar a cocina',
          );
          // Reconcile potentially stale row state after conflicts or validation errors.
          this.queueKitchenHydration(order.id);
        },
      });
  }

  private kitchenSummary(order: Order) {
    return summarizeOrderKitchen(order.order_items ?? []);
  }

  private kitchenStatusColor(order: Order): 'warning' | 'muted' | 'order-pending' | 'order-processing' | 'order-ready' | 'order-delivered' | 'order-cancelled' | 'primary' {
    if (this.staleKitchenOrderIds().has(order.id)) return 'warning';
    if (this.firingOrderIds().has(order.id)) return 'muted';
    switch (this.kitchenSummary(order).status) {
      case 'pending': return 'order-pending';
      case 'in_preparation': return 'order-processing';
      case 'ready': return 'order-ready';
      case 'delivered': return 'order-delivered';
      case 'cancelled': return 'order-cancelled';
      case 'expired': return 'muted';
      default: return 'primary';
    }
  }

  private kitchenTooltipColor(order: Order): 'warning' | 'default' | 'order-pending' | 'order-processing' | 'order-ready' | 'order-delivered' | 'order-cancelled' {
    if (this.staleKitchenOrderIds().has(order.id)) return 'warning';
    switch (this.kitchenSummary(order).status) {
      case 'pending': return 'order-pending';
      case 'in_preparation': return 'order-processing';
      case 'ready': return 'order-ready';
      case 'delivered': return 'order-delivered';
      // QUI-761 — expired is neutral (tooltip's muted tone), like kitchenStatusColor.
      case 'expired': return 'default';
      default: return 'order-cancelled';
    }
  }

  private kitchenActionLabel(order: Order): string {
    const summary = this.kitchenSummary(order);
    const progress = `${kitchenStatusLabel(summary.status)} · ${kitchenProgressLabel(summary)}`;
    if (this.staleKitchenOrderIds().has(order.id)) return `Estado desactualizado · Actualizar · ${order.order_number}`;
    if (this.firingOrderIds().has(order.id)) return `Enviando · ${progress} · ${order.order_number}`;
    if (this.hasKitchenFireStarted(order) || summary.pendingItemIds.length === 0) return `Cocina · ${progress} · ${order.order_number}`;
    if (summary.pendingItemIds.length) return `Enviar a cocina · ${progress} · ${order.order_number}`;
    return `Cocina · ${progress} · ${order.order_number}`;
  }

  private kitchenActionTooltip(order: Order): string {
    const summary = this.kitchenSummary(order);
    if (this.staleKitchenOrderIds().has(order.id)) return 'No se pudo confirmar el estado de cocina. Activa para reintentar la actualización.';
    if (this.firingOrderIds().has(order.id)) return 'Envío a cocina en curso';
    if (!this.hasKitchenFireStarted(order) && summary.pendingItemIds.length) {
      return `Enviar ${summary.pendingQuantity} unidad(es) pendiente(s) de ${order.order_number}. Estado: ${kitchenStatusLabel(summary.status)}; ${kitchenProgressLabel(summary)}.`;
    }
    return `${order.order_number}: ${kitchenStatusLabel(summary.status)}; ${kitchenProgressLabel(summary)}. Solo informativo; no volverá a enviar platos.`;
  }

  private hasKitchenFireStarted(order: Order): boolean {
    return this.firedKitchenOrderIds().has(order.id) ||
      this.kitchenSummary(order).eligibleItems.some((item) => item.inventory_consumed_at_fire === true);
  }

  /** QUI-599: único punto de entrada a la vista de operaciones masivas. */
  navigateToBulkPage(): void {
    this.router.navigate(['/admin/orders/bulk']);
  }

  /**
   * Bug 2 (Fase K): when the parent increments this input, the list
   * re-fetches. The orders page binds it to a counter that ticks on
   * route re-entry so the POS-created order shows up without an F5.
   */
  readonly reloadTrigger = input<number>(0);

  readonly filters = input<OrderQuery>({
    search: '',
    status: undefined,
    channel: undefined,
    payment_status: undefined,
    payment_method_id: undefined,
    date_range: undefined,
    page: 1,
    limit: initialPageSize(10),
    sort_by: 'created_at',
    sort_order: 'desc',
  });

  // Internal mutable filters (for pagination/sorting driven from inside the component)
  protected _filters: OrderQuery = {
    search: '',
    status: undefined,
    channel: undefined,
    payment_status: undefined,
    payment_method_id: undefined,
    date_range: undefined,
    dispatchable: undefined,
    pending_balance: undefined,
    page: 1,
    limit: initialPageSize(10),
    sort_by: 'created_at',
    sort_order: 'desc',
  };

  // Pin de header del dropdown de filtros. Referencia ESTABLE (no un literal
  // en el template): un objeto fresco por ciclo ensucia el input signal en
  // cada pasada y encadena ticks infinitos en Zoneless.
  readonly salesHeaderPin: HeaderPinConfig = { key: SALES_FILTERS_PIN_KEY, label: 'Fijar' };

  // Filter configuration for the options dropdown
  // Carril B - B2: filterConfigs es computed (no campo plano) porque la
  // entrada "table_id" solo aparece si la tienda tiene mesas. Si la lista
  // de mesas carga vacia (mayoria de tiendas de Vendix no son restaurantes)
  // el filtro no se pinta — mismo criterio que la columna Mesa, que deja
  // la celda vacia en vez de guion/N/A.
  readonly filterConfigs = computed<FilterConfig[]>(() => {
    const configs: FilterConfig[] = [
    {
      key: 'status',
      label: 'Estado',
      type: 'multi-select',
      options: [
        { value: 'draft', label: 'Borrador' },
        { value: 'created', label: 'Creada' },
        { value: 'pending_payment', label: 'Pago Pendiente' },
        { value: 'processing', label: 'Procesando' },
        { value: 'shipped', label: 'Enviada' },
        { value: 'delivered', label: 'Entregada' },
        { value: 'cancelled', label: 'Cancelada' },
        { value: 'refunded', label: 'Reembolsada' },
        { value: 'finished', label: 'Finalizada' },
      ],
    },
    {
      key: 'channel',
      label: 'Canal',
      type: 'multi-select',
      // El backend acepta más canales (whatsapp, agent, marketplace — ver
      // channelMap en formatChannel / colorMap en columns), pero el filtro
      // solo exponía pos + ecommerce. Tienda con ventas por WhatsApp
      // (ej. TCM01-260728-0001) no podía filtrar por ese canal. Se agrega
      // whatsapp que es el único que el usuario quiere exponer; agent y
      // marketplace siguen llegando en la lista pero no se pueden filtrar.
      options: [
        { value: 'pos', label: 'Punto de Venta' },
        { value: 'ecommerce', label: 'Tienda Online' },
        { value: 'whatsapp', label: 'WhatsApp' },
      ],
    },
    {
      key: 'payment_status',
      label: 'Estado de Pago',
      type: 'multi-select',
      options: [
        { value: 'pending', label: 'Pendiente' },
        { value: 'authorized', label: 'Autorizado' },
        { value: 'captured', label: 'Capturado' },
        { value: 'succeeded', label: 'Completado' },
        { value: 'failed', label: 'Fallido' },
        { value: 'partially_refunded', label: 'Reembolso parcial' },
        { value: 'refunded', label: 'Reembolsado' },
        { value: 'cancelled', label: 'Cancelado' },
      ],
    },
    {
      key: 'payment_method_id',
      label: 'Forma de pago',
      type: 'select',
      options: [
        { value: '', label: 'Todas las formas de pago' },
        ...this.paymentMethods().map((method) => ({
          value: String(method.id),
          label: method.display_name || method.system_payment_method.display_name,
        })),
      ],
    },
    {
      key: 'date_range',
      label: 'Período',
      type: 'date-range',
      calendar: true,
      withTime: true,
      last24h: true,
      emptyWhenUnset: true,
    },
    ];
    const ts = this.tables();
    if (ts.length > 0) {
      configs.push({
        key: 'table_id',
        label: 'Mesa',
        type: 'select',
        options: [
          { value: '', label: 'Todas las Mesas' },
          // QUI-1386: ya vienen en el orden del servidor; no se reordenan aquí.
          ...ts.map((t) => ({
            value: String(t.id),
            label: t.zone ? `${t.name} (${t.zone})` : t.name,
          })),
        ],
      });
    }
    return configs;
  });

  // Current filter values
  readonly filterValues = signal<FilterValues>({});

  // Dropdown actions
  //
  // QUI-599: 'bulk-operations' es la ÚNICA puerta de entrada a la vista
  // dedicada /admin/orders/bulk (no hay entrada en el sidebar). Se inserta
  // aquí dentro del dropdown de opciones, igual que 'Edición masiva' en
  // products (`product-list.component.ts:174`).
  //
  // Es un `computed` (no un campo plano) precisamente para que el filtro por
  // permiso sea reactivo: `canBulkOperations` es un signal input y un array
  // literal no se volvería a evaluar cuando el snapshot de permisos llegue.
  // Se filtra POR ACCIÓN, nunca escondiendo el dropdown completo — mismo
  // criterio que `product-list.component.ts:181-185`. El backend
  // `PermissionsGuard` sigue siendo el límite real de autorización.
  readonly dropdownActions = computed<DropdownAction[]>(() => {
    const canBulk = this.canBulkOperations();
    const all: DropdownAction[] = [
      {
        label: 'Nueva Orden',
        icon: 'plus',
        action: 'create',
        variant: 'primary',
      },
      { label: 'Exportar', icon: 'download', action: 'export' },
      {
        label: 'Operaciones masivas',
        icon: 'list-checks',
        action: 'bulk-operations',
      },
    ];
    return all.filter((a) =>
      a.action === 'bulk-operations' ? canBulk : true,
    );
  });

  // Table configuration
  // T10 B3 — columns ahora es computed. La entrada Mesa solo aparece cuando:
  //   - la tienda es restaurante (gate de industria: AuthFacade.isRestaurant,
  //     arranca en false durante la carga de settings — aceptamos el parpadeo
  //     porque es una superficie informativa, no operativa), Y
  //   - la tienda tiene mesas cargadas (gate de datos: tables().length > 0).
  // Tienda no-restaurante con mesas creadas por error o importación: NO
  // muestra la columna. Restaurante sin mesas configuradas: NO muestra
  // la columna (caso real que no queremos romper). ZONELESS: el template
  // debe invocar columns() — la columna se re-evalúa cuando isRestaurant()
  // o tables() cambia.
  readonly columns = computed<TableColumn[]>(() => {
    const hasTables = this.isRestaurant() && this.tables().length > 0;
    const hasStations = this.isServiceIndustry() && this.hasStations();
    const base: TableColumn[] = [
      { key: 'order_number', label: 'Orden', sortable: true, priority: 1 },
      {
        // Dato calculado, no columna de `orders`: el backend no puede ordenarlo.
        key: 'customer_name',
        label: 'Cliente',
        sortable: false,
        priority: 2,
      },
      {
        key: 'channel',
        label: 'Canal',
        sortable: true,
        badge: true,
        priority: 2,
        badgeConfig: {
          type: 'custom',
          size: 'sm',
          colorMap: {
            pos: '#6366f1',
            ecommerce: '#10b981',
            agent: '#8b5cf6',
            whatsapp: '#22c55e',
            marketplace: '#f59e0b',
          },
        },
        transform: (value: any) => this.formatChannel(value),
      },
      {
        key: 'list_state',
        label: 'Estado',
        sortable: true,
        badge: true,
        priority: 1,
        badgeConfig: {
          type: 'custom',
          size: 'sm',
          // QUI-1014: same color per state as the order detail.
          colorFn: (value: string) => orderStateColor(value),
        },
        transform: (value: any) => this.formatStatus(value),
      },
      // QUI-1520 — solo existe si alguna orden de la página trae sello.
      ...(this.seals().size > 0
        ? [{ key: 'payment_seal', label: 'Pago', sortable: false, priority: 1, template: this.sealCell() }]
        : []),
      {
        key: 'net_total',
        label: 'Neto actual',
        sortable: false,
        priority: 1,
        transform: (value: any) => this.currencyService.format(value || 0),
      },
      {
        // QUI-1314 — lo que falta por cobrar; '—' si no debe nada.
        key: 'pending_balance',
        label: 'Saldo',
        sortable: false,
        priority: 2,
        transform: (value: unknown) => this.formatPendingBalance(value),
        cellClass: (value: unknown) =>
          Number(value) > 0 ? 'font-semibold text-warning' : 'text-text-secondary',
      },
      {
        key: 'created_at',
        label: 'Fecha',
        sortable: true,
        priority: 3,
        transform: (value: any) => {
          if (!value) return 'N/A';
          const date = new Date(value);
          return isNaN(date.getTime())
            ? 'Fecha inválida'
            : date.toLocaleDateString();
        },
      },
    ];
    if (hasTables) {
      // Mesa: lee el campo plano precomputado en loadOrders() (mesa string
      // o null). defaultValue cubre la celda vacía → '—' en lugar de
      // confundir null/'' con dato.
      base.push({
        key: 'mesa',
        label: 'Mesa',
        sortable: false,
        priority: 2,
        defaultValue: '—',
      });
    }
    if (hasStations) {
      // Estación: espejo de Mesa. Solo en tiendas service con estaciones;
      // lee el campo plano `estacion` (nombre o null → '—').
      base.push({
        key: 'estacion',
        label: 'Estación',
        sortable: false,
        priority: 2,
        defaultValue: '—',
      });
    }
    return base;
  });

  /**
   * QUI-1328 — columnas de la tabla incrustada: las que sirven para atender el
   * servicio. Todas con prioridad 1 para que `app-table` no oculte ninguna en
   * pantallas angostas (ahí se desplaza la tabla por dentro). Orden, fecha y
   * total nunca se parten; el ancho que falta lo cede Cliente, que se corta con
   * puntos suspensivos (y nunca pasa de 10rem). Mesa tiene un tope fijo: el
   * que deja leer entero «Mesa 120» y aún cabe en media pantalla de 1366 px.
   * QUI-1553 — versión compacta solo del Panel principal: código corto, mesa sin
   * zona y sin Saldo. `columns` (Ventas) no cambia.
   */
  readonly embeddedColumns = computed<TableColumn[]>(() => {
    const overrides: Record<string, Partial<TableColumn>> = {
      order_number: {
        label: 'Orden',
        cellClass: () => 'whitespace-nowrap tabular-nums',
        transform: (value: unknown) => shortOrderNumber(value),
      },
      created_at: {
        label: 'Fecha',
        cellClass: () => 'whitespace-nowrap tabular-nums',
        transform: (value: unknown) => this.formatEmbeddedDate(value),
      },
      customer_name: {
        label: 'Cliente',
        sortable: false,
        grow: true,
        cellClass: () => 'w-[3.25rem] !min-w-[min(100%,10rem)] truncate',
      },
      channel: { label: 'Canal' },
      mesa: {
        label: 'Mesa',
        cellClass: () => 'max-w-[3.75rem] truncate 2xl:max-w-24',
        // `mesa` trae «nombre (zona)» para Ventas; aquí va solo el nombre.
        transform: (value: unknown, order?: Order) =>
          order?.table_sessions?.[0]?.table?.name ?? String(value),
      },
      list_state: { label: 'Estado' },
      net_total: {
        label: 'Total',
        align: 'right',
        cellClass: () => 'whitespace-nowrap tabular-nums',
      },
    };
    const byKey = new Map(this.columns().map((column) => [column.key, column]));
    return Object.keys(overrides).flatMap((key) => {
      const column = byKey.get(key);
      return column ? [{ ...column, ...overrides[key], priority: 1 }] : [];
    });
  });

  /** QUI-1328 — tabla incrustada (en la ruta normal va dentro de otro componente). */
  private readonly embeddedTable = viewChild(TableComponent);
  private readonly embeddedTableHost = viewChild(TableComponent, { read: ElementRef });
  /** Orden elegido en los títulos; `null` = lo más reciente primero. */
  private readonly columnSort = signal<{ column: string; direction: 'asc' | 'desc' } | null>(null);

  /** Última consulta del listado incrustado: la recuerda el Panel principal. */
  private readonly embeddedQuery = signal<OrderQuery | null>(null);

  /** QUI-1328 — chip activo; las dos opciones son excluyentes. */
  readonly quickFilter = computed<OrdersQuickFilter>(() =>
    this.pendingBalanceFilter()
      ? 'unpaid'
      : this.dispatchableFilter()
        ? 'to_ship'
        : 'all',
  );

  readonly quickFilters: ReadonlyArray<{ id: OrdersQuickFilter; label: string }> = [
    { id: 'all', label: 'Todas' },
    { id: 'unpaid', label: 'Sin pagar' },
    { id: 'to_ship', label: 'Para enviar' },
  ];

  /** QUI-1460 — despachar desde el listado, sin abrir la orden. */
  readonly sendAction: TableAction = {
    label: 'Enviar',
    icon: 'truck',
    action: (order: Order) => this.sendOrder(order),
    variant: 'primary',
    showLabel: true,
    show: (order: Order) => this.dispatchMethods().length > 0 && canSendOrder(order),
    disabled: () => this.sendingOrderId() !== null,
  };

  readonly printAction: TableAction = {
    label: 'Imprimir',
    icon: 'printer',
    action: (order: Order) =>
      this.printService.printOrder(order).catch((error: unknown) => {
        this.toastService.error(
          printFailureMessage(
            error,
            `No se pudo imprimir la orden: reintenta; si persiste, revisa ${PRINT_FORMATS_MENU_PATH}.`,
          ),
        );
      }),
    variant: 'info',
    show: (order: Order) => !['cancelled', 'refunded'].includes(order.state),
  };

  readonly cancelAction: TableAction = {
    label: 'Cancelar orden',
    icon: 'x-circle',
    action: (order: Order) => this.cancelOrder(order),
    variant: 'danger',
    show: (order: Order) =>
      order.cancellation_policy?.can_cancel === true,
  };

  actions: TableAction[] = [this.sendAction, this.printAction, this.cancelAction];

  /** Keep desktop configuration intact and mobile core actions ahead of extras. */
  readonly mobileActions = computed<TableAction[]>(() => {
    const core = [this.sendAction, this.printAction, this.cancelAction];
    return [...core, ...this.actions.filter((action) => !core.includes(action))];
  });

  // Card configuration for mobile
  // T10 B3 — cardConfig ahora es computed. detailKeys incluye Mesa solo
  // cuando la tienda es restaurante Y tiene mesas (mismo gate que `columns`
  // arriba). Sin esto la tarjeta móvil pinta "Mesa: —" en tiendas que no
  // son restaurante — residuo visible que miente sobre una capacidad que
  // la tienda no tiene. ZONELESS: el template debe invocar cardConfig().
  readonly cardConfig = computed<ItemListCardConfig>(() => {
    const hasTables = this.isRestaurant() && this.tables().length > 0;
    const hasStations = this.isServiceIndustry() && this.hasStations();
    const detailKeys: ItemListCardConfig['detailKeys'] = [
      {
        key: 'channel',
        label: 'Canal',
        transform: (value: any) => this.formatChannel(value),
        infoIconTransform: (value: any) => this.getChannelIcon(value),
        infoIconVariantTransform: (value: any) => this.getChannelVariant(value),
      },
    ];
    if (hasTables) {
      // Mesa: lee el campo plano precomputado en loadOrders() (mesa string
      // o null). infoIcon coherente con el texto: icono ⇔ mesa presente.
      detailKeys.push({
        key: 'mesa',
        label: 'Mesa',
        // Mesa o estación, nunca las dos: solo la que tenga la orden.
        show: (item) => !!item?.mesa,
        transform: (value: unknown) =>
          value == null || value === '' ? '—' : (value as string),
        infoIconTransform: (value: unknown) =>
          value == null || value === '' ? undefined : 'utensils',
        infoIconVariant: 'warning',
      });
    }
    if (hasStations) {
      // Estación: espejo de Mesa para tiendas service.
      detailKeys.push({
        key: 'estacion',
        label: 'Estación',
        show: (item) => !!item?.estacion && !item?.mesa,
        transform: (value: unknown) =>
          value == null || value === '' ? '—' : (value as string),
        infoIconTransform: (value: unknown) =>
          value == null || value === '' ? undefined : 'warehouse',
        infoIconVariant: 'warning',
      });
    }
    // QUI-1314 — saldo por cobrar también en la tarjeta móvil.
    detailKeys.push({
      key: 'pending_balance',
      label: 'Saldo',
      transform: (value: unknown) => this.formatPendingBalance(value),
    });
    detailKeys.push({
      key: 'created_at',
      label: 'Fecha',
      transform: (value: any) => {
        if (!value) return 'N/A';
        const date = new Date(value);
        return isNaN(date.getTime())
          ? 'Fecha inválida'
          : date.toLocaleDateString();
      },
    });
    return {
      titleKey: 'order_number',
      titleTransform: (item) => `#${item.order_number}`,
      subtitleKey: 'customer_name',
      extraTemplate: this.seals().size > 0 ? this.sealCard() : undefined,
      avatarFallbackIcon: 'shopping-bag',
      avatarShape: 'circle',
      badgeKey: 'list_state',
      badgeConfig: {
        type: 'custom',
        size: 'sm',
        // QUI-1014: same color per state as the order detail.
        colorFn: (value: string) => orderStateColor(value),
      },
      badgeTransform: (value: any) => this.formatStatus(value),
      footerKey: 'net_total',
      footerLabel: 'Neto actual',
      footerStyle: 'prominent',
      footerTransform: (value: any) =>
        this.currencyService.format(Number(value) || 0),
      detailKeys,
    };
  });

  constructor() {
    this.actions = [this.kitchenAction, ...this.actions];

    // QUI-1520 — cada relectura de la lista (carga, página o evento en vivo)
    // vuelve a preguntar por los sellos. «Mi restaurante» no los muestra.
    if (!this.embedded) {
      toObservable(this.orders)
        .pipe(
          switchMap((orders) => this.sealsReader.read(orders)),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe((seals) => this.seals.set(seals));
    }

    // Persistencia de filtros vía URL query params (QUI-778 admin-orders-filters).
    // Patrón canónico: `org-invoice-list.component.ts:373-390`.
    //
    // Antes leíamos `route.snapshot.queryParamMap` una sola vez: si el usuario
    // llegaba a `/admin/orders/sales` desde el sidebar (sin params) los filtros
    // no se aplicaban aunque vinieran del back/forward del navegador. Ahora
    // suscribimos REACTIVAMENTE: cada cambio de URL rehidrata signals + _filters
    // y recarga.
    //
    // El guard `filtersEqual` es OBLIGATORIO: cuando nosotros mismos escribimos
    // la URL con `updateQuery`, `queryParamMap` re-emite. Sin el guard caeríamos
    // en loop (onFilterChange → updateQuery → queryParamMap emite → handler
    // re-sincroniza signals → microtask extra de Angular).
    // `initialQueryHandled` distingue el primer emit del subscribe (mount) de
    // los siguientes (cambios de URL por back/forward o por `updateQuery`).
    // Sin esta marca, el guard `filtersEqual` SALTARÍA la carga inicial cuando
    // la URL está limpia y `_filters` arranca vacío — ambos objetos son iguales
    // y nunca se llamaría a `loadOrders()`.
    let initialQueryHandled = false;

    // QUI-1328 — incrustado: los query params son de la pantalla anfitriona.
    if (this.embedded) this.startEmbedded();
    else this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const incoming: OrderQuery = {
          search: qp.get('search') ?? '',
          status: this.parseMultiParam<OrderState>(qp, 'status'),
          channel: this.parseMultiParam<OrderChannel>(qp, 'channel'),
          payment_status: this.parseMultiParam<PaymentStatus>(
            qp,
            'payment_status',
          ),
          payment_method_id: qp.get('payment_method_id')
            ? Number(qp.get('payment_method_id'))
            : undefined,
          date_range: qp.get('date_range') || undefined,
          table_id: qp.get('table_id')
            ? Number(qp.get('table_id'))
            : undefined,
          dispatchable:
            qp.get('dispatchable') === 'true' ? true : undefined,
          pending_balance:
            qp.get('pending_balance') === 'true' ? true : undefined,
          page: qp.get('page') ? Number(qp.get('page')) : 1,
          limit: this._filters.limit ?? 10,
          sort_by: this._filters.sort_by ?? 'created_at',
          sort_order: this._filters.sort_order ?? 'desc',
        };

        // Paso 4: en el primer emit, si la URL no trae filtros y hay un set
        // fijado para la tienda, se restaura ANTES del primer fetch (la URL
        // manda cuando trae filtros).
        let pinRestored = false;
        if (!initialQueryHandled) {
          pinRestored = this.applyPinRestoreIfUrlEmpty(qp, incoming);
        }

        // Guard contra loop + bypass para el primer emit (carga inicial):
        //   - Primer emit: `_filters` puede ser igual a `incoming` (URL limpia
        //     sin params), pero todavía necesitamos sincronizar signals y
        //     ejecutar la carga inicial.
        //   - Emits siguientes (deep-link, back/forward, updateQuery): si
        //     incoming === _filters, saltamos para no duplicar el fetch.
        if (initialQueryHandled && this.filtersEqual(this._filters, incoming)) {
          return;
        }
        initialQueryHandled = true;

        // Sincronizar signals + _filters
        this._filters = { ...this._filters, ...incoming };
        this.syncSignalsFromFilters();
        if (pinRestored) {
          // El pin restaurado se marca en el round-trip (QUI-744: la key
          // viaja junto al resto de la forma) y se refleja en la URL para
          // mantener el invariante "URL = filtros visibles". El emit que
          // genera `updateQuery` lo absorbe el guard `filtersEqual` (mismo
          // contenido), así que no hay doble fetch.
          this.filterValues.update((v) => ({
            ...v,
            [SALES_FILTERS_PIN_KEY]: 'true',
          }));
          this.updateQuery({
            search: this._filters.search || null,
            status: this._filters.status,
            channel: this._filters.channel,
            payment_status: this._filters.payment_status,
            payment_method_id: this._filters.payment_method_id,
            date_range: this._filters.date_range,
            table_id: this._filters.table_id,
            dispatchable: this._filters.dispatchable ?? null,
            pending_balance: this._filters.pending_balance ?? null,
            page: null,
          });
        } else if (this.isPinned()) {
          // Navegación por URL (back/forward/deep-link) con pin activo: el
          // set visible cambió, así que el snapshot fijado se actualiza para
          // no restaurar un set obsoleto en la próxima entrada.
          this.persistPinnedFilters(true);
        }

        this.loadOrders();
      });

    // QUI-1328 — la tabla muestra siempre el orden que se está pidiendo, también
    // tras «Limpiar» o si se volvió a montar (p. ej. después de un vacío).
    effect(() => {
      const table = this.embeddedTable();
      const sort = this.columnSort();
      table?.sortColumn.set(sort?.column ?? null);
      table?.sortDirection.set(sort?.direction ?? null);
    });

    // Bug 2 (Fase K): react to parent-triggered reload requests.
    effect(() => {
      const tick = this.reloadTrigger();
      if (tick > 0) {
        this.loadOrders();
      }
    });

    // QUI-777: reconciliación SSE — actualizar UNA fila por id sin re-fetch.
    // El patrón effect+clear garantiza que el effect corra una vez por
    // cambio externo del signal, sin riesgo de loop infinito. Si la orden
    // NO está en la página actual (filtro de status la excluye, o el
    // id es de otra tienda por error), el `.map` la deja igual y el
    // upsert es idempotente.
    effect(() => {
      const evt = this.ordersListSse.lastRelevantEvent();
      if (!evt) return;
      const { order_id, new_state } = evt.data;
      // `new_state` ya viene tipado como `OrderState` desde el servicio SSE
      // (validación runtime en `OrdersListSseService.handleMessage`). Si el
      // backend pushea un estado desconocido, el servicio descarta el
      // evento silencioso y este effect nunca lo ve.
      // Paso 5: con filtro de estado activo y la orden fuera de él, la fila
      // se retira (y el total decrementa) en vez de actualizarse — un
      // re-fetch completo perdería scroll/paginación.
      const statusFilter = this.asArray(this._filters.status);
      if (statusFilter.length > 0 && !statusFilter.includes(new_state)) {
        if (this.orders().some((o) => o.id === order_id)) {
          this.orders.update((prev) => prev.filter((o) => o.id !== order_id));
          this.totalItems.update((t) => Math.max(0, t - 1));
        }
        this.ordersListSse.lastRelevantEvent.set(null);
        return;
      }
      this.orders.update((prev) =>
        prev.map((o) =>
          o.id === order_id
            ? {
                ...o,
                state: new_state,
                list_state: o.is_partially_refunded && new_state !== 'refunded'
                  ? 'partially_refunded'
                  : new_state,
              }
            : o,
        ),
      );
      // QUI-1460 — al pasar a un estado despachable (p. ej. se pagó), la fila
      // aún trae la respuesta vieja del servidor: se relee solo esa orden, y
      // solo si es un domicilio, lo único que ofrece «Enviar».
      const row = untracked(this.orders).find((o) => o.id === order_id);
      if (
        (new_state === 'processing' || new_state === 'pending_payment') &&
        row?.delivery_type === 'home_delivery' &&
        untracked(this.dispatchMethods).length > 0 && !canSendOrder(row)
      ) {
        untracked(() => this.queueKitchenHydration(order_id));
      }
      // Limpiar el signal para que el próximo evento vuelva a disparar el effect.
      this.ordersListSse.lastRelevantEvent.set(null);
    });

    // CP-orders-sales-sse-realtime: inserción en vivo de órdenes nuevas.
    // El servicio ya validó el shape; acá hidratamos por REST para aplicar
    // la misma normalización de `loadOrders` (mesa, customer_name, números)
    // y respetar filtros/paginación. Mismo patrón effect+clear del effect
    // de `status_changed`: sin riesgo de loop infinito.
    effect(() => {
      const evt = this.ordersListSse.lastCreatedEvent();
      if (!evt) return;
      if (this.embedded) {
        // QUI-1328 — la relectura en vivo la trae con sus filtros aplicados.
        this.ordersListSse.lastCreatedEvent.set(null);
        return;
      }
      const orderId = evt.data.order_id;
      const orderNumber = evt.data.order_number ?? `#${orderId}`;
      // Limpiar primero: el fetch es async y un segundo evento no debe
      // perderse mientras el anterior vuela.
      this.ordersListSse.lastCreatedEvent.set(null);
      // Idempotencia: doble evento por reconexión SSE con la fila ya
      // insertada es no-op.
      if (this.orders().some((o) => o.id === orderId)) return;
      // Paso 5: siempre se hidrata por REST; la decisión insertar-vs-toast
      // se toma SOBRE la fila hidratada dentro de `fetchAndPrependLiveOrder`
      // (el match necesita `state`/`channel` reales, que el evento no trae).
      this.fetchAndPrependLiveOrder(orderId, orderNumber);
    });

    effect(() => {
      const events = this.ordersListSse.hydrationEvents();
      if (events.length === 0) return;
      this.ordersListSse.hydrationEvents.set([]);
      if (this.embedded) return; // QUI-1328 — cubierto por la relectura en vivo.
      for (const evt of events) this.queueKitchenHydration(evt.order_id);
    });

    effect(() => {
      const recovered = this.ordersListSse.recoveredConnection();
      if (recovered > this.recoveryBaseline) {
        // Reconcile exactly once per successful reconnect using the live
        // filters/page; loadOrders does not alter pagination or scroll.
        if (this.embedded) this.reloadLive();
        else this.loadOrders();
      }
    });

    // QUI-777: abrir/cerrar el stream al ciclo de vida del componente.
    // root-provided + connect/disconnect manual: si el usuario navega a
    // otra ruta, la suscripción se cierra limpiamente (el subject
    // compartido por tienda decrementa su refcount vía `req.close`).
    this.ordersListSse.connect();
    this.destroyRef.onDestroy(() => {
      this.ordersListSse.disconnect();
      for (const timer of this.hydrationRetryTimers.values()) clearTimeout(timer);
      this.hydrationRetryTimers.clear();
    });

    this.loadSeen();
    this.http
      .get<{ data: OrderPaymentMethodOption[] }>(
        `${environment.apiUrl}/store/orders/payment-methods`,
      )
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response) => this.paymentMethods.set(response.data ?? []),
        error: (error) => this.toastService.error(
          extractApiErrorMessage(error) || 'No se pudieron cargar las formas de pago.',
        ),
      });
    // Carril B - B2: carga mesas de la tienda. Si falla, el filtro no se
    // pinta (computed filterConfigs arriba depende de tables().length > 0).
    // Fire-and-forget con takeUntilDestroyed. TablesService.getFloorMap()
    // devuelve Observable<Table[]> (el plano completo, sin paginar) - lo
    // que necesita un dropdown de filtro. listPaginated() obligaria a
    // paginar un desplegable, sin sentido para un restaurante con decenas
    // de mesas.
    // `shared`: en «Mi restaurante» el plano de al lado ya lo está leyendo.
    this.tablesService
      .getFloorMap(null, { shared: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (tables: Table[]) => this.tables.set(tables ?? []),
        error: () => this.tables.set([]),
      });
    // Columna Estación (espejo de Mesa): el endpoint de estaciones exige
    // industria service (403 si no), así que solo se consulta cuando el
    // gate de industria ya resolvió true. Basta con total>0, una sola vez.
    effect(() => {
      if (!this.isServiceIndustry() || this.stationsGateLoaded) return;
      this.stationsGateLoaded = true;
      this.stationsService
        .list(1, 1)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (response) => this.hasStations.set((response?.meta?.total ?? 0) > 0),
          error: () => this.hasStations.set(false),
        });
    });
  }

  /** Lleva `_filters` a las señales que pintan la barra y el dropdown. */
  private syncSignalsFromFilters(): void {
    this.searchTerm.set(this._filters.search ?? '');
    this.selectedStatus.set(this.asArray(this._filters.status));
    this.selectedChannel.set(this.asArray(this._filters.channel));
    this.selectedPaymentStatus.set(
      this.asArray(this._filters.payment_status),
    );
    this.selectedPaymentMethod.set(
      this._filters.payment_method_id != null
        ? String(this._filters.payment_method_id)
        : '',
    );
    this.selectedDateRange.set(this._filters.date_range ?? '');
    this.selectedTable.set(
      this._filters.table_id != null
        ? String(this._filters.table_id)
        : '',
    );
    this.dispatchableFilter.set(!!this._filters.dispatchable);
    this.pendingBalanceFilter.set(!!this._filters.pending_balance);
    this.filterValues.set(this.filtersToFilterValues(this._filters));
  }

  /** QUI-1328 — arranque del listado incrustado: sin URL, con relectura en vivo. */
  private startEmbedded(): void {
    // QUI-1555 — arranca en «24H»: un turno que cruza la medianoche se ve entero.
    this._filters = {
      ...this._filters,
      limit: EMBEDDED_PAGE_SIZE,
      date_range: LAST_24H_RANGE,
    };
    rememberInHomePanel('orders', {
      query: this.embeddedQuery,
      columnSort: this.columnSort,
    });
    const remembered = this.embeddedQuery();
    if (remembered) this._filters = { ...remembered };
    this.syncSignalsFromFilters();
    toObservable(this.ordersListSse.listChanged)
      .pipe(
        // El valor que ya tenía la señal al entrar no es un evento nuevo.
        skip(1),
        auditTime(ORDERS_LIVE_WINDOW_MS),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.reloadLive());
    this.loadOrders();
  }

  /**
   * Relee la página visible sin «Cargando» ni avisos. Si hay una carga en
   * curso pudo salir antes del evento: se relee al terminar.
   */
  private reloadLive(): void {
    if (this.loading() || this.liveReloadInFlight) {
      this.liveReloadPending = true;
      return;
    }
    this.loadOrders({ silent: true });
  }

  private loadSeen(): void {
    try {
      const raw = sessionStorage.getItem(this.SEEN_KEY);
      if (raw) this.seenOrderIds = new Set(JSON.parse(raw) as string[]);
    } catch {
      this.seenOrderIds = new Set();
    }
  }

  private saveSeen(): void {
    try {
      sessionStorage.setItem(this.SEEN_KEY, JSON.stringify([...this.seenOrderIds]));
    } catch {
      /* ignore */
    }
  }

  /**
   * Normaliza un valor single-o-array a un array nuevo (nunca muta el
   * original). Puente entre `FilterValues` multi, la unión
   * `X | X[]` de `OrderQuery` y los signals `string[]`.
   */
  private asArray<T>(value: T | T[] | null | undefined): T[] {
    if (value == null) return [];
    return Array.isArray(value) ? [...value] : [value];
  }

  /**
   * Parsea un param multi-valor desde la URL. Acepta params repetidos
   * (`?channel=whatsapp&channel=ecommerce`, vía `getAll`) y coma
   * (`?channel=whatsapp,ecommerce`, como la serializa `updateQuery`), con
   * split+trim, sin vacíos y con dedupe preservando orden. Vacío → `undefined`.
   */
  private parseMultiParam<T extends string>(
    qp: ParamMap,
    key: string,
  ): T[] | undefined {
    const parts = qp
      .getAll(key)
      .flatMap((v) => v.split(','))
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length === 0) return undefined;
    return [...new Set(parts)] as T[];
  }

  /**
   * Mapea un `OrderQuery` (estado del backend) a un `FilterValues` (lo que
   * entiende el `<app-options-dropdown>`). Usado en la rehidratación desde URL
   * para que el dropdown muestre los filtros activos al re-entrar. Los
   * multi-select viajan como arrays (`null` = sin filtro); la key del pin se
   * preserva para que el sync effect del dropdown (QUI-744) no la pierda.
   */
  private filtersToFilterValues(f: OrderQuery): FilterValues {
    const toFilterArray = <T>(v: T | T[] | undefined): T[] | null => {
      if (v == null) return null;
      return Array.isArray(v) ? [...v] : [v];
    };
    return {
      status: toFilterArray(f.status),
      channel: toFilterArray(f.channel),
      payment_status: toFilterArray(f.payment_status),
      payment_method_id: f.payment_method_id != null ? String(f.payment_method_id) : null,
      ...this.dateRangeToFilterValues(f.date_range),
      table_id: f.table_id != null ? String(f.table_id) : null,
      [SALES_FILTERS_PIN_KEY]: this.isPinned() ? 'true' : null,
    };
  }

  /** Fechas del período para el calendario del dropdown. */
  private dateRangeToFilterValues(dateRange: string | undefined): FilterValues {
    const range = parseOrderDateRange(dateRange, this.today(), this.storeTimezone());
    return {
      date_range_start: range?.start_date ?? null,
      date_range_end: range?.end_date ?? null,
      date_range_preset: range?.preset ?? null,
    };
  }

  private today(): string {
    return currentStoreDay(this.storeTimezone());
  }

  /**
   * Guarda contra loop de `updateQuery → queryParamMap emite → handler re-sincroniza`.
   * Compara dos `OrderQuery` shallow para saber si la URL que llega de la
   * suscripción reactiva es la misma que acabamos de escribir nosotros mismos.
   *
   * Approach C: unión de keys + comparación estricta. Robusto ante keys que
   * faltan en uno de los dos lados, y `undefined === undefined` cuenta como
   * igual (consistente con cómo `incoming` se construye — keys con `|| undefined`
   * siguen presentes en el objeto, no ausentes). Los arrays se comparan por
   * contenido sin importar el orden (`?status=b,a` ≡ `['a','b']`), para que
   * un reordenamiento no dispare un fetch redundante.
   */
  private filtersEqual(current: OrderQuery, incoming: OrderQuery): boolean {
    const keys = new Set([
      ...Object.keys(current),
      ...Object.keys(incoming),
    ]);
    for (const k of keys) {
      const a = (current as Record<string, unknown>)[k];
      const b = (incoming as Record<string, unknown>)[k];
      if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b)) return false;
        if (a.length !== b.length) return false;
        const sortedA = [...a].sort();
        const sortedB = [...b].sort();
        if (!sortedA.every((v, i) => v === sortedB[i])) return false;
        continue;
      }
      if (a !== b) {
        return false;
      }
    }
    return true;
  }

  /**
   * Escribe en la URL los params del patch. Convención `null = unset`:
   * pasar `null`, `''` o un array vacío ELIMINA la clave de la URL (Angular
   * la quita); pasar un valor lo serializa a string y un array no vacío con
   * coma (`?channel=whatsapp,ecommerce`). `replaceUrl: true` evita acumular
   * entradas de history por cada cambio de filtro. `queryParamsHandling:
   * 'merge'` preserva otros params que no estemos tocando.
   */
  private updateQuery(patch: Partial<Record<keyof OrderQuery, unknown>>): void {
    if (this.embedded) return; // QUI-1328 — la URL es de la vista anfitriona.
    const next: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v == null || v === '') {
        next[k] = null;
      } else if (Array.isArray(v)) {
        next[k] = v.length > 0 ? v.join(',') : null;
      } else {
        next[k] = String(v);
      }
    }
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams: next,
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  // Computed property for hasFilters
  readonly hasFilters = computed(() =>
    !!(
      this.searchTerm() ||
      this.selectedStatus().length > 0 ||
      this.selectedChannel().length > 0 ||
      this.selectedPaymentStatus().length > 0 ||
      this.selectedPaymentMethod() ||
      this.selectedDateRange() ||
      this.dispatchableFilter() ||
      this.pendingBalanceFilter() ||
      this.selectedTable()
    ),
  );

  /** QUI-1314 — saldo por cobrar de la fila: monto, o '—' si no debe nada. */
  formatPendingBalance(value: unknown): string {
    const amount = Number(value) || 0;
    return amount > 0 ? this.currencyService.format(amount) : '—';
  }

  getEmptyStateTitle(): string {
    return this.hasFilters()
      ? 'Ninguna orden coincide con sus filtros'
      : 'No se encontraron órdenes';
  }

  getEmptyStateDescription(): string {
    return this.hasFilters()
      ? 'Intente ajustar sus términos de búsqueda o filtros'
      : 'Comience creando su primera orden.';
  }

  // Event handlers
  // Paso 4: el template escucha `(searchChange)` (debounce 1000ms +
  // distinctUntilChanged del inputsearch), NO `(ngModelChange)` inmediato —
  // cada ráfaga de tecleo emite UN `?search=` y UN GET.
  onSearchChange(term: string): void {
    this.searchTerm.set(term);
    this._filters.search = term;
    this._filters.page = 1;
    this.loadOrders();
    // Persistir en URL para que sobreviva a back/forward y deep-link.
    this.updateQuery({ search: term || null });
    // Con pin activo, el snapshot fijado sigue al set visible.
    if (this.isPinned()) this.persistPinnedFilters(true);
  }

  onFilterChange(values: FilterValues): void {
    // QUI-744: round-trip EXACTO — se devuelve la forma emitida tal cual
    // (incluida la key del pin) para que el sync effect del dropdown no pise
    // el estado local. Solo se DERIVA de ella; nunca se normaliza aquí.
    // Vexi nombra el período (`date_range: 'today'`); el calendario emite sus fechas.
    const named = values['date_range'];
    if (typeof named === 'string') {
      const { date_range: _named, ...rest } = values;
      values = { ...rest, ...this.dateRangeToFilterValues(named) };
    }
    this.filterValues.set(values);
    // Multi-select: array vacío = sin filtro (viaja `undefined` a `_filters`
    // para no mandar `[]` al backend ni a la URL).
    const status = this.asArray<string>(values['status']).filter(
      (v) => v !== '',
    );
    const channel = this.asArray<string>(values['channel']).filter(
      (v) => v !== '',
    );
    const paymentStatus = this.asArray<string>(values['payment_status']).filter(
      (v) => v !== '',
    );
    this.selectedStatus.set(status);
    this.selectedChannel.set(channel);
    this.selectedPaymentStatus.set(paymentStatus);
    this.selectedPaymentMethod.set((values['payment_method_id'] as string) || '');
    this.selectedDateRange.set(
      formatOrderDateRange(
        {
          start: values['date_range_start'],
          end: values['date_range_end'],
          preset: values['date_range_preset'],
        },
        this.today(),
      ) ?? '',
    );
    // Carril B - B2: '' = sin filtro (viaja undefined al backend para no
    // romper el @IsInt() @Min(1) del DTO). Cualquier otro valor es el id
    // de la mesa como string.
    this.selectedTable.set((values['table_id'] as string) || '');

    this._filters.status =
      status.length > 0 ? ([...status] as OrderState[]) : undefined;
    this._filters.channel =
      channel.length > 0 ? ([...channel] as OrderChannel[]) : undefined;
    this._filters.payment_status =
      paymentStatus.length > 0
        ? ([...paymentStatus] as PaymentStatus[])
        : undefined;
    this._filters.payment_method_id = this.selectedPaymentMethod()
      ? Number(this.selectedPaymentMethod())
      : undefined;
    this._filters.date_range = this.selectedDateRange() || undefined;
    this._filters.table_id = this.selectedTable()
      ? Number(this.selectedTable())
      : undefined;
    this._filters.page = 1;

    this.loadOrders();
    // Persistir TODOS los filtros del dropdown en URL — si el usuario cambia
    // uno y otro ya estaba puesto, la URL refleja el estado completo (no
    // pisamos los anteriores porque updateQuery hace merge).
    this.updateQuery({
      status: this._filters.status,
      channel: this._filters.channel,
      payment_status: this._filters.payment_status,
      payment_method_id: this._filters.payment_method_id,
      date_range: this._filters.date_range,
      table_id: this._filters.table_id,
    });
    // El pin viaja en las MISMAS FilterValues: al marcarlo se persiste el
    // set actual, al desmarcarlo se borra; con pin activo, cada cambio
    // re-persiste (igual que `persistFixedPeriod` del dashboard).
    this.persistPinnedFilters(values[SALES_FILTERS_PIN_KEY] === 'true');
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.selectedStatus.set([]);
    this.selectedChannel.set([]);
    this.selectedPaymentStatus.set([]);
    this.selectedPaymentMethod.set('');
    this.selectedDateRange.set('');
    this.dispatchableFilter.set(false);
    this.pendingBalanceFilter.set(false);
    this.selectedTable.set('');
    // Reset total: `{}` también suelta el pin (el sync effect del dropdown
    // lo desmarca al copiar la forma vacía).
    this.filterValues.set({});
    this.persistPinnedFilters(false);

    this._filters.search = '';
    this._filters.status = undefined;
    this._filters.channel = undefined;
    this._filters.payment_status = undefined;
    this._filters.payment_method_id = undefined;
    this._filters.date_range = undefined;
    this._filters.dispatchable = undefined;
    this._filters.pending_balance = undefined;
    this._filters.table_id = undefined;
    this._filters.page = 1;
    this.setColumnSort(null);

    this.loadOrders();
    // Limpiar TODOS los params de filtro de la URL. `null` los elimina.
    this.updateQuery({
      search: null,
      status: null,
      channel: null,
      payment_status: null,
      payment_method_id: null,
      date_range: null,
      table_id: null,
      dispatchable: null,
      pending_balance: null,
      page: null,
    });
  }

  toggleDispatchable(): void {
    const next = !this.dispatchableFilter();
    this.dispatchableFilter.set(next);
    this._filters.dispatchable = next || undefined;
    // Al activar el quick filter, limpia status del dropdown para evitar
    // colisión en el where de Prisma (state: 'processing' ya lo cubre
    // dispatchable; selectedStatus vacío evita un AND contradictorio).
    if (next) {
      this.selectedStatus.set([]);
      this._filters.status = undefined;
      this.filterValues.update((v) => ({ ...v, status: null }));
    }
    this._filters.page = 1;
    this.loadOrders();
    // Persistir dispatchable y el status (que se limpia al activar el toggle).
    this.updateQuery({
      dispatchable: next || null,
      status: this._filters.status,
    });
    // Con pin activo, el snapshot fijado sigue al set visible.
    if (this.isPinned()) this.persistPinnedFilters(true);
  }

  /**
   * QUI-1314 — «Sin pagar». A diferencia de «Por enviar» no limpia el estado
   * del dropdown: el saldo pendiente se combina con cualquier estado (p. ej.
   * finalizadas con saldo a crédito).
   */
  togglePendingBalance(): void {
    const next = !this.pendingBalanceFilter();
    this.pendingBalanceFilter.set(next);
    this._filters.pending_balance = next || undefined;
    this._filters.page = 1;
    this.loadOrders();
    this.updateQuery({ pending_balance: next || null, page: null });
    // Con pin activo, el snapshot fijado sigue al set visible.
    if (this.isPinned()) this.persistPinnedFilters(true);
  }

  /**
   * QUI-1328 — chips «Todas / Sin pagar / Para enviar»: mismos filtros del
   * backend que los botones de Órdenes (`pending_balance` y `dispatchable`),
   * uno a la vez. «Para enviar» suelta el estado por lo mismo que
   * `toggleDispatchable`.
   */
  setQuickFilter(id: OrdersQuickFilter): void {
    if (id === this.quickFilter()) return;
    this.pendingBalanceFilter.set(id === 'unpaid');
    this.dispatchableFilter.set(id === 'to_ship');
    this._filters.pending_balance = id === 'unpaid' || undefined;
    this._filters.dispatchable = id === 'to_ship' || undefined;
    if (id === 'to_ship') {
      this.selectedStatus.set([]);
      this._filters.status = undefined;
      this.filterValues.update((v) => ({ ...v, status: null }));
    }
    this._filters.page = 1;
    this.loadOrders();
  }

  // ── Pin "Fijar" (paso 4, patrón QUI-847 del dashboard) ─────────────

  /** El pin vive en `filterValues` bajo su propia key (`'true'` | ausente). */
  private isPinned(): boolean {
    return this.filterValues()[SALES_FILTERS_PIN_KEY] === 'true';
  }

  /**
   * Store actual vía el signal canónico del facade (ya resuelto en memoria;
   * lectura síncrona, sin suscripción). `null` si la sesión aún no cargó.
   */
  private currentStoreId(): string | null {
    const id = this.authFacade.userStore()?.id;
    return id == null ? null : String(id);
  }

  /** Lee el set fijado para la tienda; `null` si no hay o está corrupto. */
  private readPinnedFilters(): PinnedSalesFilters | null {
    if (typeof localStorage === 'undefined') return null;
    const storeId = this.currentStoreId();
    if (!storeId) return null;
    try {
      const raw = localStorage.getItem(
        `${SALES_FILTERS_STORAGE_PREFIX}${storeId}`,
      );
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PinnedSalesFilters;
      if (!parsed || typeof parsed !== 'object') return null;
      return parsed;
    } catch {
      // Valor corrupto o storage no disponible: se ignora y se sigue con
      // los filtros de la URL (vacío = sin filtros).
      return null;
    }
  }

  /**
   * Persiste el set COMPLETO de filtros visibles solo si el pin está
   * marcado. Al desmarcarlo se borra la key: la próxima entrada arranca sin
   * filtros (salvo que la URL traiga). Best-effort: si el storage falla, el
   * filtrado sigue funcionando.
   */
  private persistPinnedFilters(fixed: boolean): void {
    if (this.embedded) return; // QUI-1328 — no pisa lo fijado en Órdenes.
    if (typeof localStorage === 'undefined') return;
    const storeId = this.currentStoreId();
    if (!storeId) return;
    const key = `${SALES_FILTERS_STORAGE_PREFIX}${storeId}`;
    try {
      if (!fixed) {
        localStorage.removeItem(key);
        return;
      }
      const f = this._filters;
      const state: PinnedSalesFilters = {};
      if (f.search) state.search = f.search;
      const status = this.asArray(f.status);
      if (status.length > 0) state.status = [...status];
      const channel = this.asArray(f.channel);
      if (channel.length > 0) state.channel = [...channel];
      const paymentStatus = this.asArray(f.payment_status);
      if (paymentStatus.length > 0) state.payment_status = [...paymentStatus];
      if (f.payment_method_id != null)
        state.payment_method_id = f.payment_method_id;
      if (f.date_range) state.date_range = f.date_range;
      if (f.table_id != null) state.table_id = f.table_id;
      if (f.dispatchable) state.dispatchable = true;
      if (f.pending_balance) state.pending_balance = true;
      localStorage.setItem(key, JSON.stringify(state));
    } catch {
      // Storage lleno o no disponible: fijar es best-effort, no rompe el filtro.
    }
  }

  /** `true` cuando ningún param de filtro trae contenido no-blanco. */
  private urlHasNoFilters(qp: ParamMap): boolean {
    const has = (k: string): boolean =>
      qp.getAll(k).some((v) => v.trim().length > 0);
    return !(
      has('search') ||
      has('status') ||
      has('channel') ||
      has('payment_status') ||
      has('payment_method_id') ||
      has('date_range') ||
      has('table_id') ||
      has('dispatchable') ||
      has('pending_balance')
    );
  }

  /**
   * Restaura el set fijado sobre `incoming` (mutación in-place) cuando la URL
   * no trae filtros y hay pin guardado. Valida y coerciona cada campo para
   * no inyectar basura del storage en `_filters`. Retorna si restauró.
   */
  private applyPinRestoreIfUrlEmpty(
    qp: ParamMap,
    incoming: OrderQuery,
  ): boolean {
    if (!this.urlHasNoFilters(qp)) return false;
    const pinned = this.readPinnedFilters();
    if (!pinned) return false;
    const cleanArray = (v: unknown): string[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const clean = [
        ...new Set(
          v.filter(
            (x): x is string => typeof x === 'string' && x.length > 0,
          ),
        ),
      ];
      return clean.length > 0 ? clean : undefined;
    };
    const cleanId = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined;
    const cleanText = (v: unknown): string | undefined =>
      typeof v === 'string' && v.length > 0 ? v : undefined;
    Object.assign(incoming, {
      search: cleanText(pinned.search) ?? '',
      status: cleanArray(pinned.status) as OrderState[] | undefined,
      channel: cleanArray(pinned.channel) as OrderChannel[] | undefined,
      payment_status: cleanArray(pinned.payment_status) as
        | PaymentStatus[]
        | undefined,
      payment_method_id: cleanId(pinned.payment_method_id),
      date_range: cleanText(pinned.date_range),
      table_id: cleanId(pinned.table_id),
      dispatchable: pinned.dispatchable === true ? true : undefined,
      pending_balance: pinned.pending_balance === true ? true : undefined,
      page: 1,
    });
    return true;
  }

  onActionClick(action: string): void {
    switch (action) {
      case 'create':
        this.create.emit();
        break;
      case 'export':
        this.exportOrders();
        break;
      case 'bulk-operations':
        this.navigateToBulkPage();
        break;
    }
  }

  // Load orders with current filters
  loadOrders(opts: { silent?: boolean } = {}): void {
    const silent = opts.silent === true;
    const generation = ++this.listLoadGeneration;
    if (this.embedded) this.embeddedQuery.set({ ...this._filters });
    if (silent) this.liveReloadInFlight = true;
    else {
      this.loading.set(true);
      // Filtro, orden o página nuevos se leen desde arriba; en vivo no se mueve.
      this.embeddedTableHost()
        ?.nativeElement.querySelector('.table-container')
        ?.scrollTo?.({ top: 0 });
    }

    this.ordersService
      .getOrders(this._filters)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (response: any) => {
          if (this.isStaleLoad(generation, silent)) return;
          this.loadedAt = Date.now();
          // Unwrap ResponseService wrapper if present
          const paginatedData = response.data || response;

          const rawOrders = paginatedData.data || paginatedData || [];
          // El backend puede responder 200 con `{ success: false }`.
          if (!Array.isArray(rawOrders)) {
            this.failLoad(response, silent);
            return;
          }

          // Normalize numeric strings to numbers
          const normalizedOrders = rawOrders.map((order: any) => {
            // Carril B - B2: precomputar mesa plana para que la columna/celda
            // lean el string y el template pinte '—' cuando falta (null),
            // no '' (cadena vacía) que el gate del shared confunde con dato.
            const ts = order?.table_sessions?.[0];
            const mesa = ts?.table?.name
              ? ts.table.zone
                ? `${ts.table.name} (${ts.table.zone})`
                : ts.table.name
              : null;
            // Columna Estación (espejo de Mesa): nombre plano de la estación
            // de la atención, o null → '—' (mismo criterio que mesa).
            const estacion = order?.service_session?.station?.name ?? null;
            return {
              ...order,
              mesa,
              estacion,
              customer_id:
              typeof order.customer_id === 'string'
                ? parseInt(order.customer_id)
                : order.customer_id,
            grand_total:
              typeof order.grand_total === 'string'
                ? parseFloat(order.grand_total)
                : order.grand_total,
            net_total: Number(order.net_total ?? order.grand_total) || 0,
            pending_balance: Number(order.pending_balance) || 0,
            list_state: order.is_partially_refunded
              ? 'partially_refunded'
              : order.state,
            subtotal_amount:
              typeof order.subtotal_amount === 'string'
                ? parseFloat(order.subtotal_amount)
                : order.subtotal_amount,
            tax_amount:
              typeof order.tax_amount === 'string'
                ? parseFloat(order.tax_amount)
                : order.tax_amount,
            shipping_cost:
              typeof order.shipping_cost === 'string'
                ? parseFloat(order.shipping_cost)
                : order.shipping_cost,
            discount_amount:
              typeof order.discount_amount === 'string'
                ? parseFloat(order.discount_amount)
                : order.discount_amount,
            };
          });

          // Get pagination info safely
          const paginationInfo = paginatedData.pagination || {
            total: rawOrders.length,
          };
          this.totalItems.set(paginationInfo.total || 0);
          const lastPage = Math.max(1, this.totalPages());
          if ((this.embedded || silent) && rawOrders.length === 0 && (this._filters.page ?? 1) > lastPage) {
            // La página visible se vació en vivo, o la recordada ya no existe:
            // se muestra la última que queda.
            this._filters.page = lastPage;
            this.updateQuery({ page: lastPage });
            this.loadOrders({ silent });
            return;
          }

          // Paso 3: el nombre sale de `order.users` del propio findAll
          // (alias > legal_name > first+last > CF) — sin N+1 por cliente.
          // F-210 sigue cubierto: `customer_id` con `users` ausente degrada
          // solo su fila a 'N/A' dentro de `resolveCustomerName`.
          this.orders.set(
            normalizedOrders.map((order: any) => ({
              ...order,
              customer_name: this.resolveCustomerName(order),
            })),
          );
          const visibleIds = new Set<number>(normalizedOrders.map((order: any) => order.id));
          this.hydrationQueue.splice(0, this.hydrationQueue.length,
            ...this.hydrationQueue.filter((id) => visibleIds.has(id)));
          for (const id of this.hydrationVersions.keys()) {
            if (visibleIds.has(id) || this.hydrationInFlight.has(id)) continue;
            this.hydrationVersions.delete(id);
            this.hydrationRetries.delete(id);
            const timer = this.hydrationRetryTimers.get(id);
            if (timer) clearTimeout(timer);
            this.hydrationRetryTimers.delete(id);
          }
          this.staleKitchenOrderIds.set(new Set());
          this.loading.set(false);
          this.pumpKitchenHydration();
          this.flushLiveReload();
        },
        error: (error: any) => {
          if (this.isStaleLoad(generation, silent)) return;
          this.failLoad(error, silent);
        },
      });
  }

  /** Carga fallida: queda lo que ya se veía y el listado sigue usable. */
  private failLoad(error: unknown, silent: boolean): void {
    // Relectura en vivo: sin avisos, el próximo evento reintenta.
    if (!silent) {
      console.error('Error loading orders:', error);
      this.toastService.error('No se pudieron cargar las órdenes. Intenta de nuevo.');
      this.loading.set(false);
      this.pumpKitchenHydration();
    }
    this.flushLiveReload();
  }

  /**
   * Cierra una carga y dice si ya la reemplazó otra más nueva (filtro, página):
   * su respuesta o su error se descartan, aunque llegue de última.
   */
  private isStaleLoad(generation: number, silent: boolean): boolean {
    if (silent) this.liveReloadInFlight = false;
    if (generation === this.listLoadGeneration) return false;
    this.flushLiveReload();
    return true;
  }

  private flushLiveReload(): void {
    if (!this.liveReloadPending) return;
    this.liveReloadPending = false;
    this.reloadLive();
  }

  private queueKitchenHydration(orderId: number): void {
    if (!Number.isSafeInteger(orderId) || orderId <= 0 ||
        !this.orders().some((order) => order.id === orderId)) return;
    const pendingRetry = this.hydrationRetryTimers.get(orderId);
    if (pendingRetry) {
      clearTimeout(pendingRetry);
      this.hydrationRetryTimers.delete(orderId);
    }
    this.hydrationVersions.set(orderId, (this.hydrationVersions.get(orderId) ?? 0) + 1);
    if (!this.hydrationQueue.includes(orderId) && !this.hydrationInFlight.has(orderId)) {
      this.hydrationQueue.push(orderId);
    }
    this.pumpKitchenHydration();
  }

  private pumpKitchenHydration(): void {
    if (this.loading()) return;
    while (this.hydrationInFlight.size < 3 && this.hydrationQueue.length > 0) {
      const orderId = this.hydrationQueue.shift()!;
      if (!this.orders().some((order) => order.id === orderId)) continue;
      this.hydrationInFlight.add(orderId);
      const version = this.hydrationVersions.get(orderId) ?? 0;
      const listGeneration = this.listLoadGeneration;
      this.ordersService.getOrderById(String(orderId))
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (updated: any) => {
            if (this.listLoadGeneration === listGeneration &&
                this.hydrationVersions.get(orderId) === version &&
                this.orders().some((order) => order.id === orderId) && updated?.id === orderId) {
              const row = this.normalizeLiveOrderRow(updated);
              this.orders.update((rows) => rows.map((current) => current.id === orderId ? row : current));
              this.staleKitchenOrderIds.update((ids) => { const next = new Set(ids); next.delete(orderId); return next; });
              this.hydrationRetries.delete(orderId);
            }
            this.finishKitchenHydration(orderId, version);
          },
          error: () => {
            this.finishKitchenHydration(orderId, version);
            if (this.hydrationVersions.get(orderId) !== version) return;
            const retries = this.hydrationRetries.get(orderId) ?? 0;
            if (!this.orders().some((order) => order.id === orderId)) return;
            if (retries < 2) {
              this.hydrationRetries.set(orderId, retries + 1);
              const timer = setTimeout(() => {
                this.hydrationRetryTimers.delete(orderId);
                this.queueKitchenHydration(orderId);
              }, 500 * (retries + 1));
              this.hydrationRetryTimers.set(orderId, timer);
            } else {
              this.staleKitchenOrderIds.update((ids) => new Set(ids).add(orderId));
              this.toastService.warning('No se pudo actualizar el estado de cocina. Usa la acción de la orden para reintentar.');
            }
          },
        });
    }
  }

  private finishKitchenHydration(orderId: number, completedVersion: number): void {
    this.hydrationInFlight.delete(orderId);
    if (this.hydrationVersions.get(orderId) !== completedVersion &&
        this.orders().some((order) => order.id === orderId) && !this.hydrationQueue.includes(orderId)) {
      this.hydrationQueue.push(orderId);
    }
    this.pumpKitchenHydration();
  }

  /**
   * Paso 5: el prepend en vivo solo es honesto cuando la fila hidratada
   * matchea los filtros VERIFICABLES (status contra `row.state` y channel
   * contra `row.channel`, ambos conscientes de array), la lista está en
   * página 1 con el orden default, y NO hay filtros no-verificables activos
   * (search, payment_status, payment_method, date_range, table,
   * dispatchable, pending_balance — no se pueden decidir sin re-fetch). En cualquier otro
   * caso se conserva el toast informativo en vez de insertar.
   */
  private matchesLiveOrderFilters(
    row: Pick<Order, 'state' | 'channel'>,
  ): boolean {
    const f = this._filters;
    if ((f.page ?? 1) !== 1) return false;
    if (
      (f.sort_by ?? 'created_at') !== 'created_at' ||
      (f.sort_order ?? 'desc') !== 'desc'
    ) {
      return false;
    }
    if (
      f.search ||
      this.asArray(f.payment_status).length > 0 ||
      f.payment_method_id != null ||
      f.date_range ||
      f.table_id != null ||
      f.dispatchable ||
      f.pending_balance
    ) {
      return false;
    }
    const statusFilter = this.asArray(f.status);
    if (
      statusFilter.length > 0 &&
      !statusFilter.includes(row.state as OrderState)
    ) {
      return false;
    }
    const channelFilter = this.asArray(f.channel);
    if (
      channelFilter.length > 0 &&
      !channelFilter.includes(row.channel as OrderChannel)
    ) {
      return false;
    }
    return true;
  }

  /** Ventana de ráfaga para colapsar toasts cuando llegan >10 creadas/min. */
  private recentCreatedAt: number[] = [];

  /**
   * Hidrata la orden creada por REST y, solo si matchea los filtros
   * verificables (`matchesLiveOrderFilters`), la inserta arriba sin recargar
   * la lista. Aplica la misma normalización de `loadOrders` (mesa plana,
   * números, customer_name) para que la fila viva sea idéntica a una fila
   * cargada por REST. Emite `statsChanged` para que el padre refresque
   * solo los stats. Si no matchea, toast informativo (sin mutar). Un GET 404
   * (orden borrada entre evento y fetch) se descarta en silencio sin mutar
   * lista ni totalItems (ERR-03).
   */
  private fetchAndPrependLiveOrder(orderId: number, orderNumber: string): void {
    this.ordersService
      .getOrderById(String(orderId))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (order: any) => {
          if (!order || typeof order !== 'object' || order.id == null) return;
          // Dedup tardío: la fila pudo llegar por REST mientras el GET volaba.
          if (this.orders().some((o) => o.id === order.id)) return;
          const row = this.normalizeLiveOrderRow(order);
          if (!this.matchesLiveOrderFilters(row)) {
            this.toastService.info(
              `Nueva orden ${orderNumber} recibida. Quita los filtros o vuelve a la página 1 para verla.`,
            );
            return;
          }
          const limit = this._filters.limit || 10;
          this.orders.update((prev) => [row, ...prev].slice(0, limit));
          this.totalItems.update((t) => t + 1);
          this.announceLiveOrder(orderNumber);
          this.statsChanged.emit();
        },
        error: () => {
          // ERR-03: descartar sin mutar.
        },
      });
  }

  /**
   * Paso 3 — nombre visible del cliente con la misma precedencia que el
   * detalle y el tiquete: alias > legal_name > first+last > CF. Lee `users`
   * del propio findAll (sin fetch por fila). `customer_id` con `users`
   * ausente = titular huérfano → 'N/A' (no miente con CF fiscal).
   */
  private resolveCustomerName(order: {
    customer_alias?: string | null;
    customer_id?: number | null;
    users?: {
      legal_name?: string | null;
      first_name?: string | null;
      last_name?: string | null;
    } | null;
  }): string {
    const alias = order.customer_alias?.trim();
    if (alias) return alias;
    const legal = order.users?.legal_name?.trim();
    if (legal) return legal;
    const full =
      `${order.users?.first_name ?? ''} ${order.users?.last_name ?? ''}`.trim();
    if (full) return full;
    return order.customer_id ? 'N/A' : 'Consumidor Final';
  }

  /**
   * Normaliza una fila hidratada en vivo con las mismas reglas de
   * `loadOrders` (mesa plana, números, `resolveCustomerName` sobre el
   * `users` que trae el GET por id — sin fetch extra de cliente).
   */
  private normalizeLiveOrderRow(order: any): any {
    const ts = order?.table_sessions?.[0];
    const mesa = ts?.table?.name
      ? ts.table.zone
        ? `${ts.table.name} (${ts.table.zone})`
        : ts.table.name
      : null;
    const estacion = order?.service_session?.station?.name ?? null;
    const toNum = (v: unknown): number =>
      typeof v === 'string' ? parseFloat(v) : (v as number);
    const row: any = {
      ...order,
      mesa,
      estacion,
      customer_id:
        typeof order.customer_id === 'string'
          ? parseInt(order.customer_id)
          : order.customer_id,
      grand_total: toNum(order.grand_total),
      net_total: toNum(order.net_total ?? order.grand_total),
      pending_balance: Number(order.pending_balance) || 0,
      list_state: order.is_partially_refunded ? 'partially_refunded' : order.state,
      subtotal_amount: toNum(order.subtotal_amount),
      tax_amount: toNum(order.tax_amount),
      shipping_cost: toNum(order.shipping_cost),
      discount_amount: toNum(order.discount_amount),
      customer_name: this.resolveCustomerName(order),
    };
    // La fila nueva no está en `seenOrderIds` y su `created_at` es reciente,
    // así que `isNewOrder`/`rowClassFn` la resaltan sin más wiring.
    return row;
  }

  /**
   * Anuncia la orden nueva. En ráfaga (>10 creadas en 60s) colapsa en un
   * único toast resumen para no spamear al vendedor (tormenta de toasts).
   */
  private announceLiveOrder(orderNumber: string): void {
    const now = Date.now();
    this.recentCreatedAt = this.recentCreatedAt.filter(
      (t) => now - t < 60_000,
    );
    this.recentCreatedAt.push(now);
    if (this.recentCreatedAt.length > 10) {
      this.toastService.info(
        `${this.recentCreatedAt.length} órdenes nuevas en el último minuto.`,
        'Órdenes en vivo',
      );
    } else {
      this.toastService.success(`Nueva orden ${orderNumber} recibida`);
    }
  }

  /**
   * Snapshot of the list's pagination for the parent's Vexi host (G3).
   *
   * Read-only: the host reports it in `readScreen`, and every change still
   * goes through this component's own handlers (`onSearchChange`,
   * `onFilterChange`, `onPageChange`, `onSort`).
   */
  vexiPaginationState(): {
    page: number;
    limit: number;
    total: number;
    total_pages: number;
    sort: string;
  } {
    const limit = this._filters.limit || 10;
    const total = this.totalItems();
    return {
      page: this._filters.page || 1,
      limit,
      total,
      total_pages: Math.max(1, Math.ceil(total / limit)),
      sort: `${this._filters.sort_by || 'created_at'}:${this._filters.sort_order || 'desc'}`,
    };
  }

  // Pagination and sorting
  onPageChange(page: number): void {
    this._filters.page = page;
    this.loadOrders();
    // Persistir la página actual en URL (deep-linkable, back/forward friendly).
    this.updateQuery({ page });
  }

  onSort(event: { column: string; direction: 'asc' | 'desc' | null }): void {
    this.setColumnSort(
      event.direction ? { column: event.column, direction: event.direction } : null,
    );
    this.loadOrders();
  }

  /** Orden del listado; `null` vuelve a lo más reciente primero. */
  private setColumnSort(sort: { column: string; direction: 'asc' | 'desc' } | null): void {
    this.columnSort.set(sort);
    this._filters.sort_by =
      sort?.column === 'list_state' ? 'state' : (sort?.column ?? 'created_at');
    this._filters.sort_order = sort?.direction ?? 'desc';
  }

  // Actions
  handleViewOrder(orderId: string): void {
    const sid = String(orderId);
    if (!this.seenOrderIds.has(sid)) {
      this.seenOrderIds.add(sid);
      this.saveSeen();
      this.seenVersion.update((v) => v + 1);
    }
    this.viewOrder.emit(sid);
  }

  /** Determina si una orden debe parpadear como "nueva" (creada hace < 5 min y aún no abierta). */
  isNewOrder(item: any): boolean {
    this.seenVersion(); // touch para reevaluación reactiva
    if (!item?.id || !item?.created_at) return false;
    if (this.seenOrderIds.has(String(item.id))) return false;
    const createdAt = new Date(item.created_at).getTime();
    if (isNaN(createdAt) || !this.loadedAt) return false;
    return this.loadedAt - createdAt < this.NEW_WINDOW_MS;
  }

  /** Función de clase por fila que consume app-table / app-item-list via responsive-data-view. */
  rowClassFn = (item: any, index: number): string | undefined => {
    const seal = this.seals().get(Number(item?.id));
    const classes = [
      this.isNewOrder(item) ? 'order-row--new' : '',
      seal ? (seal.status === 'validated' ? 'order-row--validated' : 'order-row--fraud') : '',
    ].filter(Boolean);
    return classes.length ? classes.join(' ') : undefined;
  };

  /**
   * QUI-1460 — abre el despacho sobre el listado. Las ventanas se descargan en
   * el primer uso para no pesarle a la pantalla. Al terminar se relee la página
   * visible en silencio: filtros y página quedan como estaban.
   */
  async sendOrder(order: Order): Promise<void> {
    if (this.sendingOrderId() !== null) return;
    this.sendingOrderId.set(order.id);
    try {
      const { OrderDispatchFlowComponent } = await import(
        '../order-dispatch-flow/order-dispatch-flow.component'
      );
      if (this.destroyRef.destroyed) return;
      const flow = this.viewContainer.createComponent(OrderDispatchFlowComponent, {
        bindings: [
          inputBinding('order', () => order),
          inputBinding('methods', this.dispatchMethods),
          outputBinding('finished', () => {
            flow.destroy();
            this.sendingOrderId.set(null);
            this.reloadLive();
            this.statsChanged.emit();
          }),
        ],
      });
    } catch {
      this.sendingOrderId.set(null);
      this.toastService.error(
        'No se pudo abrir el envío. Revisa tu conexión e intenta de nuevo.',
      );
    }
  }

  async cancelOrder(order: Order): Promise<void> {
    if (order.cancellation_policy?.can_cancel !== true) {
      const code = order.cancellation_policy?.reason_code;
      this.toastService.warning(
        code
          ? ERROR_MESSAGES[code]
          : 'No se puede anular esta orden. Abre el detalle para consultar las acciones disponibles.',
      );
      return;
    }
    const reasonInput = await this.dialogService.prompt({
      title: 'Cancelar Orden',
      message: `¿Estás seguro de que deseas cancelar la orden ${order.order_number}? Esta acción no se puede deshacer.${
        // QUI-1311 — lo cobrado que siga sin devolver nunca se pierde.
        isEmptiedOrder(order)
          ? `${
              (order.retained_money ?? 0) > 0.01
                ? ` Quedan ${this.currencyService.format(order.retained_money ?? 0)} cobrados sin devolver: se registra su devolución al cliente.`
                : ''
            }${
              // QUI-1398 — una reembolsada solo debe los intereses que se dejaron debiendo.
              order.state === 'refunded' && (order.pending_balance ?? 0) > 0.01
                ? ` El cliente deja de deber ${this.currencyService.format(order.pending_balance ?? 0)} de intereses que se decidió que siguiera debiendo.`
                : ''
            } Si a su factura le falta nota crédito, puedes cancelar y te decimos el valor pendiente.`
          : (order.wompi_money ?? 0) > 0
            ? ` Le pediremos a Wompi que devuelva ${this.currencyService.format(order.wompi_money ?? 0)} al cliente.`
            : (order.addi_money ?? 0) > 0
              ? ` Le pediremos a Addi que devuelva ${this.currencyService.format(order.addi_money ?? 0)} al cliente.`
              : ''
      }`,
      placeholder: 'Describe el motivo (mínimo 3 caracteres)',
      maxLength: 500,
      confirmText: 'Cancelar Orden',
      cancelText: 'Volver',
      suggestions: CANCEL_REASON_PRESETS,
    });

    if (reasonInput !== undefined) {
      const reason = reasonInput.trim();
      if (reason.length < 3) {
        this.toastService.error('El motivo debe tener al menos 3 caracteres');
        return;
      }
      this.ordersService
        .updateOrderStatus(order.id.toString(), 'cancelled', reason)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (res: unknown) => {
            this.toastService.success('Orden cancelada exitosamente');
            // QUI-1151 — same notices as the detail page (e.g. a booking kept by
            // its deposit): long enough to read them.
            for (const warning of cancellationWarnings(res)) {
              this.toastService.warning(warning, undefined, 10000);
            }
            this.loadOrders();
            this.refresh.emit();
          },
          error: (error: any) => {
            // cod-auto-invoicing S5 — factura aceptada por la DIAN: ofrecer
            // nota crédito total + cancelación en vez de un error sin salida.
            const creditNoteBlock = readCancelCreditNoteRequired(error);
            if (creditNoteBlock) {
              void this.cancelOrderWithCreditNote(order, creditNoteBlock.invoiceNumber, reason);
              return;
            }
            console.error('Error cancelling order:', error);
            this.toastService.error(extractApiErrorMessage(error));
          },
        });
    }
  }

  private async cancelOrderWithCreditNote(
    order: Order,
    invoiceNumber: string | null,
    reason: string,
  ): Promise<void> {
    const confirmed = await this.dialogService.confirm(
      cancelCreditNoteConfirm(invoiceNumber),
    );
    if (!confirmed) return;
    this.ordersService
      .flowCancelOrder(order.id.toString(), {
        reason,
        issueCreditNote: true,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.toastService.success('Nota crédito emitida y orden cancelada');
          for (const warning of cancellationWarnings({ data: res })) {
            this.toastService.warning(warning, undefined, 10000);
          }
          this.loadOrders();
          this.refresh.emit();
        },
        error: (error: unknown) => {
          this.toastService.error(extractApiErrorMessage(error));
        },
      });
  }

  exportOrders(): void {
    this.downloads.download(
      this.ordersService.exportOrders(this._filters),
      { base: 'ordenes' },
      this.exporting,
    );
  }

  // Helper methods for formatting
  formatStatus(status: string | undefined): string {
    if (!status) return 'Sin estado';
    const statusMap: Record<string, string> = {
      draft: 'Borrador',
      created: 'Creada',
      pending_payment: 'Pago Pendiente',
      processing: 'Procesando',
      shipped: 'Enviada',
      delivered: 'Entregada',
      cancelled: 'Cancelada',
      refunded: 'Reembolsada',
      partially_refunded: 'Reembolso parcial',
      finished: 'Finalizada',
    };
    return (
      statusMap[status] || status.charAt(0).toUpperCase() + status.slice(1)
    );
  }

  /** «26/12/26 06:00» en la hora de la tienda, siempre en 24 h. */
  private formatEmbeddedDate(value: unknown): string {
    if (typeof value !== 'string' || !value) return '—';
    const timezone = this.storeSettings?.timezone() ?? 'America/Bogota';
    // `formatStoreDateTime` y no el del panel: aquí la hora no sigue la
    // preferencia de 12/24 h de la persona (QUI-1553).
    const text = formatStoreDateTime(value, timezone);
    return text.replace(/^(\d{2}\/\d{2}\/)\d{2}(\d{2})/, '$1$2') || '—';
  }

  formatChannel(channel: string | undefined): string {
    if (!channel) return 'N/A';
    const channelMap: Record<string, string> = {
      pos: 'POS',
      ecommerce: 'Online',
      agent: 'IA',
      whatsapp: 'WhatsApp',
      marketplace: 'Marketplace',
    };
    return (
      channelMap[channel] || channel.charAt(0).toUpperCase() + channel.slice(1)
    );
  }

  getChannelIcon(channel: string | undefined): string | undefined {
    if (!channel) return undefined;
    const iconMap: Record<string, string> = {
      pos: 'monitor',
      ecommerce: 'shopping-cart',
      agent: 'cpu',
      whatsapp: 'message-circle',
      marketplace: 'shopping-bag',
    };
    return iconMap[channel] || 'globe';
  }

  getChannelVariant(
    channel: string | undefined,
  ): 'primary' | 'warning' | 'danger' | 'success' | 'default' | undefined {
    if (!channel) return undefined;
    const variantMap: Record<
      string,
      'primary' | 'warning' | 'danger' | 'success' | 'default'
    > = {
      pos: 'primary',
      ecommerce: 'success',
      agent: 'warning',
      whatsapp: 'success',
      marketplace: 'warning',
    };
    return variantMap[channel] || 'default';
  }

  // Math utility for template
  readonly totalPages = computed(() =>
    Math.ceil(this.totalItems() / (this._filters.limit || 10)),
  );
}

import { UnsavedWorkService } from '../../../../../core/app-update/unsaved-work.service';
import { Injectable, inject, signal, computed, DestroyRef } from '@angular/core';
import type {
  FirePreview,
  FireItemExclusion,
} from '../../restaurant-ops/kds/interfaces';
import { industriesSupportIngredients } from '../../../../../shared/constants/industry-modules.constant';
import type { InsufficientStockItem } from '../../../../../core/utils/parse-api-error';
import { HttpClient } from '@angular/common/http';
import { Observable, of, throwError } from 'rxjs';
import { catchError, map, switchMap, timeout } from 'rxjs/operators';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';
import { environment } from '../../../../../../environments/environment';
import { selectStoreSettings } from '../../../../../core/store/auth/auth.selectors';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { TablesService } from '../../restaurant-ops/tables/services/tables.service';
import { MenusService } from '../../restaurant-ops/menus/services/menus.service';
import { PosPaymentService } from './pos-payment.service';
import type { CartState } from '../models/cart.model';
import { tableTitleOf } from '../components/pos-table-picker.util';
import type { MenuFull } from '../../restaurant-ops/menus/interfaces';
import type {
  Table,
  TableStatus,
  TableSession,
  OpenTableSessionDto,
  AddItemsToTableSessionDto,
  TableSessionAddItem,
  SplitByItemsDto,
  SplitByAmountDto,
  SplitResult,
  SplitMode,
  SplitPreviewDto,
} from '../../restaurant-ops/tables/interfaces';

interface FireOrderItemsResponse {
  kitchen_ticket_id: number;
  /** One ticket per KDS station; primary first. */
  kitchen_ticket_ids?: number[];
  order_id: number;
  fired_item_ids: number[];
  skipped_item_ids: number[];
  cogs_total: string | number;
  consumed_line_count: number;
  /**
   * Presente cuando `allow_negative_stock` / `allow_ingredient_overuse`
   * dejaron pasar la operación con faltantes: no bloqueó, pero el
   * inventario quedó en negativo. Plan no-overselling-stock-guard-plan.md
   * paso 9 — el POS lo muestra como toast de advertencia.
   */
  stock_warnings?: InsufficientStockItem[];
}

/**
 * QUI-787 — nota libre por línea capturada en el POS, propagada al KDS via
 * `kitchen-fire.dto.ItemNoteDto`. Re-declarada acá (mismo shape) para evitar
 * importar tipos del backend en el bundle del frontend.
 */
export interface PosFireItemNote {
  order_item_id: number;
  notes: string;
}

/**
 * Borrador de mostrador ya persistido, releído de `GET /store/orders/:id`
 * (subconjunto que consume el flujo de envío a cocina). `product_type` se
 * aplana desde la relación `products` para que los llamadores filtren los
 * `prepared` sin conocer la forma del include.
 */
/** QUI-1484 — cómo terminó el envío a cocina que hizo el servidor al guardar la orden. */
type KitchenAutoFireOutcome =
  | { status: 'sent'; result: FireOrderItemsResponse }
  | { status: 'nothing' }
  | { status: 'failed' };

export interface CounterOrderResult {
  /** Presente si el servidor se encargó de enviarla: la pantalla no la envía otra vez. */
  kitchen_auto_fire?: KitchenAutoFireOutcome;
  id: number;
  order_number?: string;
  state?: string;
  subtotal_amount?: number | string;
  tax_amount?: number | string;
  grand_total?: number | string;
  customer_alias?: string | null;
  order_items: Array<{
    id: number;
    product_id: number | null;
    product_variant_id?: number | null;
    product_name: string;
    quantity: number;
    product_type: string | null;
  }>;
}

export interface OpenTableSessionResult {
  previous_table_status: TableStatus;
  session: TableSession;
  order: {
    id: number;
    state: string;
    grand_total: number | string;
    subtotal_amount?: number | string;
    tax_amount?: number | string;
    order_items?: Array<{
      id: number;
      product_id: number | null;
      product_name: string;
      quantity: number;
      unit_price: number | string;
      total_price: number | string;
    }>;
  };
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

export interface ActiveMenuSection {
  id: number;
  name: string;
  sort_order: number;
  product_ids: number[];
  is_active_window: boolean;
}

interface ActiveMenuSnapshot {
  menu: MenuFull | null;
  sections: ActiveMenuSection[];
  loaded: boolean;
  loadedAt: number | null;
}

const ACTIVE_MENU_TTL_MS = 60_000;
/** Espera máxima al leer las mesas para comprobar una. */
export const TABLE_CHECK_MS = 8_000;

/**
 * PosRestaurantIntegrationService (Restaurant Suite — Fase H)
 *
 * Thin seam that lets the existing retail POS delegate to the new
 * restaurant modules (kitchen-fire, tables, menus) WITHOUT forking
 * the POS or breaking retail tenants. All restaurant-specific UI
 * (fire / open table / split) is gated on the `isRestaurantMode`
 * computed signal so the buttons are simply absent for stores
 * without the `restaurant` industry.
 *
 * The service also exposes an `activeMenu` signal used by the POS
 * product picker to group products by active menu sections within
 * their availability windows. A short TTL (60s) avoids hammering
 * the backend on every product reload while still picking up menu
 * edits within a minute.
 *
 * ── Frontera mesas/cocina (paso 10 plan POS-stitch, 2026-09-18) ──
 * Este servicio es el ÚNICO puente vivo restaurante↔POS: todo lo que el
 * POS necesita de cocina/mesas (fire, preview, open/add-items/close/split
 * de table-sessions, menú activo) pasa por acá. Consumidores verificados
 * dentro de `pos/`: `pos.component`, `pos-product-selection`,
 * `pos-checkout-shell`, `pos-consumo-step`, `pos-open-table-modal`,
 * `pos-split-bill-modal`.
 * FUERA de alcance del rediseño: el KDS (pantallas de cocina) y las
 * superficies de mesas viven fuera de `pos/` y NO se tocan; el POS solo
 * dispara acciones contra ellos vía este puente y nunca renderiza sus
 * superficies. No agregar un segundo puente: extender este servicio.
 */
@Injectable({ providedIn: 'root' })
export class PosRestaurantIntegrationService {
  private readonly http = inject(HttpClient);
  private readonly store = inject(Store);
  private readonly destroyRef = inject(DestroyRef);
  private readonly menusService = inject(MenusService);
  private readonly posPayment = inject(PosPaymentService);
  // T10 A2: el predicado de industria delega en el canónico de AuthFacade.
  // El facade cubre la cascada completa (settings → login → []) y la ventana
  // de arranque (storeSettings$ null mientras el store hidrata) que el signal
  // privado anterior NO cubría. Una sola fuente de verdad de la industria
  // en todo el frontend; el próximo que llegue a copiar el predicado debe
  // leer este comentario antes.
  private readonly auth = inject(AuthFacade);

  private readonly apiUrl = environment.apiUrl;

  /** `true` only when the active store is tagged with the `restaurant` industry. */
  readonly isRestaurantMode = computed(() => this.auth.isRestaurant());
  /**
   * Fase 0: ingredient capacity flag for the same store industries. Today
   * identical to `isRestaurantMode`, but routed through the shared resolver
   * so future industries can opt in without touching call sites.
   */
  readonly storeSupportsIngredients = computed(() =>
    industriesSupportIngredients(this.auth.storeIndustries()),
  );

  /** Active menu snapshot used by the POS product picker to group items. */
  readonly activeMenu = signal<ActiveMenuSnapshot>({
    menu: null,
    sections: [],
    loaded: false,
    loadedAt: null,
  });

  /**
   * Currently open table session for this POS operator, if any. When set,
   * the cart binds to `session.order_id` (draft order) and Fire/Split
   * buttons become available. Cleared by closeTableSession().
   */
  readonly currentTableSession = signal<TableSession | null>(null);

  /** Convenience computed: true when a table session is open and active. */
  readonly hasOpenTableSession = computed(
    () => this.currentTableSession() != null,
  );

  /**
   * QUI-535 — suelta la sesión de mesa cacheada sin llamar al backend.
   *
   * Se usa cuando la sesión YA quedó cerrada del lado del servidor (el cobro POS
   * la cierra dentro de su transacción): una venta cobrada cierra el ciclo de la
   * mesa, y ningún residuo de la venta anterior puede preseleccionar mesa en la
   * siguiente. `currentTableSession` refleja únicamente sesiones realmente
   * abiertas. También resetea el guard anti-doble-fire, porque el carrito de la
   * venta siguiente arranca limpio.
   *
   * Distinto de {@link closeTableSession}, que sí hace el `POST` de cierre.
   */
  clearTableSession(): void {
    this.currentTableSession.set(null);
    this.resetPreparedFired();
  }

  /** QUI-1332 — mesa que el POS tiene abierta, solo para cruzar una recarga por versión nueva. */
  private static readonly TABLE_STASH_KEY = 'vendix_pos_table_before_update';
  private static readonly TABLE_STASH_TTL_MS = 3 * 60 * 1000;

  private preserveTableSession(): string | null {
    const session = this.currentTableSession();
    if (!session) return null;
    try {
      sessionStorage.setItem(
        PosRestaurantIntegrationService.TABLE_STASH_KEY,
        JSON.stringify({ session, savedAt: Date.now() }),
      );
      return null;
    } catch {
      return 'la mesa que tienes abierta en el POS';
    }
  }

  private discardTableStash(): void {
    try {
      sessionStorage.removeItem(PosRestaurantIntegrationService.TABLE_STASH_KEY);
    } catch {
      // Sin almacenamiento tampoco hay copia.
    }
  }

  private restoreTableSession(): void {
    try {
      const raw = sessionStorage.getItem(PosRestaurantIntegrationService.TABLE_STASH_KEY);
      sessionStorage.removeItem(PosRestaurantIntegrationService.TABLE_STASH_KEY);
      const stash = JSON.parse(raw ?? 'null');
      if (stash?.session && Date.now() - stash.savedAt <= PosRestaurantIntegrationService.TABLE_STASH_TTL_MS) {
        this.currentTableSession.set(stash.session);
      }
    } catch {
      // Sin almacenamiento o dañado: se vuelve a elegir la mesa.
    }
  }

  constructor() {
    this.restoreTableSession();
    this.destroyRef.onDestroy(
      inject(UnsavedWorkService).register({
        hasWork: () => this.currentTableSession() !== null,
        preserve: () => this.preserveTableSession(),
        discard: () => this.discardTableStash(),
      }),
    );
    // T10 A2: la suscripcion a `selectStoreSettings` YA NO alimenta un
    // signal privado — el predicado viene del facade. La suscripcion
    // queda para el efecto secundario de refrescar/limpiar `activeMenu`
    // cuando cambia la industria. Se ve huerfana (sin asignacion), pero
    // NO la borres: romperias el menu activo del POS sin que el
    // typecheck se queje. El switch por industria depende de este trigger.
    this.store
      .select(selectStoreSettings)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.isRestaurantMode()) {
          this.refreshActiveMenu();
        } else {
          this.activeMenu.set({
            menu: null,
            sections: [],
            loaded: true,
            loadedAt: Date.now(),
          });
        }
      });
  }

  // ─── Kitchen fire ─────────────────────────────────────────────────

  /**
   * Fire a list of order_items to the kitchen. The backend (Phase D) consumes
   * the recipe stock + emits the COGS auto-entry; the kitchen ticket is
   * returned so the POS can refresh the UI.
   */
  /**
   * QUI-655 — previsualiza el envio para el modal de confirmacion del POS.
   *
   * El POS es el SEGUNDO camino de envio a cocina (el primero es el detalle de
   * mesa) y el ticket pide el modal en AMBOS: sin esto, un envio hecho desde el
   * POS consume la receta completa sin darle al cajero la chance de excluir.
   */
  previewFire(
    orderId: number,
    orderItemIds: number[],
  ): Observable<FirePreview> {
    return this.http
      .post<ApiResponse<FirePreview>>(
        `${this.apiUrl}/store/kitchen-fire/preview`,
        { order_id: orderId, order_item_ids: orderItemIds },
      )
      .pipe(
        map((res) => res.data),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo leer las recetas')),
        ),
      );
  }

  fireOrderItems(
    orderId: number,
    orderItemIds: number[],
    notes?: string,
    /** QUI-655 — exclusiones confirmadas en el modal. Ausente = todo marcado. */
    exclusions?: FireItemExclusion[],
    /**
     * QUI-787 — notas por línea confirmadas en el modal de cocina
     * (`KitchenConfirmModalComponent.onConfirm` ya emite este shape). Viaja
     * al backend en `FireOrderItemsDto.item_notes` y de ahí a
     * `kitchen_ticket_items.notes`. Ausente = no se envía el campo.
     */
    itemNotes?: PosFireItemNote[],
  ): Observable<FireOrderItemsResponse> {
    return this.http
      .post<ApiResponse<FireOrderItemsResponse>>(
        `${this.apiUrl}/store/kitchen-fire`,
        {
          order_id: orderId,
          order_item_ids: orderItemIds,
          notes,
          ...(exclusions && exclusions.length > 0 && { exclusions }),
          ...(itemNotes && itemNotes.length > 0 && { item_notes: itemNotes }),
        },
      )
      .pipe(
        map((res) => res.data),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo enviar a cocina')),
        ),
      );
  }

  /**
   * Anti-doble-fire guard. Tracks whether the KDS has already been triggered
   * for the current cart session (Create / Cobrar / Envío all share this flag
   * to avoid double-discounting the same `prepared` order_items). The flag is
   * reset by the POS component on clearCart / newSale.
   */
  private readonly _preparedFired = signal(false);
  readonly preparedFiredForCurrentCart = this._preparedFired.asReadonly();
  markPreparedFired(): void {
    this._preparedFired.set(true);
  }
  resetPreparedFired(): void {
    this._preparedFired.set(false);
  }

  /**
   * Fire `prepared` order_items to the kitchen in a single, idempotent call.
   * Returns `null` (no-op) when:
   *  - the store is not a `restaurant` industry tenant, OR
   *  - the caller passed an empty `orderItemIds` list, OR
   *  - the cart session has already fired (anti-double-fire).
   *
   * Safe to call multiple times for the same `orderId`/`orderItemIds`: the
   * backend `inventory_consumed_at_fire` guard (kitchen-fire.service.ts)
   * returns the `skipped_item_ids` and never double-discounts.
   *
   * Failures are **swallowed**: the order/payment has already been persisted
   * upstream (Create / Cobrar / Envío) so we do not roll back the sale. The
   * operator sees a toast and can re-fire manually.
   */
  maybeFireKitchen(
    orderId: number,
    orderItemIds: number[],
    notes?: string,
    /** QUI-787 — notas por línea, ver `fireOrderItems`. */
    itemNotes?: PosFireItemNote[],
  ): Observable<FireOrderItemsResponse | null> {
    if (!this.isRestaurantMode() || !orderItemIds?.length) {
      return of(null);
    }
    if (this._preparedFired()) {
      return of(null);
    }
    this._preparedFired.set(true);
    return this.fireOrderItems(orderId, orderItemIds, notes, undefined, itemNotes).pipe(
      catchError((err) => {
        // Roll the guard back so the operator can retry from the UI.
        this._preparedFired.set(false);
        return throwError(() => err);
      }),
    );
  }

  /**
   * Envía a cocina la orden de mostrador recién guardada. Si el servidor ya lo hizo
   * al guardarla (QUI-1484), devuelve ese resultado sin pedirlo otra vez.
   */
  fireCounterOrder(
    order: CounterOrderResult,
    orderItemIds: number[],
  ): Observable<FireOrderItemsResponse | null> {
    const auto = order.kitchen_auto_fire;
    if (!auto) return this.maybeFireKitchen(order.id, orderItemIds);
    if (auto.status === 'failed') {
      return throwError(() => new Error('El servidor no pudo enviar la orden a cocina'));
    }
    this._preparedFired.set(true);
    return of(auto.status === 'sent' ? auto.result : null);
  }

  /**
   * Create a draft counter (table-less) order so its `prepared` items can be
   * fired to the kitchen without opening a table. Used for mostrador / para
   * llevar flows where there is no `table_session`.
   *
   * P0-3 (auditoría impuestos por producto) — el borrador viaja por el MISMO
   * carril que «Guardar borrador» (`POST /store/payments/pos` con
   * `is_draft=true`, vía `PosPaymentService.saveDraft`). Ese carril resuelve
   * en servidor el impuesto de catálogo de cada línea (`buildPosOrderItem`:
   * `tax_amount_item`, `order_item_taxes` por tasa, cabecera = Σ líneas) y
   * cae al precio de catálogo salvo edición real del cajero. El carril
   * anterior (`POST /store/orders`) mandaba `subtotal` con el impuesto
   * incluido, `total_amount = subtotal` y ninguna línea de impuesto: la orden
   * nacía con impuesto 0 y sin desglose (INC 8 % incluido sobre 18.500 debía
   * dar 1.370,37 y daba 0), y el cobro posterior heredaba ese cero.
   *
   * El borrador por este carril no reserva stock ni emite eventos (igual que
   * cualquier borrador POS, ver E.2 de CP-pos-order-flows-remediation); el
   * consumo de insumos de los `prepared` ocurre al disparar a cocina. La
   * respuesta del borrador no trae `order_items`, así que se relee la orden
   * para obtener los ids que consume `fireOrderItems`.
   *
   * Errores: se emiten como `string` (mismo contrato que antes) para que los
   * llamadores los pinten en el toast sin cambios.
   */
  createCounterDraftOrder(
    cartState: CartState,
    customerAlias?: string,
  ): Observable<CounterOrderResult> {
    const fallback = 'No se pudo crear la orden de mostrador';
    return this.posPayment
      .saveDraft(cartState, 'current_user', customerAlias)
      .pipe(
        switchMap((res: any) => {
          const orderId = Number(res?.order?.id);
          if (!Number.isFinite(orderId) || orderId <= 0) {
            return throwError(() => fallback);
          }
          return this.http
            .get<ApiResponse<any>>(`${this.apiUrl}/store/orders/${orderId}`)
            .pipe(
              map((r) => ({
                ...this.toCounterOrderResult(orderId, r?.data),
                ...(res.kitchen_auto_fire && { kitchen_auto_fire: res.kitchen_auto_fire }),
              })),
            );
        }),
        catchError((err) =>
          throwError(() =>
            typeof err === 'string'
              ? err
              : err instanceof Error && err.message
                ? err.message
                : this.toMessage(err, fallback),
          ),
        ),
      );
  }

  private toCounterOrderResult(orderId: number, order: any): CounterOrderResult {
    return {
      id: Number(order?.id ?? orderId),
      order_number: order?.order_number,
      state: order?.state,
      subtotal_amount: order?.subtotal_amount,
      tax_amount: order?.tax_amount,
      grand_total: order?.grand_total,
      customer_alias: order?.customer_alias,
      order_items: (order?.order_items ?? []).map((it: any) => ({
        id: Number(it.id),
        product_id: it.product_id ?? null,
        product_variant_id: it.product_variant_id ?? null,
        product_name: it.product_name,
        quantity: Number(it.quantity),
        product_type:
          it.products?.product_type ?? it.product?.product_type ?? it.product_type ?? null,
      })),
    };
  }

  // ─── Tables / open checks ────────────────────────────────────────

  /** List tables for the floor map picker (used by the "Open Table" modal); with an id, only that one. */
  listTables(tableId?: number): Observable<Table[]> {
    return this.http
      .get<ApiResponse<Table[]>>(
        `${this.apiUrl}/store/tables/floor-map`,
        tableId === undefined ? {} : { params: { table_ids: tableId } },
      )
      .pipe(
        map((res) => res.data ?? []),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo cargar el mapa de mesas')),
        ),
      );
  }

  /**
   * Justo antes de cobrar en una mesa: el servidor carga la venta a la cuenta
   * que esté abierta allí, así que si hay una no se cobra. Puede ser de otra
   * persona o la que dejó abierta un pago digital rechazado de esta misma venta:
   * por eso el mensaje manda a revisarla, no a cambiar de mesa. Falla con
   * un `Error` cuyo mensaje se le muestra al cajero; tampoco cobra a ciegas si
   * no se pudo comprobar. `ownOrderId`: la orden que se está cobrando.
   */
  ensureTableIsFree(tableId: number, ownOrderId: number | null): Observable<void> {
    return this.listTables(tableId).pipe(
      timeout(TABLE_CHECK_MS),
      catchError(() =>
        throwError(() => new Error('No pudimos comprobar que la mesa siga libre. No se cobró nada: inténtalo otra vez.')),
      ),
      map((tables) => {
        const table = tables.find((row) => row.id === tableId);
        const account = table?.active_session;
        if (!table || !account || account.closed_at) return;
        if (ownOrderId != null && Number(account.order_id) === Number(ownOrderId)) return;
        throw new Error(
          `${tableTitleOf(table.name)} ya tiene una cuenta abierta. No se cobró nada: revísala en Mesas antes de cobrar.`,
        );
      }),
    );
  }

  /**
   * Open a new table session: creates a draft `order` linked to a
   * `table_sessions` row. On success, the resulting session is cached in
   * `currentTableSession` so the Fire/Split buttons can use it.
   */
  openTableSession(
    dto: OpenTableSessionDto,
  ): Observable<OpenTableSessionResult> {
    return this.http
      .post<ApiResponse<OpenTableSessionResult>>(
        `${this.apiUrl}/store/table-sessions`,
        dto,
      )
      .pipe(
        map((res) => {
          const data = res.data;
          const session = (data?.session ?? data) as TableSession;
          this.currentTableSession.set(session);
          return data;
        }),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo abrir la mesa')),
        ),
      );
  }

  /**
   * Append items to the open table session's draft order. The backend
   * creates `order_items` server-side and the returned session reflects
   * the updated order.
   */
  addItemsToTableSession(
    sessionId: number,
    items: TableSessionAddItem[],
  ): Observable<TableSession> {
    const dto: AddItemsToTableSessionDto = { items };
    return this.http
      .post<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/add-items`,
        dto,
      )
      .pipe(
        map((res) => {
          const session = (res.data ?? null) as TableSession | null;
          if (session) this.currentTableSession.set(session);
          return session as TableSession;
        }),
        catchError((err) =>
          throwError(
            () => this.toMessage(err, 'No se pudieron agregar productos a la mesa'),
          ),
        ),
      );
  }

  /** Close the active table session (does NOT close the order; use split or pay). */
  closeTableSession(sessionId: number): Observable<TableSession> {
    return this.http
      .post<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}/close`,
        {},
      )
      .pipe(
        map((res) => {
          const session = (res.data ?? null) as TableSession | null;
          if (this.currentTableSession()?.id === sessionId) {
            this.currentTableSession.set(null);
          }
          return session as TableSession;
        }),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo cerrar la mesa')),
        ),
      );
  }

  /**
   * Refresh the current table session from the backend (useful after
   * fire/split to pull the latest order_items + their ids).
   */
  refreshTableSession(sessionId: number): Observable<TableSession> {
    return this.http
      .get<ApiResponse<TableSession>>(
        `${this.apiUrl}/store/table-sessions/${sessionId}`,
      )
      .pipe(
        map((res) => {
          const session = (res.data ?? null) as TableSession | null;
          if (session) this.currentTableSession.set(session);
          return session as TableSession;
        }),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo refrescar la mesa')),
        ),
      );
  }

  private readonly financialTables = inject(TablesService);

  getFinancialSplit(orderId: number): Observable<SplitResult | null> {
    return this.financialTables.getFinancialSplit(orderId);
  }

  previewFinancialSplit(orderId: number, dto: SplitPreviewDto): Observable<SplitResult> {
    return this.financialTables.previewFinancialSplit(orderId, dto);
  }

  // ─── Split order (financial) ──────────────────────────────────────

  splitByItems(orderId: number, dto: SplitByItemsDto): Observable<SplitResult> {
    return this.http
      .post<ApiResponse<SplitResult>>(
        `${this.apiUrl}/store/orders/${orderId}/split-by-items`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo dividir por ítems')),
        ),
      );
  }

  splitByAmount(
    orderId: number,
    mode: SplitMode,
    nSplits: number,
    amounts?: number[],
    context: Pick<SplitByAmountDto, 'source_version' | 'idempotency_key' | 'accounts'> = {},
  ): Observable<SplitResult> {
    const dto: SplitByAmountDto = { mode, n_splits: nSplits, amounts, ...context };
    return this.http
      .post<ApiResponse<SplitResult>>(
        `${this.apiUrl}/store/orders/${orderId}/split-by-amount`,
        dto,
      )
      .pipe(
        map((res) => res.data),
        catchError((err) =>
          throwError(() => this.toMessage(err, 'No se pudo dividir por monto')),
        ),
      );
  }

  // ─── Active menu grouping (POS product picker) ────────────────────

  /**
   * Refresh the cached active menu. Skips the call when restaurant mode
   * is off. The POS product picker calls this once on boot and then
   * relies on the TTL until something explicitly invalidates it.
   */
  refreshActiveMenu(force = false): void {
    if (!this.isRestaurantMode()) return;

    const cached = this.activeMenu();
    const fresh =
      cached.loaded &&
      cached.loadedAt != null &&
      Date.now() - cached.loadedAt < ACTIVE_MENU_TTL_MS;
    if (fresh && !force) return;

    this.menusService
      .listPaginated({ is_active: true, page: 1, limit: 50 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const first = res?.data?.[0];
          if (!first) {
            this.activeMenu.set({
              menu: null,
              sections: [],
              loaded: true,
              loadedAt: Date.now(),
            });
            return;
          }
          this.menusService
            .getFull(first.id)
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe({
              next: (full) => this.applyActiveMenu(full),
              error: () => this.clearActiveMenu(),
            });
        },
        error: () => this.clearActiveMenu(),
      });
  }

  private applyActiveMenu(full: MenuFull): void {
    const now = new Date();
    const dow = now.getDay();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const sections: ActiveMenuSection[] = (full.sections ?? []).map((s) => {
      const wins: Array<{
        day_of_week: number;
        start_time: string;
        end_time: string;
      }> = (s as any).availability_windows ?? [];
      const inWindow =
        wins.length === 0
          ? true
          : wins.some((w) => {
              if (w.day_of_week !== dow) return false;
              const start = toMinutes(w.start_time);
              const end = toMinutes(w.end_time);
              return minutes >= start && minutes <= end;
            });
      return {
        id: s.id,
        name: s.name,
        sort_order: s.sort_order ?? 0,
        product_ids: (s.items ?? []).map((i: any) => Number(i.product_id)),
        is_active_window: inWindow,
      };
    });
    this.activeMenu.set({
      menu: full,
      sections,
      loaded: true,
      loadedAt: Date.now(),
    });
  }

  private clearActiveMenu(): void {
    this.activeMenu.set({
      menu: null,
      sections: [],
      loaded: true,
      loadedAt: Date.now(),
    });
  }

  /**
   * Resolve the section a product belongs to (first active section, then
   * first inactive). Returns `null` when the product is not in the active
   * menu — the POS product picker then keeps the default category grouping.
   */
  resolveSectionForProduct(productId: number): ActiveMenuSection | null {
    const numericId = Number(productId);
    if (!Number.isFinite(numericId)) return null;
    const sections = this.activeMenu().sections;
    const active = sections.find(
      (s) => s.is_active_window && s.product_ids.includes(numericId),
    );
    if (active) return active;
    const any = sections.find((s) => s.product_ids.includes(numericId));
    return any ?? null;
  }

  private toMessage(error: any, fallback: string): string {
    const apiMessage = error?.error?.message;
    if (typeof apiMessage === 'string') return apiMessage;
    if (Array.isArray(apiMessage) && apiMessage.length)
      return apiMessage.join(', ');
    if (error?.status === 403) return 'No tienes permisos suficientes';
    if (error?.status === 404) return 'Recurso no encontrado';
    if (typeof error?.status === 'number' && error.status >= 500)
      return 'Error del servidor. Inténtalo más tarde';
    return fallback;
  }
}

function toMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

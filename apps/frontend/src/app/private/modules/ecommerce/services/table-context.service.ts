import {
  Injectable,
  PLATFORM_ID,
  computed,
  inject,
  signal,
} from '@angular/core';
import {
  HttpClient,
  HttpErrorResponse,
  HttpHeaders,
  HttpParams,
} from '@angular/common/http';
import { isPlatformBrowser } from '@angular/common';
import {
  EMPTY,
  Observable,
  catchError,
  defer,
  filter,
  finalize,
  firstValueFrom,
  map,
  tap,
  throwError,
} from 'rxjs';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { environment } from '../../../../../environments/environment';
import { MesaUrlStrategy } from '../../../../core/routing/mesa-url.strategy';
import { QrScanBehavior } from '../../../../core/models/store-settings.interface';
import { ImageSizes } from '../../../../shared/utils/image-sizes.util';

/**
 * Shape persisted to localStorage `vendix_table_context` (memory of the last
 * table, only read when the SAME table's link is opened again) and, per tab, to
 * sessionStorage `vendix_table_visit` (to reload the visit in progress). Neither
 * activates mesa mode by itself: only `?mesa=` in the address does.
 *
 * `deviceUuid` is intentionally NOT persisted to localStorage — it lives in
 * `sessionStorage` only. Two tabs on the same device must have distinct
 * device ids (one tab = one diner device), and localStorage is shared across
 * tabs.
 */
interface PersistedTableContext {
  token: string;
  name: string;
  behavior: QrScanBehavior;
  autoFire: boolean;
  sessionId: number | null;
  storeId: number | null;
  /**
   * Diner identity decision, remembered per-device (Step 5 — welcome wizard)
   * so a re-scan of the same QR does not re-prompt. `allow_anonymous` /
   * `anonymous_default` are intentionally NOT persisted — they always come
   * fresh from `resolve()`.
   */
  identityChosen: boolean;
  chosenCustomer: TableIdentityCustomer | null;
}

/** Visitas de mesa abiertas en esta pestaña; `context` es la que sigue viva. */
interface TabVisits {
  ids: string[];
  context: PersistedTableContext | null;
}

/**
 * Identity assigned to the active table session. `null` = the session has no
 * diner identity yet. Shared by `resolve` (`customer`), the `identityChosen`
 * state, and the `identify` result.
 */
export interface TableIdentityCustomer {
  id: number;
  name: string;
}

/** Identity mode the diner picks in the welcome wizard (Step 5). */
export type TableIdentifyMode = 'anonymous' | 'guest' | 'authenticated';

/** Guest details captured when the diner chooses the `guest` identity mode. */
export interface TableGuestIdentity {
  first_name: string;
  last_name?: string;
  email?: string;
  phone?: string;
  document_type?: string;
  document_number?: string;
}

/** Result of `POST /api/ecommerce/tables/:token/identify` (inside `data`). */
export interface TableIdentifyResult {
  ok: boolean;
  customer: TableIdentityCustomer | null;
  session_id: number | null;
}

interface TableIdentifyResponse {
  success: boolean;
  data: TableIdentifyResult;
}

/**
 * Response from `GET /api/ecommerce/tables/resolve?token=...`.
 *
 * `enable_table_checkout` is the per-store flag from
 * `store_settings.restaurant.enable_table_checkout` (gate for the diner
 * self-checkout C2 flow). When `false`, the diner cannot call `payTable`.
 *
 * `allow_anonymous` / `anonymous_default` drive the welcome wizard (Step 5):
 * whether the store permits an anonymous diner identity and whether anonymous
 * is the default choice. `customer` is the identity already attached to the
 * active session (if any) — when present, the wizard is skipped.
 */
interface ResolveTableResponse {
  success: boolean;
  data: {
    store_id: number;
    table: { id: number; name: string };
    behavior: QrScanBehavior;
    auto_fire: boolean;
    session_id?: number | null;
    enable_table_checkout?: boolean;
    allow_anonymous: boolean;
    anonymous_default: boolean;
    customer: TableIdentityCustomer | null;
    /**
     * HIGH-6 — el servidor confirma que la sesión que este dispositivo creía
     * tener sigue abierta pero en OTRA mesa (hubo cambio de mesa). Sólo llega
     * cuando el cliente mandó `session_id` en el query de `resolve`.
     */
    session_moved?: boolean;
    /** Recarga (`resume`): la cuenta de esta visita ya no está abierta. */
    session_closed?: boolean;
  };
}

/**
 * Diner-facing payment method view. Mirrors backend `store_payment_methods`
 * joined with `system_payment_methods.type`. Returned by the public
 * `/ecommerce/tables/{token}/payment-methods` endpoint (C2).
 *
 * BLOCKER (D1): this endpoint is NOT yet exposed by the backend. D2/D3
 * components should NOT call `loadPaymentMethods` until C2 lands the route.
 * The method here exists so D3 wiring stays compile-clean.
 */
export interface PaymentMethodView {
  id: number;
  type: 'cash' | 'bank_transfer' | 'wompi' | 'wallet' | string;
  name: string;
  /** QUI-1519 — se avisa con el comprobante; el efectivo solo pide que lo cobren. */
  requires_receipt?: boolean;
}

export function methodNeedsReceipt(method: Pick<PaymentMethodView, 'type' | 'requires_receipt'>): boolean {
  return method.requires_receipt ?? method.type !== 'cash';
}

/** Pago del comensal que caja aún no confirma. */
export interface DinerPendingPayment {
  payment_id: number;
  amount: number;
  method_type: string;
  has_receipt: boolean;
  /** QUI-1488 — caja ya lo confirmó; falta que llegue al banco. */
  awaiting_bank?: boolean;
  /** QUI-1488 — caja marcó que no llegó al banco. */
  bank_rejected?: boolean;
  store_payment_method_id?: number | null;
  method_name?: string | null;
  reference?: string | null;
  /** QUI-1519 — lo avisó el comensal y caja no lo ha registrado: se corrige o se retira. */
  editable?: boolean;
}

/**
 * Snapshot of the most recent `payment.pending` SSE event for this table.
 * Used by the banner to flip to "Pago pendiente" without a refetch.
 */
export interface PaymentTablePendingView {
  payment_id: number;
  amount: number;
  method: string;
  state: 'pending';
}

/**
 * Snapshot of the most recent `payment.confirmed` SSE event for this table.
 * Used by the banner to flip to "Pago confirmado" without a refetch.
 */
export interface PaymentTableConfirmedView {
  payment_id: number;
  amount: number;
  method: string;
  state: 'succeeded' | 'captured';
}

/**
 * Result of `POST /ecommerce/tables/{token}/pay`. Mirrors backend
 * `PayTableResult` in `ecommerce-tables.service.ts` (L96-111).
 *
 * - `cash` / `bank_transfer` → only `{ payment_id, state: 'pending' }`.
 * - `wompi` → adds `next: 'wompi_widget'` + the `wompi_data` payload the
 *   storefront renders into the Wompi Widget.
 */
export interface PayTableResult {
  payment_id: number;
  state: string;
  next?: 'wompi_widget';
  wompi_data?: {
    public_key: string;
    currency: string;
    amount_in_cents: number;
    reference: string;
    signature_integrity: string;
    redirect_url: string;
    acceptance_token: string;
    accept_personal_auth: string;
    customer_email: string;
  };
}

/**
 * Payload of a `comensal_joined` / `comensal_left` SSE event. The backend
 * reports the running `active_devices` count so the banner can render
 * "3 dispositivos en la mesa".
 */
export interface DinerJoinEvent {
  device_id: string;
  active_devices: number;
  timestamp: number;
}

/**
 * Payload for `POST /api/ecommerce/tables/{token}/pay`.
 * Mirrors backend `PayTableDto` in `dto/pay-table.dto.ts` (L33-52).
 */
export interface PayTableRequestPayload {
  store_payment_method_id: number;
  amount?: number;
  payment_reference?: string;
  tip_amount?: number;
  /** QUI-1519 — repetir el mismo envío no crea otro aviso. */
  idempotency_key?: string;
}

/**
 * Body for `POST /api/ecommerce/tables/:token/order`.
 */
export interface TableOrderItem {
  product_id: number;
  quantity: number;
  product_variant_id?: number;
  price_tier_id?: number;
  /** Adiciones elegidas: solo ids; el servidor las valida y pone el precio. */
  option_ids?: number[];
  notes?: string;
}

/**
 * Response from `POST /api/ecommerce/tables/:token/order`.
 */
interface AddTableOrderResponse {
  success: boolean;
  data: {
    session_id: number;
    order_id: number;
    added: number;
    fired: boolean;
  };
}

/**
 * A single line in the diner-facing table bill.
 */
export interface TableBillItem {
  name: string;
  quantity: number;
  unit_price: number;
  total: number;
  /** Precio con impuesto incluido (lo que ve el comensal). */
  unit_price_gross?: number;
  line_total_gross?: number;
  /** Adiciones elegidas, ya listas para mostrar debajo del producto. */
  addons?: string[];
  /** Línea cancelada (soft cancel): se excluye del Subtotal mostrado. */
  cancelled_at?: string | null;
  /**
   * Product image URL, surfaced by the diner bill so the "Mi cuenta" panel can
   * render a thumbnail per line. Optional — use as-is (never sign/transform;
   * same contract as the catalog). Null/undefined → placeholder icon.
   */
  image_url?: string | null;
  image_url_sizes?: ImageSizes | null;
  thumbnail_url?: string | null;
  /**
   * C.7 (CP-pos-exclusive-tax-double-charge, ADR-12) — impuesto de la línea
   * completa (no por unidad), aditivo junto a `total` (BASE). Optional:
   * backends viejos sin desplegar el fix no lo mandan.
   */
  tax_amount?: number;
}

/**
 * Shape returned by `GET /api/ecommerce/tables/:token/bill` (inside `data`).
 * This is the diner's read-only view of what has been ordered at the table.
 */
export interface TableBill {
  table: { id: number; name: string };
  session_id: number;
  order_id: number;
  items: TableBillItem[];
  subtotal: number;
  grand_total: number;
  currency: string;
  /** Amount already settled against this bill (backend getBill). Optional. */
  total_paid?: number;
  /** Outstanding balance = grand_total − total_paid (backend getBill). Optional. */
  balance_due?: number;
  /** QUI-1488 — lo que se puede pagar ya: el saldo sin lo que se verifica en el banco. */
  payable_amount?: number;
  /** Aditivo (C.8) — impuesto total de la cuenta. Optional por compatibilidad. */
  tax_amount?: number;
  /**
   * C.7 (ADR-12) — gate fiscal del documento (fail-closed en el backend).
   * Sin esto en `true` el panel no desglosa Subtotal/Impuestos aunque
   * `tax_amount` sea positivo (regla anti-huérfana §5.3).
   */
  prints_vat_breakdown?: boolean;
  /** QUI-1351 — pagos manuales que caja aún no confirma. */
  pending_payments?: DinerPendingPayment[];
  /** Propina sugerida informativa (no se paga por QR). null si no aplica. */
  suggested_tip?: {
    label: string;
    type: 'percentage' | 'fixed';
    value: number;
    amount: number;
    total_with_tip: number;
  } | null;
}

interface TableBillResponse {
  success: boolean;
  data: TableBill;
}

/**
 * Generic ack response for staff-notification actions
 * (`call-waiter`, `request-bill`, `request-split`).
 */
interface TableActionResponse {
  success: boolean;
  data: { ok: boolean };
}

/**
 * Response from `POST /api/ecommerce/tables/:token/guests`.
 */
interface SetGuestsResponse {
  success: boolean;
  data: { session_id: number; guest_count: number };
}

/** Payment preference the diner signals when requesting the bill. */
export type TablePaymentPreference = 'cash' | 'card' | 'split';

/** Split modes supported by `request-split`. */
export type TableSplitMode = 'equal' | 'custom' | 'by_items';

/**
 * Root singleton that captures the QR-table context when a customer
 * arrives via `?mesa=<public_token>`. The address keeps the table while
 * the visit lasts (`MesaUrlStrategy`); without it the storefront is the normal
 * store, whatever the browser remembers.
 *
 * Signals are zoneless-friendly: consumers read them in templates
 * with `@if` / `()()` and Angular's change detection picks them up
 * automatically — no NgZone or markForCheck needed.
 */
@Injectable({ providedIn: 'root' })
export class TableContextService {
  private readonly api_url = `${environment.apiUrl}/ecommerce/tables`;
  private readonly storage_key = 'vendix_table_context';
  private readonly visit_storage_key = 'vendix_table_visit';

  private readonly http = inject(HttpClient);
  private readonly tenant_facade = inject(TenantFacade);
  private readonly mesa_url = inject(MesaUrlStrategy);
  private readonly platform_id = inject(PLATFORM_ID);
  private readonly is_browser = isPlatformBrowser(this.platform_id);

  // ── Signals ──────────────────────────────────────────────────────
  readonly tableToken = signal<string | null>(null);
  readonly tableName = signal<string | null>(null);
  readonly behavior = signal<QrScanBehavior | null>(null);
  readonly autoFire = signal(false);
  readonly sessionId = signal<number | null>(null);
  /** Store the table belongs to — needed by the diner SSE `?store_id=`. */
  readonly storeId = signal<number | null>(null);

  // ── Diner identity (Step 5 — welcome wizard) ────────────────────
  /**
   * True once an identity is settled for this table: either the diner picked
   * one on THIS device (`identify()`), or the resolved session already carries
   * a `customer`. Remembered per-device in localStorage so a re-scan of the
   * same QR does not re-prompt the wizard. Reset on `clear()` / `leaveTable()`
   * (the diner left the table → ask again on the next scan).
   */
  readonly identityChosen = signal(false);
  /** Identity attached to the session (from `resolve`/`identify`), or null. */
  readonly chosenCustomer = signal<TableIdentityCustomer | null>(null);
  /** Store permits an anonymous diner identity (from `resolve` — not persisted). */
  readonly allowAnonymous = signal(false);
  /** Anonymous is the store's default identity (from `resolve` — not persisted). */
  readonly anonymousDefault = signal(false);

  // ── Device identity (D1) ───────────────────────────────────────
  /**
   * Per-tab device identifier. Lives in `sessionStorage`, NOT `localStorage`,
   * so two tabs on the same browser have distinct ids — one tab = one
   * diner device for the shared-bill model (see skill `vendix-restaurant-
   * table-qr` Rule 3: re-scanning re-joins, but a fresh tab is a fresh
   * device so the staff can see how many phones are at the table).
   *
   * The backend will receive this in the join payload (C2/C5) and the
   * store-payment / pay endpoints may use it as the `diner_user_id` fallback
   * when no authenticated user is present.
   */
  private readonly _deviceUuid = signal<string>('');
  readonly deviceUuid = computed(() => this._deviceUuid());
  private readonly device_storage_key = 'vendix_table_device';

  /**
   * Gate for the diner self-checkout flow (C2). Populated by
   * `resolve()` / `setResolveResponse()` from the backend's
   * `enable_table_checkout` flag. When `false`, `payTable` returns
   * 409 from the backend and the storefront should hide the
   * "Pagar desde la mesa" CTA.
   */
  readonly enableTableCheckout = signal(false);

  // ── Diner action / bill state (GAP-5) ───────────────────────────
  readonly bill = signal<TableBill | null>(null);
  readonly loading_bill = signal(false);
  readonly calling_waiter = signal(false);
  readonly requesting_bill = signal(false);

  /**
   * In-flight guard for `addOrder`. While a POST is pending, additional
   * calls short-circuit (no duplicate POST). Belt-and-suspenders alongside
   * the upstream single-dispatch in product-card.onAddToCart (Step 8).
   */
  private readonly addingOrderInFlight = signal(false);
  readonly isAddingOrder = computed(() => this.addingOrderInFlight());

  // ── Payment state (D1 — diner self-checkout C2) ─────────────────
  /** Payment methods the diner can choose from for the table pay flow. */
  private readonly _paymentMethods = signal<PaymentMethodView[]>([]);
  readonly paymentMethods = computed(() => this._paymentMethods());
  readonly loading_payment_methods = signal(false);

  /** Mirrored from the `payment.pending` SSE event. */
  readonly paymentPending = signal<PaymentTablePendingView | null>(null);
  /**
   * QUI-1351 — el pago en espera lo confirma una persona (no la pasarela).
   * `method` trae el tipo o, justo después de pagar, el id del método elegido.
   */
  readonly manualPaymentPending = computed(() => {
    const method = this.paymentPending()?.method;
    if (!method) return false;
    const chosen = this._paymentMethods().find((option) => String(option.id) === method);
    return ['cash', 'bank_transfer', 'card', 'voucher', 'paypal'].includes(chosen?.type ?? method);
  });
  /** QUI-1488 — caja ya confirmó el pago en espera; solo falta que llegue al banco. */
  readonly pendingAwaitsBank = computed(() => {
    const id = this.paymentPending()?.payment_id;
    return (this.bill()?.pending_payments ?? []).some((p) => p.payment_id === id && p.awaiting_bank === true);
  });
  /** QUI-1488 — el pago en espera no llegó al banco: falta otro comprobante u otro método. */
  readonly pendingBankRejected = computed(() => {
    const id = this.paymentPending()?.payment_id;
    return (this.bill()?.pending_payments ?? []).some((p) => p.payment_id === id && p.bank_rejected === true);
  });
  /** QUI-1351 — pagos a los que este comensal (o su mesa) ya envió comprobante. */
  readonly receiptSentFor = signal<ReadonlySet<number>>(new Set());
  /** Mirrored from the `payment.confirmed` SSE event. */
  readonly paymentConfirmed = signal<PaymentTableConfirmedView | null>(null);
  readonly paying_table = signal(false);
  readonly confirming_payment = signal(false);

  /**
   * True once the table session has been CLOSED (settled at the POS or via
   * diner self-checkout). Set from the `session_closed` SSE event
   * (`TableSessionSseService`). Drives the diner "Mesa cerrada / ¡Gracias por
   * tu visita!" farewell. Reset on a fresh `resolve()` and on `clear()`.
   */
  readonly sessionClosed = signal(false);

  /**
   * HIGH-6 — la cuenta de este comensal SE MOVIÓ a otra mesa (traslado o
   * intercambio hecho por el staff desde el POS). Distinta de `sessionClosed`:
   * la cuenta NO se cerró, sólo dejó de vivir en la mesa cuyo QR tiene este
   * dispositivo, así que el mensaje al usuario es otro.
   *
   * Se activa por dos caminos:
   *  - En caliente: evento SSE `session_moved` (`TableSessionSseService`).
   *  - En frío: al recargar, el servidor confirma que la sesión de esta visita
   *    sigue abierta en otra mesa.
   *
   * Mientras esté en `true` el vínculo está MUERTO: `sessionId` es `null`,
   * `bill` está vacío, `hideDineInPurchase()` es `true` y toda mutación del
   * comensal falla en el Observable (ver `movedGuard`). Se limpia en
   * `clear()` / `leaveTable()` y en un `resolve()` sano.
   */
  readonly sessionMoved = signal(false);

  /** Copia única del aviso de cambio de mesa — reutilizada por toast y modal. */
  static readonly SESSION_MOVED_MESSAGE =
    'Tu cuenta se movió a otra mesa. Escanea el QR de tu mesa actual para continuar.';

  /**
   * Reload in progress: the table is already active with what was saved, but the
   * server has not confirmed the account is still this diner's. Meanwhile
   * nothing is read or listened to on its own (it could be another group's).
   */
  readonly resuming = signal(false);

  // ── Live counters (D1 — diner presence SSE) ─────────────────────
  /** Number of active devices on the current table (from `comensal_joined` / `comensal_left`). */
  readonly activeDevicesCount = signal<number>(1);
  /** Last diner-presence event received — drives the "X en la mesa" hint. */
  readonly lastJoinEvent = signal<DinerJoinEvent | null>(null);

  // ── Computed ─────────────────────────────────────────────────────
  readonly isActive = computed(() => this.tableToken() !== null);
  readonly isOpenTab = computed(() => this.behavior() === 'open_tab');
  readonly isRequireStaff = computed(
    () => this.behavior() === 'require_staff',
  );
  readonly isMenuOnly = computed(() => this.behavior() === 'menu_only');
  readonly isMarkOccupied = computed(
    () => this.behavior() === 'mark_occupied',
  );
  /**
   * True when the diner MAY attempt a self-checkout (gate resolved +
   * behavior is one that opens a tab + the table has an active session).
   * `enableTableCheckout` alone is not enough — the table must also be
   * in an `open_tab` flow.
   */
  readonly canCheckout = computed(
    () => this.enableTableCheckout() && this.isOpenTab() && this.sessionId() != null,
  );

  /**
   * True when the storefront should HIDE purchase CTAs (add-to-cart /
   * buy-now / quick-add) because the QR-mode forbids ordering right now.
   *
   * Rules (single source of truth — consumed by all 5 storefront surfaces):
   *  - No active table context (`behavior === null`) → never hide. The
   *    diner is browsing the regular ecommerce catalog.
   *  - `menu_only` → always hide (the QR is a digital menu, no orders).
   *  - `mark_occupied` / `require_staff` → hide UNTIL the staff opens a
   *    session for the table (pre-session state). Once `sessionId` is
   *    set, the diner can order — this flips the same way the SSE
   *    `session_opened` handler will populate `sessionId` once Step 4c
   *    lands.
   *  - `open_tab` → never hide (the whole point of the mode is ordering
   *    straight from the QR).
   */
  readonly hideDineInPurchase = computed<boolean>(() => {
    // HIGH-6 — el vínculo con la mesa está muerto tras un cambio de mesa.
    // Se corta ANTES de mirar el modo: en `open_tab` el modo por sí solo
    // nunca esconde los CTA, y sin esta rama el comensal seguiría pudiendo
    // mandar platos a la cuenta del OTRO grupo que ahora ocupa la mesa.
    if (this.sessionMoved()) return true;
    const mode = this.behavior();
    if (mode === null) return false;
    if (mode === 'menu_only') return true;
    if (mode === 'mark_occupied' || mode === 'require_staff') {
      return this.sessionId() === null;
    }
    return false;
  });

  /** Inverse of `hideDineInPurchase` — exposed for template clarity at the
   *  call site (`@if (canOrderToTab())` reads better than `!hideDineInPurchase()`). */
  readonly canOrderToTab = computed<boolean>(() => !this.hideDineInPurchase());

  constructor() {
    // Lazy init — sessionStorage only exists in the browser.
    if (this.is_browser) {
      this.initDeviceUuid();
    }
  }

  // ── HTTP helpers ─────────────────────────────────────────────────

  /**
   * Returns the active table token or throws. Mirrors `addOrder`'s guard so
   * every diner mutation fails loudly (never silently no-ops) when there is
   * no table context.
   */
  private requireToken(): string {
    const token = this.tableToken();
    if (!token) {
      throw new Error('TableContextService: no active table token');
    }
    return token;
  }

  /**
   * HIGH-6 — cortacircuito para toda llamada del comensal cuando su vínculo
   * murió por un cambio de mesa. Devuelve un Observable en ERROR (no lanza de
   * forma síncrona) a propósito: `getMyBill()` se invoca dentro de un
   * `effect()` del layout y una excepción síncrona ahí sería un error no
   * capturado; el error del Observable, en cambio, cae en los `subscribe({
   * error })` que ya existen en todos los call-sites.
   *
   * Devuelve `null` cuando el vínculo está sano, para que el llamante siga.
   */
  private movedGuard<T>(): Observable<T> | null {
    if (!this.sessionMoved()) return null;
    return throwError(
      () => new Error(TableContextService.SESSION_MOVED_MESSAGE),
    );
  }

  private getHeaders(): HttpHeaders {
    const domainConfig = this.tenant_facade.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;
    return new HttpHeaders({
      'x-store-id': storeId?.toString() || '',
    });
  }

  // ── Public API ───────────────────────────────────────────────────

  /**
   * Single entry to mesa mode, called when the storefront starts. Only the
   * address decides:
   *  - without `?mesa=` → normal store, even if the browser remembers a table;
   *  - `?mesa=` → new visit (the QR was scanned): the server applies the scan;
   *  - `?mesa=` + `mesa_visita=` → an address of a visit already registered, never
   *    a scan. It resumes when it is this tab's visit in progress, or when it was
   *    opened in another tab and this device still remembers that table. Anything
   *    else (ended visit, link shared to another device) is the normal store.
   *
   * Emits only when a NEW visit starts; every other path just completes.
   */
  enterFromUrl(): Observable<void> {
    // Already decided: the layout was re-created (e.g. after signing in).
    if (!this.is_browser || this.mesa_url.current() !== undefined) return EMPTY;

    const { token, visitId } = this.mesa_url.read();
    if (token && !visitId) return this.startVisit(token);

    const { ids, context } = this.readTabVisits();
    let saved: PersistedTableContext | null = null;
    if (visitId && !ids.includes(visitId)) {
      saved = this.readRememberedTable();
    } else if (visitId && ids[ids.length - 1] === visitId) {
      saved = context;
    }
    if (token && visitId && saved?.token === token) {
      this.resumeVisit(saved, visitId);
    } else {
      this.mesa_url.set(null);
    }
    return EMPTY;
  }

  private startVisit(token: string): Observable<void> {
    const saved = this.readRememberedTable();
    const memory = saved?.token === token ? saved : null;
    return this.resolve(token, memory?.sessionId ?? null, false).pipe(
      filter((data) => {
        if (!data.session_moved) return true;
        // Old table's link while the diner's account is open at another table:
        // same notice as a live move, instead of joining whoever sits here now.
        this.setResolveResponse(data, token);
        this.applySessionMoved();
        return false;
      }),
      map((data) => {
        // The remembered identity belongs to an account: a different one asks
        // again. Modes without an account (`null` on both sides) keep it.
        const same_account =
          (memory?.sessionId ?? null) === (data.session_id ?? null);
        this.identityChosen.set(same_account && !!memory?.identityChosen);
        this.chosenCustomer.set(
          same_account ? (memory?.chosenCustomer ?? null) : null,
        );
        this.setResolveResponse(data, token);

        const id = Math.random().toString(36).slice(2, 10);
        this.writeTabVisits({
          ids: [...this.readTabVisits().ids, id],
          context: null,
        });
        this.mesa_url.set({ token, id });
        this.persist();
      }),
      catchError((error: unknown) => {
        // Unknown table → normal store. Any other failure keeps the link in the
        // address so a reload can try again.
        if (this.isTableNotFound(error)) this.leaveTable();
        return EMPTY;
      }),
    );
  }

  /**
   * Reload of a visit in progress. The table is back at once with what was saved
   * (a dish added while waiting goes to the bill, not to the store cart); the
   * server then refreshes it or says the visit ended.
   */
  private resumeVisit(context: PersistedTableContext, id: string): void {
    const { token } = context;
    const { ids } = this.readTabVisits();
    this.writeTabVisits({ ids: ids.includes(id) ? ids : [...ids, id], context });
    this.restore(context);
    this.mesa_url.set({ token, id });
    this.resuming.set(true);
    // Subscribed here, not in the layout: the check must finish even if the
    // layout is re-created meanwhile (e.g. after signing in).
    this.resolve(token, context.sessionId, true)
      .pipe(finalize(() => this.resuming.set(false)))
      .subscribe({
        next: (data) => {
          // The diner left the table while waiting.
          if (this.mesa_url.current()?.id !== id) return;
          this.applyTableData(data);
          // An order sent while waiting may have brought a newer account.
          const same_session = this.sessionId() === context.sessionId;
          if (data.session_moved) {
            this.applySessionMoved();
          } else if (data.session_closed && same_session) {
            // Whatever is loaded by now may be the next group's account.
            this.bill.set(null);
            this.applySessionClosed();
          } else {
            if (same_session) this.sessionId.set(data.session_id ?? null);
            this.persist();
          }
        },
        error: (error: unknown) => {
          // Without network the diner stays at the table with what was saved.
          if (
            this.isTableNotFound(error) &&
            this.mesa_url.current()?.id === id
          ) {
            this.leaveTable();
          }
        },
      });
  }

  /**
   * `resume` asks the server for the current state WITHOUT the effects of a scan
   * (opening an account, marking the table, notifying the waiter).
   */
  private resolve(
    token: string,
    session_id: number | null,
    resume: boolean,
  ): Observable<ResolveTableResponse['data']> {
    let params = new HttpParams().set('token', token);
    if (session_id != null) params = params.set('session_id', String(session_id));
    if (resume) params = params.set('resume', '1');
    return this.http
      .get<ResolveTableResponse>(`${this.api_url}/resolve`, {
        params,
        headers: this.getHeaders(),
      })
      .pipe(
        filter((response) => response.success && !!response.data),
        map((response) => response.data),
      );
  }

  private isTableNotFound(error: unknown): boolean {
    return error instanceof HttpErrorResponse && error.status === 404;
  }

  /**
   * Applies the `resolve` payload of a new visit to the live signals.
   *
   * Also resets the payment lifecycle signals — a new resolve means a new
   * table, so any stale `payment.pending` / `payment.confirmed` from the
   * previous table must not bleed into the banner.
   */
  setResolveResponse(
    data: ResolveTableResponse['data'],
    fallbackToken?: string,
  ): void {
    if (fallbackToken) {
      this.tableToken.set(fallbackToken);
    }
    this.applyTableData(data);
    this.sessionId.set(data.session_id ?? null);

    // Reset diner-payment + presence state for the new table.
    this.paymentPending.set(null);
    this.paymentConfirmed.set(null);
    this._paymentMethods.set([]);
    this.activeDevicesCount.set(1);
    this.lastJoinEvent.set(null);
    this.sessionClosed.set(false);
    // HIGH-6 — un resolve sano rehabilita el vínculo. Si la respuesta trae el
    // marcador de traslado, `startVisit()` vuelve a levantar la bandera justo
    // después de esta línea.
    this.sessionMoved.set(false);
  }

  /**
   * Table, store settings and identity from `resolve`. A reload applies only
   * this: the account and any payment started while waiting are kept.
   */
  private applyTableData(data: ResolveTableResponse['data']): void {
    this.tableName.set(data.table?.name ?? null);
    this.behavior.set(data.behavior);
    this.autoFire.set(!!data.auto_fire);
    this.storeId.set(data.store_id ?? null);
    this.enableTableCheckout.set(!!data.enable_table_checkout);

    // Identity (Step 5). `allow_anonymous` / `anonymous_default` always come
    // fresh from the server. The identity decision is remembered per-device:
    //  - If the session already carries a `customer`, the identity is settled
    //    server-side → mark it chosen so the wizard is skipped.
    //  - If `customer` is null, do NOT force `identityChosen` back to false:
    //    a decision already hydrated on THIS device must be respected. So
    //    `identityChosen` ends up true when (locally hydrated) OR (customer
    //    present); the reset only happens on `clear()` / `leaveTable()`.
    this.allowAnonymous.set(!!data.allow_anonymous);
    this.anonymousDefault.set(!!data.anonymous_default);
    if (data.customer) {
      this.identityChosen.set(true);
      this.chosenCustomer.set(data.customer);
    }
  }

  /**
   * Assigns an identity to the active table session (Step 5 — welcome wizard):
   *  - `anonymous`     → the session stays anonymous (no customer).
   *  - `guest`         → a lightweight guest customer is created/attached.
   *  - `authenticated` → the logged-in customer is attached server-side.
   *
   * `POST /api/ecommerce/tables/:token/identify` with `{ mode, guest }`, using
   * the same HttpClient/headers pattern as `resolve()`. On success the choice
   * is remembered on THIS device (`identityChosen` + `chosenCustomer` +
   * `persist()`) so a re-scan of the same QR does not re-prompt.
   *
   * Throws when there is no active table token (mirrors `requireToken()`), and
   * propagates any HTTP error to the caller (the component shows the toast) —
   * never swallowed silently.
   */
  async identify(
    mode: TableIdentifyMode,
    guest?: TableGuestIdentity,
  ): Promise<TableIdentifyResult> {
    const token = this.requireToken();
    const response = await firstValueFrom(
      this.http.post<TableIdentifyResponse>(
        `${this.api_url}/${token}/identify`,
        { mode, guest },
        { headers: this.getHeaders() },
      ),
    );
    const data = response.data;
    this.identityChosen.set(true);
    this.chosenCustomer.set(data.customer);
    this.persist();
    return data;
  }

  /**
   * Menu-only welcome dismiss: mark the wizard seen per-device without an HTTP
   * identify (no tab to attach identity to). Persists so a re-scan of the same
   * QR does not re-prompt the welcome wizard.
   */
  markWelcomeSeen(): void {
    this.identityChosen.set(true);
    this.persist();
  }

  /**
   * Adds items to the running table tab/order. Only valid when
   * `behavior === 'open_tab'` (or `require_staff` confirmed by staff).
   * Backend returns 409 for `menu_only` / `mark_occupied`.
   *
   * In-flight guard (Step 8 — BUG A cure): a single diner click must equal a
   * single POST. While one request is pending, additional clicks are dropped
   * here so duplicate dispatch upstream (rapid click, re-emit) can never
   * double the items on the bill. The returned Observable for a guarded
   * call completes immediately with no emission so qty-stepper resets don't
   * false-trigger for ignored clicks.
   *
   * The guard is taken on SUBSCRIBE, not on call: an Observable nobody
   * subscribes to never sends its POST, so it must not block later adds.
   */
  addOrder(items: TableOrderItem[]): Observable<AddTableOrderResponse> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<AddTableOrderResponse>();
    if (moved) return moved;
    const token = this.tableToken();
    if (!token) {
      throw new Error('TableContextService.addOrder: no active table token');
    }
    return defer(() => {
      // Drop the click — another POST is already in flight.
      if (this.addingOrderInFlight()) return EMPTY;
      this.addingOrderInFlight.set(true);
      return this.http
        .post<AddTableOrderResponse>(
          `${this.api_url}/${token}/order`,
          { items },
          { headers: this.getHeaders() },
        )
        .pipe(
          tap((response) => {
            if (response.success && response.data) {
              this.sessionId.set(response.data.session_id);
              this.persist();
            }
          }),
          finalize(() => this.addingOrderInFlight.set(false)),
        );
    });
  }

  /**
   * Reads the current table bill (running order) for the diner. Sets the
   * `bill` signal on success and toggles `loading_bill`. Errors propagate
   * to the call-site (404 when there is no active session).
   */
  getMyBill(): Observable<TableBill> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<TableBill>();
    if (moved) return moved;
    const token = this.requireToken();
    this.loading_bill.set(true);
    // Lo que se esperaba al pedir la cuenta: un pago nacido después no se descarta.
    const awaited = this.paymentPending()?.payment_id ?? null;
    return this.http
      .get<TableBillResponse>(`${this.api_url}/${token}/bill`, {
        headers: this.getHeaders(),
      })
      .pipe(
        map((response) => response.data),
        tap((bill) => {
          this.applyBill(bill, awaited);
        }),
        finalize(() => this.loading_bill.set(false)),
      );
  }

  /**
   * QUI-1351 — la cuenta del servidor manda sobre la espera del pago: la retoma
   * tras recargar la página y la termina si ese pago ya no está pendiente (caja
   * cobró de otra forma mientras el celular no estaba escuchando).
   */
  applyBill(bill: TableBill, awaited = this.paymentPending()?.payment_id ?? null): void {
    this.bill.set(bill);
    const pending = bill.pending_payments ?? [];
    const waiting = this.paymentPending();
    if (
      bill.pending_payments &&
      waiting?.payment_id === awaited &&
      this.manualPaymentPending() &&
      !pending.some((payment) => payment.payment_id === awaited)
    ) {
      this.paymentPending.set(null);
    }
    const sent = pending.filter((payment) => payment.has_receipt).map((payment) => payment.payment_id);
    if (sent.length) this.receiptSentFor.update((ids) => new Set([...ids, ...sent]));
    const last = pending[pending.length - 1];
    if (!last || this.paymentPending() || this.paymentConfirmed()) return;
    this.paymentPending.set({
      payment_id: last.payment_id,
      amount: last.amount,
      method: last.method_type,
      state: 'pending',
    });
  }

  /**
   * QUI-1351 — la cuenta quedó pagada, también si el personal la cobró de otra
   * forma: se deja de esperar el pago pedido desde este celular. El pago en
   * línea lo cierra la respuesta de la pasarela.
   */
  applySessionPaid(): void {
    if (this.manualPaymentPending()) this.paymentPending.set(null);
    this.bill.update((bill) => (bill ? { ...bill, balance_due: 0, pending_payments: [] } : bill));
  }

  /** QUI-1351 — la cuenta ya no debe nada (vuelve a deber si se pide algo más). */
  readonly billSettled = computed(() => {
    const bill = this.bill();
    return !!bill && bill.grand_total > 0 && bill.balance_due != null && bill.balance_due <= 0;
  });

  /** QUI-1351 — foto o PDF del comprobante de un pago pendiente de esta mesa. */
  uploadPaymentReceipt(paymentId: number, file: File): Observable<void> {
    const moved = this.movedGuard<void>();
    if (moved) return moved;
    const form = new FormData();
    form.append('file', file, file.name || 'comprobante');
    return this.http
      .post<{ success: boolean }>(
        `${this.api_url}/${this.requireToken()}/payments/${paymentId}/receipt`,
        form,
        { headers: this.getHeaders() },
      )
      .pipe(
        map(() => {
          this.receiptSentFor.update((ids) => new Set([...ids, paymentId]));
          // QUI-1488 — con un comprobante nuevo, el pago rechazado vuelve a esperar al banco.
          this.bill.update((bill) => {
            const rejected = bill?.pending_payments?.find((p) => p.payment_id === paymentId && p.bank_rejected);
            if (!bill || !rejected) return bill;
            return {
              ...bill,
              ...(bill.payable_amount == null
                ? {}
                : { payable_amount: Math.max(bill.payable_amount - rejected.amount, 0) }),
              pending_payments: bill.pending_payments?.map((p) =>
                p === rejected ? { ...p, bank_rejected: false, awaiting_bank: !p.editable } : p,
              ),
            };
          });
        }),
      );
  }

  /**
   * Notifies staff that the table needs a waiter. Toggles `calling_waiter`.
   *
   * `customer` is an optional identity hint (from the welcome-wizard choice —
   * `chosenCustomer()`) so the staff can see WHO is ringing in modes without a
   * server-side session (`mark_occupied` / `require_staff`). Omitted →
   * unchanged legacy body (`{ note }` only), so existing callers keep working.
   */
  callWaiter(
    note?: string,
    customer?: { id?: number; name?: string },
  ): Observable<TableActionResponse> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<TableActionResponse>();
    if (moved) return moved;
    const token = this.requireToken();
    this.calling_waiter.set(true);
    const body: { note?: string; customer?: { id?: number; name?: string } } = {
      note,
    };
    if (customer) {
      body.customer = customer;
    }
    return this.http
      .post<TableActionResponse>(
        `${this.api_url}/${token}/call-waiter`,
        body,
        { headers: this.getHeaders() },
      )
      .pipe(finalize(() => this.calling_waiter.set(false)));
  }

  /**
   * Asks staff to bring the bill, optionally signalling a payment
   * preference. Toggles `requesting_bill`.
   */
  requestBill(
    note?: string,
    payment_preference?: TablePaymentPreference,
  ): Observable<TableActionResponse> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<TableActionResponse>();
    if (moved) return moved;
    const token = this.requireToken();
    this.requesting_bill.set(true);
    return this.http
      .post<TableActionResponse>(
        `${this.api_url}/${token}/request-bill`,
        { note, payment_preference },
        { headers: this.getHeaders() },
      )
      .pipe(finalize(() => this.requesting_bill.set(false)));
  }

  /**
   * Requests a split of the table bill into `n_splits` parts. Reuses the
   * `requesting_bill` flag for button loading state.
   */
  requestSplit(
    n_splits: number,
    mode: TableSplitMode,
  ): Observable<TableActionResponse> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<TableActionResponse>();
    if (moved) return moved;
    const token = this.requireToken();
    this.requesting_bill.set(true);
    return this.http
      .post<TableActionResponse>(
        `${this.api_url}/${token}/request-split`,
        { n_splits, mode },
        { headers: this.getHeaders() },
      )
      .pipe(finalize(() => this.requesting_bill.set(false)));
  }

  /**
   * Sets the number of guests at the table. Backend returns 422
   * (`TABLE_GUEST_COUNT_EXCEEDS_CAPACITY`) when it exceeds table capacity.
   */
  setGuests(guest_count: number): Observable<SetGuestsResponse> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<SetGuestsResponse>();
    if (moved) return moved;
    const token = this.requireToken();
    return this.http.post<SetGuestsResponse>(
      `${this.api_url}/${token}/guests`,
      { guest_count },
      { headers: this.getHeaders() },
    );
  }

  /** Puts a saved context back into the signals (reload). */
  private restore(ctx: PersistedTableContext): void {
    this.tableToken.set(ctx.token);
    this.tableName.set(ctx.name ?? null);
    this.behavior.set(ctx.behavior ?? null);
    this.autoFire.set(!!ctx.autoFire);
    this.sessionId.set(ctx.sessionId ?? null);
    this.storeId.set(ctx.storeId ?? null);
    this.identityChosen.set(!!ctx.identityChosen);
    this.chosenCustomer.set(ctx.chosenCustomer ?? null);
  }

  /**
   * Clears all table context (signals + localStorage).
   */
  clear(): void {
    this.tableToken.set(null);
    this.tableName.set(null);
    this.behavior.set(null);
    this.autoFire.set(false);
    this.sessionId.set(null);
    this.storeId.set(null);
    this.enableTableCheckout.set(false);
    // Identity (Step 5): leaving the table forgets the per-device decision so
    // the next scan re-prompts the wizard. `allowAnonymous` / `anonymousDefault`
    // are reset too — they are repopulated on the next `resolve()`.
    this.identityChosen.set(false);
    this.chosenCustomer.set(null);
    this.allowAnonymous.set(false);
    this.anonymousDefault.set(false);
    this.bill.set(null);
    this.loading_bill.set(false);
    this.calling_waiter.set(false);
    this.requesting_bill.set(false);
    this.paymentPending.set(null);
    this.paymentConfirmed.set(null);
    this._paymentMethods.set([]);
    this.loading_payment_methods.set(false);
    this.paying_table.set(false);
    this.confirming_payment.set(false);
    this.activeDevicesCount.set(1);
    this.lastJoinEvent.set(null);
    this.sessionClosed.set(false);
    this.sessionMoved.set(false);
    this.endVisit();
  }

  /**
   * The visit is over: the address loses `?mesa=` and the browser forgets it, so
   * a later reload opens the normal store. Signals are left alone so the
   * farewell notices can still name the table.
   */
  private endVisit(): void {
    this.mesa_url.set(null);
    if (!this.is_browser) return;
    try {
      localStorage.removeItem(this.storage_key);
    } catch {
      // Storage blocked: there was nothing saved.
    }
    this.writeTabVisits({ ids: this.readTabVisits().ids, context: null });
  }

  /** The account was closed: farewell on screen, normal store afterwards. */
  applySessionClosed(): void {
    this.sessionClosed.set(true);
    this.endVisit();
  }

  /**
   * HIGH-6 — invalida el vínculo con la mesa tras un cambio de mesa.
   *
   * NO se re-vincula en silencio a la sesión que ahora ocupa la mesa: en un
   * `swap` las dos cuentas se cruzan, así que re-apuntar el token de la mesa
   * origen a la sesión que se movió serviría a un grupo y le entregaría al
   * otro una cuenta ajena. Y el token identifica una MESA, no a un comensal:
   * el servidor no puede probar qué grupo físico se levantó. Ante la duda, se
   * corta el vínculo y se pide reescanear el QR de la mesa donde el comensal
   * está sentado AHORA.
   *
   * Se conservan `tableToken` / `tableName` a propósito — igual que hace el
   * carril `session_closed` — para que el aviso pueda nombrar la mesa y para
   * no arrancar/parar el `EventSource` desde aquí (el efecto que lo gobierna
   * observa `tableToken()`). El comensal termina de salir con
   * `acknowledgeSessionMoved()`.
   */
  applySessionMoved(): void {
    this.sessionMoved.set(true);
    // El vínculo con la cuenta muere: sin sesión no hay `canCheckout()` ni
    // pago, y `hideDineInPurchase()` ya devuelve `true` por `sessionMoved`.
    this.sessionId.set(null);
    // La cuenta en pantalla es de la mesa, no del comensal: se borra para que
    // no quede a la vista un total que puede ser de otro grupo.
    this.bill.set(null);
    this.loading_bill.set(false);
    this.paymentPending.set(null);
    this.paymentConfirmed.set(null);
    this._paymentMethods.set([]);
    this.activeDevicesCount.set(1);
    this.lastJoinEvent.set(null);
    // No se cerró la cuenta, se movió — el mensaje de despedida no aplica.
    this.sessionClosed.set(false);
    // Sin esto una recarga resucitaría el vínculo muerto y volvería a mostrar
    // la cuenta ajena.
    this.endVisit();
  }

  /**
   * Diner acknowledges the "Mesa cerrada" farewell — fully leaves the table
   * (clears context + forgets the per-tab device id). Wire this to the
   * farewell CTA so the storefront returns to normal browsing after a close.
   */
  acknowledgeSessionClosed(): void {
    this.leaveTable();
  }

  /**
   * HIGH-6 — el comensal acusa recibo del aviso "tu cuenta se movió". Sale de
   * la mesa por completo para que el siguiente escaneo (el QR de la mesa
   * donde está sentado ahora) arranque un vínculo limpio.
   */
  acknowledgeSessionMoved(): void {
    this.leaveTable();
  }

  /**
   * "Salir de la mesa" — clears table context AND forgets the per-tab
   * device UUID so the next scan of the same QR issues a fresh device id.
   * The next scan of `?mesa=...` will hydrate a brand-new device.
   */
  leaveTable(): void {
    this.clear();
    if (this.is_browser) {
      sessionStorage.removeItem(this.device_storage_key);
    }
    this._deviceUuid.set('');
  }

  /**
   * Loads the diner-facing payment methods for the current table. Used by
   * the "Pagar desde la mesa" modal to render the method picker (cash /
   * bank_transfer / wompi).
   *
   * BLOCKER (D1): the public endpoint `GET /ecommerce/tables/{token}/
   * payment-methods` is NOT yet exposed by the backend — C2 owns that route.
   * Until C2 lands, this method will 404 from the server. The method exists
   * here so D3 wiring (modal component) compiles against a stable contract.
   *
   * Idempotent: safe to call multiple times — the latest server response
   * wins.
   */
  loadPaymentMethods(token: string): Observable<PaymentMethodView[]> {
    this.loading_payment_methods.set(true);
    return this.http
      .get<{ success: boolean; data: PaymentMethodView[] }>(
        `${this.api_url}/${token}/payment-methods`,
        { headers: this.getHeaders() },
      )
      .pipe(
        map((response) => response.data ?? []),
        tap((methods) => this._paymentMethods.set(methods)),
        finalize(() => this.loading_payment_methods.set(false)),
      );
  }

  /**
   * Initiates payment of the table's open session via
   * `POST /ecommerce/tables/{token}/pay`. Mirrors backend `PayTableDto`:
   *
   * - `cash` / `bank_transfer` → returns `{ payment_id, state: 'pending' }`
   *   and the banner flips to "Pago pendiente" via the `payment.pending`
   *   SSE event.
   * - `wompi` → returns the same shape plus `next: 'wompi_widget'` and the
   *   `wompi_data` payload the storefront feeds into the Wompi Widget.
   *
   * Honors the server-side gate `enable_table_checkout` — when the store
   * has it disabled, the backend returns 409 and the call fails. The
   * caller should also gate the UI via `canCheckout()` to avoid the round
   * trip in the common case.
   *
   * The amount is intentionally optional — the server defaults to
   * `order.grand_total` when omitted (full bill pay). Diner-initiated
   * partial pays pass `amount`.
   */
  payTable(
    token: string,
    dto: PayTableRequestPayload,
    /** QUI-1519 — comprobante del pago avisado. */
    receipt: File | null = null,
  ): Observable<PayTableResult> {
    // HIGH-6 — vínculo muerto tras un cambio de mesa: nunca escribir ni
    // leer contra la cuenta que ahora ocupa esta mesa.
    const moved = this.movedGuard<PayTableResult>();
    if (moved) return moved;
    this.paying_table.set(true);
    return this.http
      .post<{ success: boolean; data: PayTableResult }>(
        `${this.api_url}/${token}/pay`,
        receipt ? this.noticeForm(dto, receipt) : dto,
        { headers: this.getHeaders() },
      )
      .pipe(
        map((response) => response.data),
        tap((result) => {
          if (result.state === 'pending') {
            this.paymentPending.set({
              payment_id: result.payment_id,
              amount: dto.amount ?? 0,
              method: dto.store_payment_method_id.toString(),
              state: 'pending',
            });
            if (receipt) this.receiptSentFor.update((ids) => new Set([...ids, result.payment_id]));
          }
        }),
        finalize(() => this.paying_table.set(false)),
      );
  }

  /** QUI-1519 — cambia un pago ya avisado mientras caja no lo registre. */
  correctPayment(paymentId: number, dto: PayTableRequestPayload, receipt: File | null): Observable<void> {
    const moved = this.movedGuard<void>();
    if (moved) return moved;
    this.paying_table.set(true);
    return this.http
      .patch<{ success: boolean }>(
        `${this.api_url}/${this.requireToken()}/payments/${paymentId}`,
        this.noticeForm(dto, receipt),
        { headers: this.getHeaders() },
      )
      .pipe(
        map(() => {
          if (receipt) this.receiptSentFor.update((ids) => new Set([...ids, paymentId]));
          this.paymentPending.set({
            payment_id: paymentId,
            amount: dto.amount ?? 0,
            method: dto.store_payment_method_id.toString(),
            state: 'pending',
          });
        }),
        finalize(() => this.paying_table.set(false)),
      );
  }

  /** QUI-1519 — retira un pago avisado por error. La cuenta no cambia. */
  withdrawPayment(paymentId: number): Observable<void> {
    const moved = this.movedGuard<void>();
    if (moved) return moved;
    this.paying_table.set(true);
    return this.http
      .delete<{ success: boolean }>(`${this.api_url}/${this.requireToken()}/payments/${paymentId}`, {
        headers: this.getHeaders(),
      })
      .pipe(
        map(() => {
          if (this.paymentPending()?.payment_id === paymentId) this.paymentPending.set(null);
          this.bill.update((bill) =>
            bill
              ? { ...bill, pending_payments: bill.pending_payments?.filter((p) => p.payment_id !== paymentId) }
              : bill,
          );
        }),
        finalize(() => this.paying_table.set(false)),
      );
  }

  private noticeForm(dto: PayTableRequestPayload, receipt: File | null): FormData {
    const form = new FormData();
    form.append('store_payment_method_id', String(dto.store_payment_method_id));
    if (dto.amount != null) form.append('amount', String(dto.amount));
    if (dto.payment_reference) form.append('payment_reference', dto.payment_reference);
    if (dto.idempotency_key) form.append('idempotency_key', dto.idempotency_key);
    if (receipt) form.append('file', receipt, receipt.name || 'comprobante');
    return form;
  }

  /**
   * Force-confirms a Wompi payment registered via `payTable` after the
   * diner returns from the widget. `POST /ecommerce/tables/{token}/pay/
   * confirm` with `{ payment_id }` polls the Wompi API and returns the
   * canonical terminal state.
   *
   * Idempotent — calling twice on a terminal payment is safe (backend
   * short-circuits).
   *
   * On `succeeded` / `captured` the backend also pushes `payment.confirmed`
   * onto the diner SSE stream — the `TableSessionSseService` mirrors it
   * into `paymentConfirmed()` automatically. The explicit `tap()` here is
   * just an optimistic signal so the UI flips state on the same tick the
   * HTTP response lands.
   */
  confirmWompi(
    token: string,
    paymentId: number,
  ): Observable<{ state: string; order_state: string }> {
    this.confirming_payment.set(true);
    return this.http
      .post<{
        success: boolean;
        data: { state: string; order_state: string };
      }>(`${this.api_url}/${token}/pay/confirm`, { payment_id: paymentId }, {
        headers: this.getHeaders(),
      })
      .pipe(
        map((response) => response.data),
        tap((data) => {
          if (data.state === 'succeeded' || data.state === 'captured') {
            this.paymentConfirmed.set({
              payment_id: paymentId,
              amount: this.paymentPending()?.amount ?? 0,
              method: this.paymentPending()?.method ?? 'wompi',
              state: data.state as 'succeeded' | 'captured',
            });
            this.paymentPending.set(null);
          }
        }),
        finalize(() => this.confirming_payment.set(false)),
      );
  }

  /**
   * Records a `comensal_joined` / `comensal_left` SSE event into the live
   * counters. Called by `TableSessionSseService` (D2) on the corresponding
   * event types — kept here (rather than inlined in the SSE service) so the
   * table-context stays the single source of truth for diner presence.
   */
  recordDinerPresence(event: DinerJoinEvent): void {
    this.lastJoinEvent.set(event);
    this.activeDevicesCount.set(Math.max(1, event.active_devices));
  }

  /**
   * Applies a `session_opened` SSE event to the live signals. Called by
   * `TableSessionSseService` (Step 4c) when the staff opens a session for
   * this table while the diner is already browsing the storefront — e.g.
   * `mark_occupied` flipped to `open_tab`, or `require_waiter` was
   * confirmed by the mesero.
   *
   * Step 4c contract:
   *  - Diner was bound server-side to `{table_id, session_id:null,
   *    order_id:null}` (anonymous pre-session window — matchesDiner still
   *    delivers `session_opened` because the filter keys on `table_id`).
   *  - The `session_opened` event carries the new `session_id` (and
   *    optionally `order_id`, `opened_at`, `opened_by`).
   *  - This method writes `sessionId` here so `hideDineInPurchase()`
   *    (Step 7) flips to `false` and the diner's purchase CTAs unlock.
   *  - The SSE handler then reconnects the stream — on reconnect the
   *    server resolves a fresh binding `{table_id, session_id:<id>,
   *    order_id:null|order_id}` and subsequent `item_added` /
   *    `session_closed` events match the new connection.
   *
   * Also resets `sessionClosed` (a freshly opened session is the active
   * one — `sessionClosed` only flips true after `session_closed`) and
   * persists to localStorage so a page reload keeps the binding.
   *
   * `billLastUpdated` is intentionally NOT touched here — that signal
   * lives on `TableSessionSseService` (see Step 8) and the SSE handler
   * bumps it right after this call so any `effect(() => billLastUpdated())`
   * consumer refetches against the freshly opened session.
   */
  applySessionOpened(payload: {
    session_id: number;
    session_token?: string;
    order_id?: number;
    opened_at?: string;
    opened_by?: number;
  }): void {
    if (typeof payload?.session_id !== 'number') return;
    this.sessionId.set(payload.session_id);
    // A freshly opened session is the active one — clear any stale
    // "Mesa cerrada" flag so the banner doesn't read farewell copy.
    this.sessionClosed.set(false);
    // Persist so a reload keeps the binding (table_token + sessionId).
    this.persist();
  }

  /**
   * Reads / mints the per-tab device UUID. Persisted in `sessionStorage`
   * (NOT localStorage) so two tabs on the same browser see distinct ids.
   */
  private initDeviceUuid(): string {
    let id: string | null = null;
    try {
      id = sessionStorage.getItem(this.device_storage_key);
    } catch {
      // sessionStorage may throw in privacy modes — fall through to mint.
      id = null;
    }
    if (!id) {
      id =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      try {
        sessionStorage.setItem(this.device_storage_key, id);
      } catch {
        // best-effort — even if write fails the in-memory signal still works.
      }
    }
    this._deviceUuid.set(id);
    return id;
  }

  // ── Internal ─────────────────────────────────────────────────────

  private persist(): void {
    // Nothing is remembered once the visit ended (or before it starts).
    if (!this.is_browser || !this.mesa_url.current()) return;
    const payload: PersistedTableContext = {
      token: this.tableToken() ?? '',
      name: this.tableName() ?? '',
      behavior: this.behavior() ?? 'menu_only',
      autoFire: this.autoFire(),
      sessionId: this.sessionId(),
      storeId: this.storeId(),
      identityChosen: this.identityChosen(),
      chosenCustomer: this.chosenCustomer(),
    };
    this.writeTabVisits({ ids: this.readTabVisits().ids, context: payload });
    try {
      localStorage.setItem(this.storage_key, JSON.stringify(payload));
    } catch {
      // Storage blocked: only the memory between scans is lost.
    }
  }

  private readTabVisits(): TabVisits {
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(this.visit_storage_key) ?? 'null',
      ) as TabVisits | null;
      if (Array.isArray(saved?.ids)) return saved;
    } catch {
      // Blocked or corrupted storage — same as having no visits.
    }
    return { ids: [], context: null };
  }

  private writeTabVisits(visits: TabVisits): void {
    try {
      sessionStorage.setItem(this.visit_storage_key, JSON.stringify(visits));
    } catch {
      // Best-effort: without it a reload relies on the remembered table.
    }
  }

  private readRememberedTable(): PersistedTableContext | null {
    try {
      return JSON.parse(
        localStorage.getItem(this.storage_key) ?? 'null',
      ) as PersistedTableContext | null;
    } catch {
      return null;
    }
  }
}

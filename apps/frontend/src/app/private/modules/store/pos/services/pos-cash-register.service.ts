import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, firstValueFrom, of } from 'rxjs';
import { map, tap, catchError } from 'rxjs/operators';
import { signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../environments/environment';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import { AssignShippingMethodDto } from '../../orders/interfaces/order.interface';
import { ReportsDataService } from '../../reports/services/reports-data.service';

/** Report whose long-lived cache depends on cash session writes (QUI-543). */
const CASH_SESSIONS_REPORT_ID = 'cash-sessions';

export interface AIStreamEvent {
  type: 'text' | 'done' | 'error';
  content?: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  error?: string;
  /** Se cortó la conexión: la generación puede seguir en el servidor. */
  connection_lost?: boolean;
}

export interface CashRegister {
  id: number;
  name: string;
  code: string;
  description?: string;
  is_active: boolean;
  default_opening_amount?: number;
  /**
   * Override opcional de bodega. Si es null, la caja hereda
   * stores.default_location_id al momento de descontar stock.
   */
  location_id?: number | null;
  location?: { id: number; name: string } | null;
  sessions?: CashRegisterSession[];
}

export interface CashRegisterSession {
  id: number;
  cash_register_id: number;
  store_id: number;
  opened_by: number;
  closed_by?: number;
  status: 'open' | 'closed' | 'suspended';
  opened_at: string;
  closed_at?: string;
  opening_amount: number;
  expected_closing_amount?: number;
  actual_closing_amount?: number;
  difference?: number;
  closing_notes?: string;
  summary?: any;
  ai_summary?: string;
  register?: CashRegister;
  opened_by_user?: { id: number; first_name: string; last_name: string };
  closed_by_user?: { id: number; first_name: string; last_name: string };
  /** QUI-1171 — respuesta de un cierre ciego: llega sin montos ni resumen. */
  blind_close?: boolean;
}

export interface CashRegisterMovement {
  id: number;
  session_id: number;
  type: string;
  amount: number;
  payment_method?: string;
  reference?: string;
  order_id?: number;
  notes?: string;
  created_at: string;
  user?: { id: number; first_name: string; last_name: string };
  order?: { id: number; order_number: string };
}

/**
 * Resumen autoritativo de efectivo de una sesión de caja (QUI-572).
 *
 * El backend es el ÚNICO dueño de la fórmula del efectivo esperado
 * (`expected_cash_total`); el cliente la consume, nunca la recalcula. Antes el
 * modal de cierre replicaba la aritmética sobre `getMovements()`, así que
 * cualquier divergencia entre las dos implementaciones se convertía en un
 * faltante o sobrante fantasma en el arqueo.
 *
 * Los nombres son snake_case porque es el envelope crudo del backend.
 */
export interface CashSessionSummary {
  opening: number;
  /** Todas las ventas de la sesión, sin importar el método de pago. */
  sales_total: number;
  sales_count: number;
  /** `cash` primero, el resto alfabético. Sin etiquetas: las pone el frontend. */
  sales_by_method: { method: string; count: number; total: number }[];
  cash_sales: number;
  cash_in: number;
  cash_out: number;
  cash_refunds: number;
  /** El número que gobierna el arqueo. */
  expected_cash_total: number;
  non_cash_total: number;
  /** QUI-1463: transferencias verificadas, por verificar y que no llegaron; ausente en backend viejo. */
  transfers?: CashSessionTransfers | null;
}

/** Transferencias del turno (QUI-1463). Informativo: no entra al arqueo. */
export interface CashSessionTransfers {
  confirmed: { count: number; total: number };
  missing: { count: number; total: number };
  not_arrived?: { count: number; total: number };
}

export interface CashSessionPendingOrder {
  id: number;
  order_number: string;
  state: string;
  remaining_balance: number;
  payment_required?: boolean;
  payment_amount_due?: number;
  delivery_type?: string | null;
  all_items_delivered?: boolean;
  shipping_method_id?: number | null;
  shipping_cost?: number;
  reasons: ('operational' | 'balance')[];
  version: string | null;
  fingerprint: string;
}

export interface CashSessionPendingOrders {
  tracking_enabled: boolean;
  legacy_unattributed: { status: 'untracked'; message: string } | null;
  count: number;
  operational_count: number;
  balance_count: number;
  balance_total: number;
  fingerprint: string;
  page: number;
  limit: number;
  data: CashSessionPendingOrder[];
}

export interface CashSessionFinishPreview {
  session_id: number;
  total: number;
  eligible: number;
  ineligible: number;
  fingerprint: string;
  eligible_fingerprint: string;
  items: {
    id: number;
    order_number: string;
    current_state: string;
    target_state: 'finished';
    eligible: boolean;
    reasons: string[];
    effects: string[];
    version: string | null;
    fingerprint: string;
  }[];
}

export interface CashSessionCloseDecision {
  pending_decision: 'resolved' | 'override';
  pending_fingerprint: string;
  override_reason?: string;
}

/**
 * Reporte consolidado de una sesión de caja (abierta o cerrada).
 * Solo totales: nunca líneas individuales. Envelope crudo del backend
 * (`GET /store/cash-registers/sessions/:id/close-report`).
 */
export interface CashSessionCloseReport {
  session: {
    id: number;
    status: string;
    register: { id: number; name: string; code: string | null } | null;
    opened_by: { id: number; name: string } | null;
    closed_by: { id: number; name: string } | null;
    opened_at: string;
    closed_at: string | null;
    closing_notes: string | null;
  };
  currency: { code: string; symbol: string };
  cash: {
    opening: number;
    cash_sales: number;
    cash_in: { count: number; total: number };
    cash_out: { count: number; total: number };
    cash_refunds: { count: number; total: number };
    expected: number;
    declared: number | null;
    difference: number | null;
  };
  payment_methods: { method: string; count: number; total: number }[];
  transfers?: CashSessionTransfers | null;
  sales: {
    orders_count: number;
    payments_count: number;
    subtotal: number;
    discounts: number;
    /** Impuesto de productos. Ausente en backend viejo. */
    product_taxes?: number;
    /** Impuesto del domicilio. Ausente en backend viejo. */
    shipping_taxes?: number;
    /** Total de impuestos (productos + domicilio). */
    taxes: number;
    /** Envíos netos de impuesto (backend viejo: bruto). */
    shipping: number;
    tips: number;
    grand_total: number;
    average_ticket: number;
  };
  refunds: {
    count: number;
    total: number;
    by_method: { method: string; count: number; total: number }[];
    payment_cancellations: { count: number; total: number };
  };
  /** Bloques nuevos: opcionales para tolerar backend viejo durante el deploy. */
  returns?: {
    refunds_count: number;
    refunds_total: number;
    refunds_tax: number;
    payments_cancelled_count: number;
    payments_cancelled_total: number;
  };
  net?: { net_sales: number; net_taxes: number };
  pending_collection?: { count: number; total: number };
  discounts: {
    orders_with_discount: number;
    total: number;
    promotions: { name: string; count: number; total: number }[];
    coupons: { code: string; count: number; total: number }[];
    other: { count: number; total: number };
  };
  /** Bloques nuevos del rediseño (opcionales: backend viejo no los manda). */
  consolidated?: {
    rows: CashReportConsolidatedRow[];
    totals: { entered: number; exited: number; expected: number };
  };
  cash_breakdown?: {
    opening: number;
    sales: number;
    cash_in: number;
    refunds: number;
    cancellations: number;
    withdrawals: number;
    expected: number;
    counted: number | null;
    difference: number | null;
  };
  outflows?: CashReportOutflow[];
  inflows?: CashReportInflow[];
  sales_summary?: CashSessionCloseReport['sales'] & {
    cancelled?: { count: number; total: number };
  };
  integrity?: { sales_match: boolean; notes: string[] };
  /** QUI-1288 — solo con «Incluir productos vendidos en el cierre» activa. */
  products_sold?: {
    rows: { name: string; unit: string | null; net_quantity: number; net_amount: number }[];
    /** `net_quantity` null cuando las filas mezclan unidades (und y kg). */
    totals: { net_quantity: number | null; net_amount: number };
  };
  /** QUI-1378 — en 0 si no hubo; ausente solo si no se pudieron leer. */
  reversals?: CashCloseReversals;
  /** Hubo un error al leerlas: no es lo mismo que «no hubo nada». */
  reversals_failed?: true;
  generated_at: string;
}

export type SessionReversalKind = 'cancellation' | 'refund';

/**
 * QUI-1378 — «Canceladas y devueltas» del cierre. Informativo: no entra al
 * arqueo, y los dos grupos no se suman (anular una venta cobrada crea además
 * su reembolso).
 */
export interface CashCloseReversals {
  cancellations: { count: number; total: number; tax: number };
  refunds: { count: number; total: number; tax: number };
  money: {
    cash_out: number;
    other_out: number;
    unrecorded_cash: number;
    never_entered: number;
    /** De ventas canceladas, lo que el cliente aún no recibe: no está en `refunds`. */
    to_return: number;
    /** Efectivo devuelto cuya salida de caja sigue en cola. */
    cash_due: number;
  };
  /** Órdenes cobradas y canceladas: su valor está en los dos grupos. */
  in_both: number;
  unexplained: { count: number; total: number };
  /** Órdenes canceladas en el turno sin caja identificable: fuera de estos totales. */
  unassigned: number;
  /** Grupos en 0 que no se pueden asegurar (otro dato de la sesión lo contradice o no se pudo comprobar): se dice en vez del 0. */
  uncertain?: SessionReversalKind[];
  /** Con «Devueltas» en duda: reembolsos que cuenta el cierre y salieron de otra caja o turno. */
  refunds_elsewhere?: number;
  show_detail: boolean;
  rows: {
    kind: SessionReversalKind;
    order_id: number;
    order_number: string;
    at: string;
    total: number;
    reason: string | null;
    unexplained: number;
  }[];
  more: number;
}

/** Qué significa la diferencia de un cierre; `null` = cuadra. */
export const cashDifferenceWord = (difference: number): 'falta' | 'sobra' | null => {
  const cents = Math.round(difference * 100);
  if (cents === 0) return null;
  return cents < 0 ? 'falta' : 'sobra';
};

/** Mismo texto en pantalla, tiquete y correo (`blind-close-email.template.ts`). */
export const inBothGroupsNote = (count: number): string =>
  count === 1
    ? '1 orden está en los dos grupos: no la sumes dos veces'
    : `${count} órdenes están en los dos grupos: no las sumes dos veces`;

/** QUI-1378 — canceladas o devueltas en el turno que no se pudieron asignar a una caja. */
export const unassignedNote = (count: number): string =>
  count === 1
    ? '1 cancelación o devolución de este turno no tiene caja identificada: está en el reporte por período'
    : `${count} cancelaciones o devoluciones de este turno no tienen caja identificada: están en el reporte por período`;

/** QUI-1378 — un grupo vacío cuyo 0 no se puede asegurar. */
export const uncertainNote = (kind: SessionReversalKind, elsewhere = 0): string => {
  if (kind === 'refund' && elsewhere > 0) {
    return elsewhere === 1
      ? 'El reembolso que cuenta este cierre salió de otra caja o de otro turno'
      : `Los ${elsewhere} reembolsos que cuenta este cierre salieron de otra caja o de otro turno`;
  }
  return `No se pudo confirmar si hubo ${kind === 'refund' ? 'devueltas' : 'canceladas'}: revisa el reporte por período`;
};

export const REVERSALS_FAILED_NOTE = 'No se pudieron cargar las canceladas y devueltas';

export type ReversalOutcome = 'returned' | 'lost' | 'other';

export interface SessionReversalItem {
  key: string;
  name: string;
  quantity: number;
  amount: number;
  tax: number;
  state_label: string | null;
  station: string | null;
  delivered_at: string | null;
  outcome_label: string | null;
  unexplained: boolean;
  explanation: { label: string; note: string | null; by: string; at: string } | null;
}

/** Una orden cancelada (entera o solo algunos productos) o un reembolso. */
export interface SessionReversalGroup {
  key: string;
  kind: SessionReversalKind;
  order_id: number;
  order_number: string;
  at: string;
  customer_name: string | null;
  table_name: string | null;
  amount: number;
  tax: number;
  reasons: string[];
  people: string[];
  collector_name: string | null;
  refund_methods: string[];
  unexplained: number;
  items: SessionReversalItem[];
}

export interface SessionReversalsPage {
  data: SessionReversalGroup[];
  total: number;
  page: number;
  limit: number;
  truncated: boolean;
}

/** QUI-1288 — una fila de «Productos vendidos» de la sesión (producto + variante). */
export interface SessionProductRow {
  row_key: string;
  product_id: number | null;
  product_variant_id: number | null;
  product_name: string;
  variant_name: string | null;
  sku: string | null;
  /** Unidad de los productos por peso; null = unidades. */
  unit: string | null;
  sold_quantity: number;
  returned_quantity: number;
  net_quantity: number;
  gross_amount: number;
  discount_amount: number;
  tax_amount: number;
  net_amount: number;
  sold_amount: number;
  returned_amount: number;
}

export type SessionProductTotals = Omit<
  SessionProductRow,
  'row_key' | 'product_id' | 'product_variant_id' | 'product_name' | 'variant_name' | 'sku' | 'unit'
> & {
  /** true si las filas mezclan unidades: las cantidades totales no se muestran. */
  mixed_units: boolean;
};

export type SessionProductReconciliationKind =
  | 'registered_here_not_collected'
  | 'collected_here_registered_elsewhere'
  | 'fully_refunded_orders'
  | 'service_deposit_orders'
  | 'other';

export interface SessionProductsResult {
  session: { id: number; status: string; register: { id: number; name: string } | null };
  rows: SessionProductRow[];
  visible_totals: SessionProductTotals;
  totals: SessionProductTotals;
  orders_count: number;
  reconciliation: {
    close_sales_amount: number;
    products_sold_amount: number;
    difference: number;
    matches: boolean;
    causes: { kind: SessionProductReconciliationKind; count: number; amount: number }[];
  };
}

export type SessionProductSort = 'quantity_desc' | 'quantity_asc' | 'amount_desc' | 'amount_asc';

export interface SessionProductsQuery {
  search?: string;
  sort?: SessionProductSort;
}

export interface CashReportConsolidatedRow {
  method: string;
  sales: number;
  cash_in: number;
  entered: number;
  refunds: number;
  cancellations: number;
  withdrawals: number;
  exited: number;
  expected: number;
  counted: number | null;
  difference: number | null;
}

export interface CashReportOutflow {
  id: number;
  at: string;
  kind: 'refund' | 'cancellation' | 'withdrawal';
  order_id: number | null;
  order_number: string | null;
  payment_method: string;
  amount: number;
  reason: string | null;
  reference?: string | null;
  notes?: string | null;
  user_name: string | null;
}

export interface CashReportInflow {
  id: number;
  at: string;
  amount: number;
  reference: string | null;
  notes: string | null;
  user_name: string | null;
  payment_method: string;
}

/**
 * Centralized service for cash register operations.
 * Replaces direct localStorage access for register_id when the feature is enabled.
 */
@Injectable({
  providedIn: 'root',
})
export class PosCashRegisterService {
  private readonly baseUrl = `${environment.apiUrl}/store/cash-registers`;
  private readonly streamTicket = inject(StreamTicketService);
  private readonly reportsDataService = inject(ReportsDataService);
  readonly activeSession = signal<CashRegisterSession | null>(null);
  readonly activeSession$ = toObservable(this.activeSession);
  private featureEnabled = false;

  constructor(private http: HttpClient) {}

  /**
   * QUI-543: the cash-sessions report keeps a 5 min cache so coming back to it
   * does not re-hit the database. Opening, closing or suspending a session and
   * manual cash movements change its rows, so a successful write drops it.
   */
  private invalidateCashSessionsReport(): void {
    this.reportsDataService.clearCache(CASH_SESSIONS_REPORT_ID);
  }

  /** Whether the cash register feature is enabled */
  get isEnabled(): boolean {
    return this.featureEnabled;
  }

  /** Set the feature flag from store settings */
  setFeatureEnabled(enabled: boolean): void {
    this.featureEnabled = enabled;
  }

  /** Get observable of the active session */
  getActiveSession$(): Observable<CashRegisterSession | null> {
    return this.activeSession$;
  }

  /** Get the current active session value */
  getActiveSessionSnapshot(): CashRegisterSession | null {
    return this.activeSession();
  }

  /**
   * Get the register_id to use in POS payments.
   * When feature enabled: returns session's register code.
   * When feature disabled: falls back to localStorage.
   */
  getRegisterId(): string | null {
    if (this.featureEnabled) {
      const session = this.activeSession();
      return session?.status === 'open' ? session.register?.code || null : null;
    }
    return localStorage.getItem('pos_register_id');
  }

  /**
   * Single resolver for the register used by POS payments (QUI-992).
   * Order: open cash session's register > stored `pos_register_id` > null.
   * When derived from the session it is written to storage so later reads agree.
   */
  async resolveRegisterId(): Promise<string | null> {
    let session = this.activeSession();
    if (session?.status !== 'open') {
      session = await firstValueFrom(this.fetchActiveSession());
    }
    if (session?.status === 'open') {
      const fromSession =
        session.register?.code ||
        (session.cash_register_id != null
          ? String(session.cash_register_id)
          : null);
      if (fromSession) {
        localStorage.setItem('pos_register_id', fromSession);
        return fromSession;
      }
    }
    return localStorage.getItem('pos_register_id') || null;
  }

  /** Check if the user has an active session (for sales validation) */
  hasActiveSession(): boolean {
    if (!this.featureEnabled) return true; // No validation when disabled
    return this.activeSession()?.status === 'open';
  }

  // --- API calls ---

  /** Cajas activas; con `include_inactive`, también las desactivadas (pantalla de Cajas). */
  getCashRegisters(
    options: { include_inactive?: boolean } = {},
  ): Observable<CashRegister[]> {
    return this.http
      .get<any>(this.baseUrl, {
        params: options.include_inactive ? { include_inactive: true } : {},
      })
      .pipe(map((res) => res.data || []));
  }

  /** Fetch the user's active session from backend */
  fetchActiveSession(): Observable<CashRegisterSession | null> {
    return this.http.get<any>(`${this.baseUrl}/sessions/active`).pipe(
      map((res) => res.data || null),
      tap((session) => this.activeSession.set(session)),
      catchError(() => {
        this.activeSession.set(null);
        return of(null);
      }),
    );
  }

  /** Open a new session */
  openSession(
    cash_register_id: number,
    opening_amount: number,
  ): Observable<CashRegisterSession> {
    return this.http
      .post<any>(`${this.baseUrl}/sessions/open`, {
        cash_register_id,
        opening_amount,
      })
      .pipe(
        map((res) => res.data),
        tap((session) => this.activeSession.set(session)),
        tap(() => this.invalidateCashSessionsReport()),
      );
  }

  /**
   * Close a session by id.
   *
   * QUI-560: el panel admin cierra sesiones de OTROS operadores desde
   * `/admin/cash-registers`, así que el signal local solo se limpia cuando la
   * sesión cerrada es la que este servicio está rastreando. Limpiarlo siempre
   * borraría la sesión activa del POS del usuario actual al cerrar una ajena.
   *
   * QUI-572: `expected_closing_amount_seen` declara el efectivo esperado que el
   * operario tenía EN PANTALLA cuando contó. Si el backend recalcula y ya no
   * coincide, rechaza el cierre con 409 `CASH_SESSION_EXPECTED_STALE_001` en vez
   * de registrar un faltante inexistente. Es opcional para no romper a los
   * llamadores que no participan del arqueo asistido.
   *
   * El error viaja CRUDO a propósito: sin `catchError` que lo aplaste, para que
   * el componente pueda ramificar por `error_code` con `extractApiError`.
   */
  closeSession(
    session_id: number,
    actual_closing_amount: number,
    closing_notes?: string,
    expected_closing_amount_seen?: number,
    pendingDecision?: CashSessionCloseDecision,
  ): Observable<CashRegisterSession> {
    const body: Record<string, unknown> = {
      actual_closing_amount,
      closing_notes,
    };
    if (expected_closing_amount_seen != null) {
      body['expected_closing_amount_seen'] = expected_closing_amount_seen;
    }
    if (pendingDecision) {
      body['pending_decision'] = pendingDecision.pending_decision;
      body['pending_fingerprint'] = pendingDecision.pending_fingerprint;
      if (pendingDecision.override_reason) {
        body['override_reason'] = pendingDecision.override_reason;
      }
    }

    return this.http
      .post<any>(`${this.baseUrl}/sessions/${session_id}/close`, body)
      .pipe(
        map((res) => res.data),
        tap(() => {
          if (this.activeSession()?.id === session_id) {
            this.activeSession.set(null);
          }
        }),
        tap(() => this.invalidateCashSessionsReport()),
      );
  }

  /**
   * Resumen de efectivo autoritativo de la sesión (QUI-572).
   *
   * Fuente única del `expected_cash_total` que gobierna el arqueo. El error
   * viaja crudo; quien haga polling decide si lo ignora.
   */
  getCashSummary(session_id: number): Observable<CashSessionSummary> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}/cash-summary`)
      .pipe(map((res) => res.data));
  }

  getPendingOrders(
    session_id: number,
    page = 1,
    limit = 10,
  ): Observable<CashSessionPendingOrders> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}/pending-orders`, {
        params: { page, limit },
      })
      .pipe(map((res) => res.data));
  }

  previewCashSessionFinish(
    session_id: number,
    orders: { id: number; version: string; fingerprint: string }[],
  ): Observable<CashSessionFinishPreview> {
    return this.http
      .post<any>(
        `${environment.apiUrl}/store/orders/bulk/cash-session-preview`,
        {
          session_id,
          orders,
        },
      )
      .pipe(map((res) => res.data));
  }

  processCashSessionOrder(
    session_id: number,
    order_id: number,
    expected_version: string,
    flow: any,
    shipping?: {
      shipping_method_id: number;
      shipping_cost?: number | null;
      shipping_rate_id?: number | null;
      auto_calculate?: boolean;
    },
  ): Observable<unknown> {
    return this.http
      .post<any>(
        `${environment.apiUrl}/store/orders/bulk/cash-session-process`,
        {
          session_id,
          order_id,
          expected_version,
          flow,
          shipping,
        },
      )
      .pipe(map((res) => res.data));
  }

  finishCashSessionOrders(
    session_id: number,
    orders: { id: number; version: string; fingerprint: string }[],
    fingerprint: string,
    reason: string,
  ): Observable<unknown> {
    return this.http
      .post<any>(
        `${environment.apiUrl}/store/orders/bulk/cash-session-finish`,
        {
          session_id,
          orders,
          fingerprint,
          reason,
        },
      )
      .pipe(map((res) => res.data));
  }

  /**
   * Reporte consolidado de la sesión (resumen por método, efectivo, ventas,
   * reembolsos y descuentos). Mismo dato para el cierre y para Sesiones.
   */
  getCloseReport(session_id: number): Observable<CashSessionCloseReport> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}/close-report`)
      .pipe(map((res) => res.data));
  }

  /** QUI-1378 — una página de las canceladas o devueltas de la sesión. */
  getSessionReversals(
    session_id: number,
    query: { kind: SessionReversalKind; page: number; limit: number; unexplained?: boolean },
  ): Observable<SessionReversalsPage> {
    const params: Record<string, string> = {
      kind: query.kind,
      page: String(query.page),
      limit: String(query.limit),
    };
    if (query.unexplained) params['unexplained'] = 'true';
    return this.http
      .get<{ data: SessionReversalsPage }>(
        `${this.baseUrl}/sessions/${session_id}/reversals`,
        { params },
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1378 — deja la explicación; no mueve inventario ni cambia la cancelación. */
  explainReversal(
    session_id: number,
    key: string,
    body: { outcome: ReversalOutcome; note?: string },
  ): Observable<void> {
    return this.http
      .post<unknown>(
        `${this.baseUrl}/sessions/${session_id}/reversals/${encodeURIComponent(key)}/explanation`,
        body,
      )
      .pipe(map(() => undefined));
  }

  /** QUI-1288 — productos vendidos en la sesión (búsqueda y orden en servidor). */
  getSessionProducts(
    session_id: number,
    query: SessionProductsQuery = {},
  ): Observable<SessionProductsResult> {
    return this.http
      .get<{ data: SessionProductsResult }>(
        `${this.baseUrl}/sessions/${session_id}/products`,
        { params: this.productsParams(query) },
      )
      .pipe(map((res) => res.data));
  }

  /** QUI-1288 — Excel de «Productos vendidos» con la misma búsqueda y orden. */
  exportSessionProducts(
    session_id: number,
    query: SessionProductsQuery = {},
  ): Observable<Blob> {
    return this.http.get(
      `${this.baseUrl}/sessions/${session_id}/products/export`,
      { params: this.productsParams(query), responseType: 'blob' },
    );
  }

  private productsParams(query: SessionProductsQuery): Record<string, string> {
    const params: Record<string, string> = {};
    const search = query.search?.trim();
    if (search) params['search'] = search;
    if (query.sort) params['sort'] = query.sort;
    return params;
  }

  /** Suspend the active session */
  suspendSession(session_id: number): Observable<any> {
    return this.http
      .post<any>(`${this.baseUrl}/sessions/${session_id}/suspend`, {})
      .pipe(
        map((res) => res.data),
        tap(() => this.activeSession.set(null)),
        tap(() => this.invalidateCashSessionsReport()),
      );
  }

  /** Get session history */
  getSessionHistory(
    params?: any,
  ): Observable<{ data: CashRegisterSession[]; meta: any }> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions`, { params })
      .pipe(map((res) => ({ data: res.data || [], meta: res.meta || {} })));
  }

  /** Suma con signo de las diferencias de todos los cierres de la tienda. */
  getDifferenceTotal(): Observable<number> {
    return this.http
      .get<{ data: { total: number } }>(`${this.baseUrl}/sessions/difference-total`)
      .pipe(map((res) => Number(res.data.total)));
  }

  /** Get session detail with movements */
  getSessionDetail(session_id: number): Observable<CashRegisterSession> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}`)
      .pipe(map((res) => res.data));
  }

  /** Get session report */
  getSessionReport(session_id: number): Observable<any> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}/report`)
      .pipe(map((res) => res.data));
  }

  /** Add manual cash movement (cash_in / cash_out) */
  addMovement(
    session_id: number,
    data: {
      type: 'cash_in' | 'cash_out';
      amount: number;
      reference?: string;
      notes?: string;
    },
  ): Observable<CashRegisterMovement> {
    return this.http
      .post<any>(`${this.baseUrl}/sessions/${session_id}/movements`, data)
      .pipe(
        map((res) => res.data),
        tap(() => this.invalidateCashSessionsReport()),
      );
  }

  /** Get movements for a session */
  getMovements(session_id: number): Observable<CashRegisterMovement[]> {
    return this.http
      .get<any>(`${this.baseUrl}/sessions/${session_id}/movements`)
      .pipe(map((res) => res.data || []));
  }

  // --- CRUD for cash registers ---

  createRegister(data: Partial<CashRegister>): Observable<CashRegister> {
    return this.http.post<any>(this.baseUrl, data).pipe(map((res) => res.data));
  }

  updateRegister(
    id: number,
    data: Partial<CashRegister>,
  ): Observable<CashRegister> {
    return this.http
      .put<any>(`${this.baseUrl}/${id}`, data)
      .pipe(map((res) => res.data));
  }

  deleteRegister(id: number): Observable<any> {
    return this.http
      .delete<any>(`${this.baseUrl}/${id}`)
      .pipe(map((res) => res.data));
  }

  /**
   * Stream AI closing summary via SSE. Si el cierre no cambió llega el resumen
   * guardado, sin gastar IA; `regenerate` pide uno nuevo.
   */
  streamClosingSummary(
    sessionId: number,
    options: { regenerate?: boolean } = {},
  ): Observable<AIStreamEvent> {
    return new Observable<AIStreamEvent>((subscriber) => {
      let closed = false;
      let eventSource: EventSource | null = null;

      void this.streamTicket
        .streamUrl(
          `${this.baseUrl}/sessions/${sessionId}/ai-summary`,
          options.regenerate ? { regenerate: 'true' } : undefined,
        )
        .then(
          (url) => {
            if (closed) return;
            eventSource = new EventSource(url);

            eventSource.addEventListener('ai-chunk', (event: MessageEvent) => {
              if (closed) return;
              try {
                const data: AIStreamEvent = JSON.parse(event.data);
                subscriber.next(data);
                if (data.type === 'done' || data.type === 'error') {
                  eventSource?.close();
                  subscriber.complete();
                }
              } catch {
                subscriber.next({
                  type: 'error',
                  error: 'Failed to parse stream data',
                });
                eventSource?.close();
                subscriber.complete();
              }
            });

            eventSource.onerror = () => {
              if (closed) return;
              subscriber.next({
                type: 'error',
                error: 'Se perdió la conexión.',
                connection_lost: true,
              });
              eventSource?.close();
              subscriber.complete();
            };
          },
          () => {
            if (closed) return;
            subscriber.next({ type: 'error', error: 'Se perdió la conexión.', connection_lost: true });
            subscriber.complete();
          },
        );

      return () => {
        closed = true;
        eventSource?.close();
      };
    });
  }

  /** Clear cached session (on logout or feature disable) */
  clearSession(): void {
    this.activeSession.set(null);
  }
}

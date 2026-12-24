import { Injectable, computed, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { getModulesHiddenByIndustries } from '../../../../../shared/constants/industry-modules.constant';
import type { CartItem } from '../models/cart.model';
import { catalogInclusiveDefault } from '../../products/utils/product-tax-inclusive.util';
import { resolveLineUnits } from '../utils/line-units.util';
import type {
  ServiceStation,
  SessionDepositInput,
} from '../../reservations/components/service-stations/service-stations.service';

/**
 * Tasa que el producto lleva INCLUIDA en su precio publicado (misma precedencia
 * asignación > categoría > tasa que `PosCartService.calculateInclusiveRateSplit`).
 * Las tasas que se suman encima no cuentan: esas las agrega la cuenta.
 */
function inclusiveRateOf(product: unknown): number {
  let rate = 0;
  for (const assignment of (product as { tax_assignments?: any[] } | null)?.tax_assignments ?? []) {
    const rates = assignment?.tax_categories?.tax_rates ?? [];
    const assignmentRate = rates.reduce((sum: number, tr: any) => sum + parseFloat(tr?.rate || '0'), 0);
    if (assignmentRate === 0) continue;
    if (assignment?.is_inclusive ?? catalogInclusiveDefault(assignment?.tax_categories)) rate += assignmentRate;
  }
  return rate;
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

/** Estados en los que una atención de estación acepta cargos a su cuenta. */
export const ACTIVE_SERVICE_SESSION_STATUSES = [
  'open',
  'in_progress',
  'paused',
] as const;

export interface PosServiceSessionOrder {
  id: number;
  order_number: string;
  grand_total: number;
  subtotal_amount: number;
  remaining_balance: number;
}

export interface PosServiceSessionSubject {
  id?: number;
  subject_type?: string;
  label?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Fila de `GET /store/service-sessions` (lo que el POS necesita). */
export interface PosServiceSession {
  id: number;
  status: string;
  station_id: number;
  station_name: string;
  product_name: string;
  opened_at?: string | null;
  subject?: PosServiceSessionSubject | null;
  order: PosServiceSessionOrder | null;
}

/** Línea del contrato `POST /store/service-sessions/:id/items/bulk`. */
export interface PosServiceSessionItemLine {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  unit_price?: number;
  /** QUI-1357: motivo del precio editado; interno, máx. 500 como en el POS. */
  price_override_reason?: string;
  description?: string;
}

export interface ChargeCartToSessionResult {
  order_id: number;
  grand_total: number;
  items?: unknown[];
}

/** Resultado de traducir el carrito del POS a líneas de la cuenta de estación. */
export interface StationCartMapping {
  lines: PosServiceSessionItemLine[];
  /** Líneas que NO se pueden cargar a la estación, con el motivo legible. */
  blocked: Array<{ name: string; reason: string }>;
  /** Lo que se cargará con impuestos (qty × precio final del carrito), igual que la cuenta. */
  amount: number;
}

/** Duration variant of a rental plan (S2): "4 horas · $…". */
export interface PosRentalVariant {
  id: number;
  name: string | null;
  service_duration_minutes: number | null;
  service_duration_unit: 'minute' | 'hour' | 'day' | null;
  price: number | null;
}

/** Service product (rental plan) with its duration variants. */
export interface PosRentalPlan {
  id: number;
  name: string;
  variants: PosRentalVariant[];
}

/** Body of `POST /store/service-sessions` for a walk-in opened from the POS. */
export interface PosOpenSessionPayload {
  station_id: number;
  product_id?: number;
  /** Walk-in only: the backend rejects it together with `booking_id` (STATION_009). */
  product_variant_id?: number;
  customer_id?: number;
  /** Responsible person, when the station is opened without a service and demands one. */
  provider_id?: number;
  deposit?: SessionDepositInput;
  /** Answers of the intake form (`entity_metadata_fields.id` -> value). */
  intake_values?: Array<{ field_id: number; value: string | number | boolean | null }>;
  subject?: { subject_type: string; label: string };
}

/**
 * Label of a variant duration in its own unit: 240 min in unit "hour" -> "4 horas".
 * Without a stored unit the largest exact unit is used.
 */
export function formatRentalDuration(
  minutes: number | null | undefined,
  unit?: 'minute' | 'hour' | 'day' | null,
): string {
  const total = Number(minutes ?? 0);
  if (!Number.isFinite(total) || total <= 0) return '';
  const size = { minute: 1, hour: 60, day: 1440 } as const;
  const names = {
    minute: ['minuto', 'minutos'],
    hour: ['hora', 'horas'],
    day: ['día', 'días'],
  } as const;
  const u:'minute' | 'hour' | 'day' =
    unit && total % size[unit] === 0
      ? unit
      : total % 1440 === 0
        ? 'day'
        : total % 60 === 0
          ? 'hour'
          : 'minute';
  const value = total / size[u];
  return `${value} ${names[u][value === 1 ? 0 : 1]}`;
}

/** Máximo de líneas por llamada que acepta el endpoint bulk. */
export const SERVICE_SESSION_BULK_MAX_LINES = 50;

/**
 * Puente POS ↔ Estaciones de servicio.
 *
 * Gemelo del flujo de mesas (`PosRestaurantIntegrationService`): en un
 * taller / lavadero el vehículo está en una estación con una atención abierta
 * (`service_sessions` + orden borrador `SVC-{id}`); el cajero arma en el POS
 * lo que se le agrega (cambio de aceite, filtro…) y en vez de cobrarlo ahora
 * lo carga a la cuenta de esa estación.
 *
 * Gating: visible solo cuando el módulo `orders_service_stations` NO queda
 * oculto por las industrias de la tienda (misma regla que el sidebar —
 * `getModulesHiddenByIndustries`). La autorización real la hace el backend.
 */
@Injectable({ providedIn: 'root' })
export class PosServiceStationIntegrationService {
  private readonly http = inject(HttpClient);
  private readonly auth = inject(AuthFacade);
  private readonly apiUrl = environment.apiUrl;

  /** `true` cuando la tienda usa estaciones de servicio (industria `service`). */
  readonly isServiceStationsMode = computed(() => {
    const industries = this.auth.storeIndustries();
    if (!industries || industries.length === 0) return false;
    return !getModulesHiddenByIndustries(industries).includes(
      'orders_service_stations',
    );
  });

  /** Atenciones activas (open / in_progress / paused) de la tienda. */
  listActiveSessions(): Observable<PosServiceSession[]> {
    return this.http
      .get<
        ApiResponse<{ items: PosServiceSession[]; next_cursor: number | null }>
      >(`${this.apiUrl}/store/service-sessions`)
      .pipe(
        map((res) => {
          const items = res?.data?.items ?? [];
          return items.filter((s) =>
            (ACTIVE_SERVICE_SESSION_STATUSES as readonly string[]).includes(
              s.status,
            ),
          );
        }),
      );
  }

  /** Active stations without a live session: the ones the cashier can open now. */
  listFreeStations(): Observable<ServiceStation[]> {
    return this.http
      .get<{ data?: ServiceStation[] } | ServiceStation[]>(
        `${this.apiUrl}/store/service-stations`,
        { params: { page: '1', limit: '100' } },
      )
      .pipe(
        map((res) => {
          const rows = Array.isArray(res) ? res : (res?.data ?? []);
          return rows.filter((s) => s.status === 'active' && !s.active_session);
        }),
      );
  }

  /** Service products with their variants, to offer the duration choice. */
  listRentalPlans(): Observable<PosRentalPlan[]> {
    return this.http
      .get<ApiResponse<any[]> | any[]>(
        `${this.apiUrl}/store/products?product_type=service&include_variants=true&limit=100`,
      )
      .pipe(
        map((res) => {
          const rows: any[] = Array.isArray(res) ? res : (res?.data ?? []);
          return rows.map((p) => ({
            id: Number(p.id),
            name: String(p.name ?? ''),
            variants: (p.product_variants ?? p.variants ?? [])
              .filter((v: any) => v?.is_active !== false)
              .map((v: any) => ({
                id: Number(v.id),
                name: v.name ?? null,
                service_duration_minutes: v.service_duration_minutes ?? null,
                service_duration_unit: v.service_duration_unit ?? null,
                price:
                  v.final_price != null
                    ? Number(v.final_price)
                    : v.price_override != null
                      ? Number(v.price_override)
                      : null,
              })),
          }));
        }),
      );
  }

  /** Opens a walk-in session (optionally with the consumable deposit). */
  openSession(payload: PosOpenSessionPayload): Observable<{ id: number }> {
    return this.http
      .post<ApiResponse<{ id: number }> | { id: number }>(
        `${this.apiUrl}/store/service-sessions`,
        payload,
      )
      .pipe(
        map((res) => ('data' in res && res.data ? res.data : (res as { id: number }))),
      );
  }

  /** Carga las líneas a la cuenta de la atención en una sola transacción. */
  chargeCartToSession(
    sessionId: number,
    lines: PosServiceSessionItemLine[],
  ): Observable<ChargeCartToSessionResult> {
    if (lines.length === 0) {
      return throwError(() => new Error('El carrito no tiene líneas para cargar'));
    }
    if (lines.length > SERVICE_SESSION_BULK_MAX_LINES) {
      return throwError(
        () =>
          new Error(
            `Máximo ${SERVICE_SESSION_BULK_MAX_LINES} líneas por carga a estación`,
          ),
      );
    }
    return this.http
      .post<ApiResponse<ChargeCartToSessionResult>>(
        `${this.apiUrl}/store/service-sessions/${sessionId}/items/bulk`,
        { items: lines },
      )
      .pipe(
        map((res) => res.data),
        catchError((err) => throwError(() => err)),
      );
  }

  /**
   * Traduce las líneas del carrito al contrato de la cuenta de estación.
   *
   * La cuenta de estación (AddSessionItemDto) solo conoce
   * `product_id + product_variant_id? + quantity(int) + unit_price + description`:
   * no hay empaque, peso legado ni ítems libres. Esas líneas se BLOQUEAN con motivo
   * en lugar de cargarse con datos perdidos (ej. cargar el producto padre sin
   * la variante elegida).
   *
   * `unit_price` viaja como PRECIO PUBLICADO (el mismo significado que
   * `products.base_price` cuando el backend lo omite): la base del carrito
   * (`CartItem.unitPrice`, que ya refleja tarifa y precio manual) más el
   * impuesto que el producto lleva incluido. La cuenta despeja ese impuesto y
   * suma encima el adicional según la configuración de cada producto, así que
   * enviar la base pura cobraría de menos los productos con IVA incluido.
   */
  mapCartToLines(items: CartItem[]): StationCartMapping {
    const lines: PosServiceSessionItemLine[] = [];
    const blocked: StationCartMapping['blocked'] = [];
    let amount = 0;

    for (const it of items) {
      const name = it.variant_display_name || it.product?.name || 'Ítem';
      if (it.itemType === 'custom') {
        blocked.push({ name, reason: 'los ítems libres no se pueden cargar a una estación' });
        continue;
      }
      const productId = Number(it.product?.id);
      if (!Number.isFinite(productId) || productId <= 0) {
        blocked.push({ name, reason: 'producto sin identificador' });
        continue;
      }
      if ((it.units_per_package ?? 1) > 1) {
        blocked.push({ name, reason: 'las presentaciones por empaque no se pueden cargar a una estación' });
        continue;
      }
      if (it.is_weight_product && it.weight != null) {
        blocked.push({ name, reason: 'los productos por peso no se pueden cargar a una estación' });
        continue;
      }
      if ((it.discounts?.length ?? 0) > 0) {
        blocked.push({ name, reason: 'tiene descuentos o promociones; aplícalos al cobrar en la estación' });
        continue;
      }
      const quantity = Number(it.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) {
        blocked.push({ name, reason: 'la cantidad debe ser un número entero' });
        continue;
      }
      // La cuenta cobra `unit_price × quantity`. Una línea por unidad de venta o con
      // escala de precio (cable por metro en mm) se cobra por otro multiplicador.
      if (resolveLineUnits(it) !== quantity) {
        blocked.push({ name, reason: 'se vende por unidad de medida o escala de precio; cóbralo desde el POS' });
        continue;
      }
      // La estación no conoce las escalas de precio del POS: cobraría el precio de catálogo.
      if (it.applied_price_tier_id != null && !it.isPriceOverridden) {
        const tier = it.applied_price_tier_name ? ` "${it.applied_price_tier_name}"` : '';
        blocked.push({ name, reason: `tiene la escala de precio${tier}; cóbralo desde el POS` });
        continue;
      }
      const unitPrice = Math.max(
        0,
        Math.round(Number(it.unitPrice ?? 0) * (1 + inclusiveRateOf(it.product)) * 100) / 100,
      );
      const line: PosServiceSessionItemLine = { product_id: productId, quantity };
      // Solo un precio editado por el cajero viaja: así el servidor no confunde un redondeo
      // con una edición (que exige allow_pos_price_override + store:pos:price_override).
      if (it.isPriceOverridden) {
        line.unit_price = unitPrice;
        const reason = it.priceOverrideReason?.trim();
        if (reason) line.price_override_reason = reason;
      }
      if (it.variant_id != null) line.product_variant_id = Number(it.variant_id);
      const note = it.notes?.trim();
      if (note) line.description = note.slice(0, 255);
      lines.push(line);
      amount += Number(it.finalPrice ?? unitPrice) * quantity;
    }

    return { lines, blocked, amount: Math.round(amount * 100) / 100 };
  }
}

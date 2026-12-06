import { addDaysToDateString } from '@common/utils/schedule-window.util';
import { resolveVariantEffectivePrice } from '../../taxes/utils/final-price.util';

/**
 * Modo Plan: reglas puras (sin base de datos) de un paquete de grupo. El servicio
 * y la reserva las usan para que precio, regreso y nombre de línea salgan de una
 * sola definición.
 */

/** Tramo de precio del paquete según tamaño del grupo (legado: ya no se usa para cobrar). */
export interface PlanPaxTier {
  min_pax: number;
  max_pax: number;
  price: number;
}

/** Cómo se cobra el paquete: precio único del paquete o precio por persona. */
export type PlanPriceMode = 'per_group' | 'per_person';

/** Campos del producto que deciden si es un paquete de grupo. */
export interface PlanProductFields {
  service_pricing_type?: string | null;
  plan_duration_days?: number | null;
  /** A package is a plan only when it is booked (`requires_booking`). */
  requires_booking?: boolean | null;
  /** A station priced by its own rate windows keeps that price: it is not a plan. */
  requires_station?: boolean | null;
  rental_pricing_mode?: string | null;
}

/** Variant fields that change how a plan is sold: pricing type override and price. */
export interface PlanVariantFields {
  service_pricing_type?: string | null;
  price_override?: number | string | { toString(): string } | null;
  is_on_sale?: boolean | null;
  sale_price?: number | string | { toString(): string } | null;
}

/**
 * Unit price of a plan: what the product would sell at without plans (the chosen
 * variant's price, else the product sale price when on sale, else the base price).
 * Same cascade the shelf, POS and checkout use.
 */
export function planUnitPriceOf(
  product: { base_price?: number | string | { toString(): string } | null; is_on_sale?: boolean | null; sale_price?: number | string | { toString(): string } | null },
  variant?: PlanVariantFields | null,
): number {
  const num = (v: unknown) => (v == null ? null : Number(String(v)));
  return resolveVariantEffectivePrice(
    variant
      ? {
          is_on_sale: !!variant.is_on_sale,
          sale_price: num(variant.sale_price),
          price_override: num(variant.price_override),
        }
      : null,
    {
      base_price: num(product.base_price),
      is_on_sale: !!product.is_on_sale,
      sale_price: num(product.sale_price),
    },
  );
}

/**
 * End time (`HH:mm`) of an hourly or minute-long plan: start + duration, wrapping
 * past midnight. `null` when there is no start or duration.
 */
export function planEndTime(startTime: string | null | undefined, durationMinutes: number | null | undefined): string | null {
  const minutes = Number(durationMinutes ?? 0);
  const match = /^(\d{2}):(\d{2})/.exec(startTime ?? '');
  if (!match || !(minutes > 0)) return null;
  const endMin = (Number(match[1]) * 60 + Number(match[2]) + minutes) % 1440;
  return `${String(Math.floor(endMin / 60)).padStart(2, '0')}:${String(endMin % 60).padStart(2, '0')}`;
}

/**
 * Reglas de duración (QUI-1090): viven en `@common/utils/service-rules.util`,
 * espejo byte a byte del frontend; aquí solo se re-exportan.
 */
export {
  isPlanProduct,
  isPlanSale,
  isStationRatePackage,
  withVariantService,
  isMultiDayPlanSale,
  derivePlanDurationDays,
  dayLongServiceMinutes,
  isDateOnlyBooking,
  isGroupPackage,
  isMultiDayPlan,
  planDaysOf,
} from '@common/utils/service-rules.util';

/**
 * Legacy return date (`YYYY-MM-DD`): departure + days − 1 (a 1-day plan returned the
 * same day). Only read for bookings saved before the N × 24 h rule and to accept the
 * end date an older client still sends; new bookings end on `planEndDate`.
 */
export function planReturnDate(startDate: string, durationDays: number): string {
  return addDaysToDateString(startDate.slice(0, 10), Math.max(durationDays, 1) - 1);
}

/**
 * Ticket A (QUI-1123 for packages) — end day (`YYYY-MM-DD`) of a package of N days:
 * the departure + N days. The package runs exactly N × 24 h from its entry (it ends
 * on that day at the entry time), like any other service of N days.
 */
export function planEndDate(startDate: string, durationDays: number): string {
  return addDaysToDateString(startDate.slice(0, 10), Math.max(durationDays, 1));
}

/** Primer par de tramos que se solapan (por índice original), o null si no hay solape. */
export function findOverlappingTiers(tiers: readonly PlanPaxTier[]): [number, number] | null {
  const ordered = tiers
    .map((tier, index) => ({ tier, index }))
    .sort((a, b) => a.tier.min_pax - b.tier.min_pax || a.tier.max_pax - b.tier.max_pax);
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].tier.min_pax <= ordered[i - 1].tier.max_pax) {
      return [ordered[i - 1].index, ordered[i].index];
    }
  }
  return null;
}

export type PlanPriceResolution =
  | {
      ok: true;
      /** Total del paquete para el grupo. */
      price: number;
      /** Precio unitario: el del evento si lo tiene, si no el base del plan. */
      unitPrice: number;
      source: 'departure_override' | 'base';
      priceMode: PlanPriceMode;
      totalPax: number;
    }
  | { ok: false; reason: 'no_pax' | 'below_min' | 'above_max' | 'no_price' };

/**
 * Precio del paquete para un grupo. Cuentan adultos + niños. Valida mínimo y
 * máximo; el precio unitario es el del evento (si lo tiene) o el base del plan, y
 * el total es unitario × personas (`per_person`) o el unitario tal cual
 * (`per_group`, mismo valor de N a M personas). Sin tramos. Un base de 0 o vacío
 * no vende el plan gratis: `no_price`. QUI-1160: un evento con precio especial
 * $0 explícito sí es «Sin costo» y se reserva en $0 (solo un precio negativo
 * queda sin precio).
 */
export function resolvePlanPrice(args: {
  totalPax: number;
  minPax?: number | null;
  maxPax?: number | null;
  departureOverride?: number | null;
  basePrice?: number | null;
  priceMode?: PlanPriceMode | null;
}): PlanPriceResolution {
  const { totalPax, minPax, maxPax, departureOverride, basePrice } = args;
  const priceMode: PlanPriceMode = args.priceMode === 'per_person' ? 'per_person' : 'per_group';
  if (!Number.isInteger(totalPax) || totalPax < 1) return { ok: false, reason: 'no_pax' };
  if (minPax != null && totalPax < minPax) return { ok: false, reason: 'below_min' };
  if (maxPax != null && totalPax > maxPax) return { ok: false, reason: 'above_max' };
  let unitPrice: number;
  let source: 'departure_override' | 'base';
  if (departureOverride != null && Number.isFinite(Number(departureOverride))) {
    // QUI-1160: an event explicitly priced at $0 is a «Sin costo» event, booked at $0.
    // The override is only stored when someone typed it (empty saves null), so a $0
    // override is never an accident. Only a negative override has no price.
    // The panel mirror (`plan-pricing.util.ts`) answers the same.
    if (Number(departureOverride) < 0) return { ok: false, reason: 'no_price' };
    unitPrice = Number(departureOverride);
    source = 'departure_override';
  } else if (basePrice != null && Number.isFinite(Number(basePrice)) && Number(basePrice) > 0) {
    unitPrice = Number(basePrice);
    source = 'base';
  } else {
    return { ok: false, reason: 'no_price' };
  }
  const price = Math.round((unitPrice * (priceMode === 'per_person' ? totalPax : 1) + Number.EPSILON) * 100) / 100;
  return { ok: true, price, unitPrice, source, priceMode, totalPax };
}

/** `$850.000` (miles con punto, decimales con coma solo si los hay). */
export function formatPlanMoney(value: number): string {
  const rounded = Math.round((value + Number.EPSILON) * 100) / 100;
  const [int, dec] = Math.abs(rounded).toFixed(2).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${rounded < 0 ? '-' : ''}$${grouped}${dec === '00' ? '' : `,${dec}`}`;
}

/**
 * Nombre de la línea del pedido de un plan: «Plan (4 personas × $850.000)» por
 * persona, «Plan (paquete para 4 personas)» por paquete completo.
 */
export function planLineName(
  productName: string,
  resolution: { priceMode: PlanPriceMode; totalPax: number; unitPrice: number; groupSized?: boolean },
  formatMoney: (value: number) => string = formatPlanMoney,
): string {
  const { priceMode, totalPax, unitPrice } = resolution;
  const people = `${totalPax} ${totalPax === 1 ? 'persona' : 'personas'}`;
  if (priceMode === 'per_person') return `${productName} (${people} × ${formatMoney(unitPrice)})`;
  // r5 P3-1: a common package by the hour (no group limits, no events) keeps its own name.
  if (resolution.groupSized === false) return productName;
  return `${productName} (paquete para ${people})`;
}

/**
 * QUI-1153: the plan resolution of a line charged at an edited price. The cashier edits the
 * line (the whole group, one unit), so the per-person price of the name follows the same
 * ratio as the edit (taxes are proportional, so the ratio of the gross prices is the ratio of
 * the plan prices). Without a quoted price to compare with, the edited price is split among
 * the people. A whole-group package has no price in its name and is returned unchanged.
 */
export function planResolutionAtEditedPrice<T extends { priceMode: PlanPriceMode; totalPax: number; unitPrice: number }>(
  resolution: T,
  editedGross: number,
  quotedGross: number,
): T {
  if (resolution.priceMode !== 'per_person') return resolution;
  const unitPrice =
    quotedGross > 0
      ? (resolution.unitPrice * editedGross) / quotedGross
      : resolution.totalPax > 0
        ? editedGross / resolution.totalPax
        : resolution.unitPrice;
  return { ...resolution, unitPrice: Math.round(unitPrice * 100) / 100 };
}

/**
 * PR #1510 r5 P3-1: a whole-group package is named «(paquete para N personas)» only when
 * the group matters: it has a minimum or maximum of people, or it sells events.
 */
export function planShowsGroupSize(
  product: {
    plan_min_pax?: number | null;
    plan_max_pax?: number | null;
    plan_departure_mode?: string | null;
  },
  departureId?: number | null,
): boolean {
  return (
    product.plan_min_pax != null ||
    product.plan_max_pax != null ||
    departureId != null ||
    product.plan_departure_mode === 'fixed' ||
    product.plan_departure_mode === 'both'
  );
}

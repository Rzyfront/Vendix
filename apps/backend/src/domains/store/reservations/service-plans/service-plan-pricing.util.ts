import { addDaysToDateString } from '@common/utils/schedule-window.util';
import { isGroupPackage } from '@common/utils/service-rules.util';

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
}

/**
 * Modo Plan = servicio con precio tipo paquete, en cualquier unidad de duración
 * (días, horas o minutos). Para lo exclusivo de varios días (regreso, noches,
 * reserva sin hora) usa `isMultiDayPlan`.
 */
export function isPlanProduct(product: PlanProductFields | null | undefined): boolean {
  return isGroupPackage(product);
}

/**
 * Reglas de duración (QUI-1090): viven en `@common/utils/service-rules.util`,
 * espejo byte a byte del frontend; aquí solo se re-exportan.
 */
export {
  derivePlanDurationDays,
  dayLongServiceMinutes,
  isDateOnlyBooking,
  isGroupPackage,
  isMultiDayPlan,
  planDaysOf,
} from '@common/utils/service-rules.util';

/** Fecha de regreso (`YYYY-MM-DD`): salida + días − 1. Un plan de 1 día regresa el mismo día. */
export function planReturnDate(startDate: string, durationDays: number): string {
  return addDaysToDateString(startDate.slice(0, 10), Math.max(durationDays, 1) - 1);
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
 * no vende el plan gratis: `no_price`.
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
  resolution: { priceMode: PlanPriceMode; totalPax: number; unitPrice: number },
  formatMoney: (value: number) => string = formatPlanMoney,
): string {
  const { priceMode, totalPax, unitPrice } = resolution;
  const people = `${totalPax} ${totalPax === 1 ? 'persona' : 'personas'}`;
  return priceMode === 'per_person'
    ? `${productName} (${people} × ${formatMoney(unitPrice)})`
    : `${productName} (paquete para ${people})`;
}

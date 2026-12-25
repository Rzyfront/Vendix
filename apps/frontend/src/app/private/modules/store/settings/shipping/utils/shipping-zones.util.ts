import {
  ShippingRate,
  ShippingZone,
  ShippingZoneWithRates,
} from '../interfaces/shipping-zones.interface';

const COUNTRY_NAMES: Record<string, string> = {
  CO: 'Colombia',
  DO: 'Rep. Dominicana',
  MX: 'México',
  US: 'Estados Unidos',
  PR: 'Puerto Rico',
  PA: 'Panamá',
  VE: 'Venezuela',
  AR: 'Argentina',
  CL: 'Chile',
  PE: 'Perú',
  ES: 'España',
};

function listed(names: string[], max = 3): string {
  return names.length <= max
    ? names.join(', ')
    : `${names.slice(0, max).join(', ')} y ${names.length - max} más`;
}

export function countriesLabel(countries: string[] | undefined): string {
  return listed((countries ?? []).map((c) => COUNTRY_NAMES[c] ?? c)) || 'Sin país';
}

/** Lo que cubre una zona, de lo más específico a lo más general. */
export function coverageLabel(zone: ShippingZone): string {
  const cities = zone.cities ?? [];
  const regions = zone.regions ?? [];
  const places = cities.length
    ? listed(cities)
    : regions.length
      ? listed(regions)
      : `Todo ${countriesLabel(zone.countries)}`;
  const zips = zone.zip_codes ?? [];
  return zips.length ? `${places} · Código postal ${listed(zips)}` : places;
}

/** Nombres (sin repetir) de los métodos con tarifa en la zona. */
export function zoneMethodNames(zone: ShippingZoneWithRates): string[] {
  return [
    ...new Set(
      zone.shipping_rates.map(
        (r) => r.shipping_method?.name?.trim() || `Método #${r.shipping_method_id}`,
      ),
    ),
  ];
}

/**
 * Por qué una zona no se le ofrece al cliente, o `null` si sí se ofrece.
 * `rates` son las tarifas que se están mirando (todas, o las de un método).
 */
export type ZoneIssue = 'no_rates' | 'zone_off' | 'rates_off' | 'method_off';

export function zoneIssue(zone: ShippingZone, rates: ShippingRate[]): ZoneIssue | null {
  if (rates.length === 0) return 'no_rates';
  if (!zone.is_active) return 'zone_off';
  const active = rates.filter((r) => r.is_active);
  if (active.length === 0) return 'rates_off';
  if (active.every((r) => r.shipping_method?.is_active === false)) return 'method_off';
  return null;
}

/** Condición de la tarifa en una frase corta, o `null` si aplica siempre. */
export function rateConditionLabel(
  rate: ShippingRate,
  money: (value: number) => string,
): string | null {
  const by_weight = rate.type === 'weight_based';
  // «Gratis» también puede tener mínimo o máximo de compra.
  if (!by_weight && rate.type !== 'price_based' && rate.type !== 'free') return null;
  const show = (value: number) => (by_weight ? `${value} kg` : money(value));
  const min = rate.min_val != null ? Number(rate.min_val) : null;
  const max = rate.max_val != null ? Number(rate.max_val) : null;
  if (min !== null && max !== null) return `De ${show(min)} a ${show(max)}`;
  if (min !== null) return `Desde ${show(min)}`;
  if (max !== null) return `Hasta ${show(max)}`;
  return null;
}

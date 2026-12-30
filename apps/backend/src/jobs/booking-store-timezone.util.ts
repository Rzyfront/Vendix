import {
  DEFAULT_STORE_TIMEZONE,
  localCivil,
  resolveTimezoneCascade,
} from '../common/utils/store-timezone.util';

/**
 * Zona horaria de la tienda para los avisos de citas, que recorren todas las
 * tiendas en una sola corrida: una zona mal escrita en una tienda usa la zona por
 * defecto en vez de dejar a las demás sin avisos.
 */
export function bookingStoreTimezone(store: {
  timezone?: string | null;
  store_settings?: { settings?: unknown } | null;
}): string {
  const tz = resolveTimezoneCascade(
    store.timezone,
    (store.store_settings?.settings as any)?.general?.timezone,
  );
  try {
    localCivil(new Date(), tz);
    return tz;
  } catch {
    return DEFAULT_STORE_TIMEZONE;
  }
}

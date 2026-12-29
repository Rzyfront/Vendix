import type {
  HybridPrintTrigger,
  KitchenMode,
} from '../settings/interfaces/store-settings.interface';

export type { KitchenMode, HybridPrintTrigger };

/**
 * Normaliza el valor crudo de `restaurant.kitchen_mode`. Devuelve 'physical' o
 * 'hybrid' SOLO si el valor es exactamente ese; cualquier otra cosa (ausente,
 * null, basura) es 'virtual'. Nunca physical/hybrid por defecto.
 */
export function normalizeKitchenMode(raw: unknown): KitchenMode {
  if (raw === 'physical') return 'physical';
  if (raw === 'hybrid') return 'hybrid';
  return 'virtual';
}

/**
 * QUI-1301 — ¿la tienda opera con tablero KDS? Virtual e híbrido sí (el ticket
 * nace `pending`, hay estaciones, voz, entrega por KDS…); físico no.
 */
export function usesKdsBoard(mode: KitchenMode): boolean {
  return mode !== 'physical';
}

/**
 * QUI-1457 — ¿el tablero pide confirmar «Iniciar» y «Listo»? Encendido salvo que
 * la tienda lo haya apagado: ausente o dañado también es encendido.
 */
export function confirmsKdsStatusChange(settings: unknown): boolean {
  const restaurant = (settings as { restaurant?: { kds_confirm_status_change?: unknown } } | null)
    ?.restaurant;
  return restaurant?.kds_confirm_status_change !== false;
}

/**
 * Lee `store_settings.settings.restaurant.kitchen_mode` de la tienda.
 * `client` puede ser un `tx` o un servicio prisma con scope. Usa `findFirst`
 * (no `findUnique`) por la regla de scoped unique operations.
 */
export async function resolveKitchenMode(
  client: any,
  store_id: number,
): Promise<KitchenMode> {
  const row = await client.store_settings.findFirst({
    where: { store_id },
    select: { settings: true },
  });
  return normalizeKitchenMode((row?.settings as any)?.restaurant?.kitchen_mode);
}

// --------------------------------------------------------------- QUI-1301
/** Política de impresión de la cocina híbrida, ya normalizada. */
export interface HybridPrintPolicy {
  /** false = la tienda no es híbrida: nada se imprime solo por esta vía. */
  enabled: boolean;
  trigger: HybridPrintTrigger;
  /** Estaciones que solo muestran en pantalla. */
  screenOnlyKdsIds: ReadonlySet<number>;
  /**
   * QUI-1484 — cocina física con «Enviar a cocina al pedir»: las pantallas
   * también reclaman la comanda, así comparten el candado con el servidor.
   */
  physicalClaims?: boolean;
}

export function normalizeHybridPrintTrigger(raw: unknown): HybridPrintTrigger {
  return raw === 'on_fire' || raw === 'on_preparation' ? raw : 'manual';
}

/** Lee la política desde el bloque crudo `settings.restaurant`. */
export function resolveHybridPrintPolicyFrom(restaurant: unknown): HybridPrintPolicy {
  const r = (restaurant ?? {}) as Record<string, any>;
  const printing = (r.hybrid_printing ?? {}) as Record<string, unknown>;
  const ids = Array.isArray(printing.screen_only_kds_ids)
    ? (printing.screen_only_kds_ids as unknown[]).filter(
        (id): id is number => Number.isInteger(id),
      )
    : [];
  return {
    enabled: normalizeKitchenMode(r.kitchen_mode) === 'hybrid',
    trigger: normalizeHybridPrintTrigger(printing.print_trigger),
    screenOnlyKdsIds: new Set(ids),
    physicalClaims:
      normalizeKitchenMode(r.kitchen_mode) === 'physical' && r.kitchen_auto_fire?.enabled === true,
  };
}

export async function resolveHybridPrintPolicy(
  client: any,
  store_id: number,
): Promise<HybridPrintPolicy> {
  const row = await client.store_settings.findFirst({
    where: { store_id },
    select: { settings: true },
  });
  return resolveHybridPrintPolicyFrom((row?.settings as any)?.restaurant);
}

/**
 * ¿Este evento imprime solo la comanda de esta estación? Solo en híbrido, solo
 * si el disparador configurado es exactamente ese evento y la estación no es de
 * «solo pantalla».
 */
export function shouldAutoPrintTicket(
  policy: HybridPrintPolicy,
  event: 'on_fire' | 'on_preparation',
  kdsId: number,
): boolean {
  if (policy.physicalClaims) return event === 'on_fire';
  return (
    policy.enabled &&
    policy.trigger === event &&
    !policy.screenOnlyKdsIds.has(kdsId)
  );
}

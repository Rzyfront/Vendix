import type {
  HybridPrintTrigger,
  KitchenMode,
  RestaurantSettings,
} from '../settings/interfaces/store-settings.interface';

import { resolveKdsDeliverableTypes, type KdsDeliverableTypes } from './kds-deliverable-types';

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

/** QUI-1505 — qué pedidos ofrece entregar la pantalla de cocina de la tienda. */
export function kdsDeliverableTypes(settings: unknown): KdsDeliverableTypes {
  return resolveKdsDeliverableTypes(
    (settings as { restaurant?: { kds_deliverable_types?: unknown } } | null)?.restaurant
      ?.kds_deliverable_types,
  );
}

/** Ajustes de cocina que cada panel abierto necesita al día para enviar e imprimir. */
export type KitchenPanelSettings = Pick<
  RestaurantSettings,
  'kitchen_mode' | 'tables_auto_fire_on_add' | 'kitchen_auto_fire' | 'hybrid_printing'
>;

/**
 * QUI-1484 — lo que un panel abierto actualiza sin volver a entrar. `null` = la
 * tienda no tiene ajustes de restaurante: no hay nada que decirle.
 */
export function kitchenPanelSettings(settings: unknown): KitchenPanelSettings | null {
  const restaurant = (settings as { restaurant?: Partial<RestaurantSettings> } | null)?.restaurant;
  if (!restaurant) return null;
  return {
    kitchen_mode: normalizeKitchenMode(restaurant.kitchen_mode),
    tables_auto_fire_on_add: restaurant.tables_auto_fire_on_add === true,
    kitchen_auto_fire: restaurant.kitchen_auto_fire ?? { enabled: false },
    ...(restaurant.hybrid_printing && { hybrid_printing: restaurant.hybrid_printing }),
  };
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
  /** Cocina física sin esa opción: imprime la pantalla que envió, sin candado. */
  physicalOnScreen?: boolean;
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
  const physical = normalizeKitchenMode(r.kitchen_mode) === 'physical';
  const autoFire = r.kitchen_auto_fire?.enabled === true;
  return {
    enabled: normalizeKitchenMode(r.kitchen_mode) === 'hybrid',
    trigger: normalizeHybridPrintTrigger(printing.print_trigger),
    screenOnlyKdsIds: new Set(ids),
    physicalClaims: physical && autoFire,
    physicalOnScreen: physical && !autoFire,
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

import type { PrismaClient } from '@prisma/client';
import {
  LOYALTY_PERMISSION_PREFIX,
  LOYALTY_PLATFORM_SETTINGS_KEY,
} from '../loyalty.constants';

export interface LoyaltyPlatform {
  /** Interruptor general; nace apagado y apagado manda sobre todo lo demás. */
  enabled: boolean;
  /** Encendida para cualquier tienda. Si no, solo para las de `stores`. */
  all_stores: boolean;
  /** Tiendas de prueba. */
  stores: number[];
  /** Guardar la tarjeta en Google Wallet. */
  google: boolean;
  /** Avisos que Vendix puede callar en todas las tiendas sin publicar. */
  mute_reward_ready: boolean;
  mute_reward_expiring: boolean;
}

/** Los interruptores que enciende el súper administrador; `stores` va aparte. */
export const PLATFORM_SWITCHES = [
  'enabled',
  'all_stores',
  'google',
  'mute_reward_ready',
  'mute_reward_expiring',
] as const satisfies ReadonlyArray<keyof LoyaltyPlatform>;

/** Solo `true` enciende: un valor raro o ausente es apagado. */
export function parseLoyaltyPlatform(value: unknown): LoyaltyPlatform {
  const raw = (value ?? {}) as Partial<Record<keyof LoyaltyPlatform, unknown>>;
  return {
    enabled: raw.enabled === true,
    all_stores: raw.all_stores === true,
    stores: Array.isArray(raw.stores)
      ? raw.stores.filter((id): id is number => Number.isInteger(id))
      : [],
    google: raw.google === true,
    mute_reward_ready: raw.mute_reward_ready === true,
    mute_reward_expiring: raw.mute_reward_expiring === true,
  };
}

export async function readLoyaltyPlatform(
  prisma: Pick<PrismaClient, 'platform_settings'>,
): Promise<LoyaltyPlatform> {
  const row = await prisma.platform_settings.findUnique({
    where: { key: LOYALTY_PLATFORM_SETTINGS_KEY },
    select: { value: true },
  });
  return parseLoyaltyPlatform(row?.value);
}

/** Con la función apagada, las pantallas de roles no muestran sus permisos. */
export async function hideLoyaltyPermissions(
  prisma: Pick<PrismaClient, 'platform_settings'>,
): Promise<{ NOT?: { name: { startsWith: string } } }> {
  const { enabled } = await readLoyaltyPlatform(prisma);
  return enabled ? {} : { NOT: { name: { startsWith: LOYALTY_PERMISSION_PREFIX } } };
}

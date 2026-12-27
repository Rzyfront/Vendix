import type { Prisma } from '@prisma/client';

type UserConfig = Record<string, any>;

/** Lo que se usa del cliente de Prisma, con scope o sin él. */
interface UserConfigClient {
  $transaction: (run: (tx: any) => Promise<any>) => Promise<any>;
}

/**
 * Bloquea la fila de ajustes de la persona hasta que termine la transacción.
 * Todo el que lea `user_settings.config`, lo cambie y lo vuelva a guardar pasa
 * por aquí: sin el bloqueo, dos guardados a la vez se pisan y el último borra
 * lo que el otro acababa de escribir (QUI-1392: el orden del panel).
 */
export async function lockUserSettings(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  userId: number,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM user_settings WHERE user_id = ${userId} FOR UPDATE`;
}

/**
 * Lee el `config` de la persona con la fila bloqueada, aplica `change` y lo
 * guarda. `change` devuelve el `config` completo, o `null` para no escribir.
 * `create` completa la fila cuando la persona todavía no tiene ajustes.
 */
export function changeUserConfig(
  prisma: UserConfigClient,
  userId: number,
  change: (config: UserConfig) => UserConfig | null,
  create: { app_type?: string } = {},
): Promise<any> {
  return prisma.$transaction(async (tx) => {
    await lockUserSettings(tx, userId);
    const row = await tx.user_settings.findUnique({
      where: { user_id: userId },
    });
    const stored = row?.config;
    const config = change(
      stored && typeof stored === 'object' && !Array.isArray(stored)
        ? (stored as UserConfig)
        : {},
    );
    if (!config) return row;
    return tx.user_settings.upsert({
      where: { user_id: userId },
      update: { config, updated_at: new Date() },
      create: { user_id: userId, ...create, config },
    });
  });
}

import type { Prisma } from '@prisma/client';

/**
 * Holds the settings row of a store until the transaction ends. Every screen
 * writes the whole JSON back, so one that reads it before this lock would undo
 * what another person saved meanwhile (an accounting entry just switched off).
 */
export async function lockStoreSettings(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  store_id: number,
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM store_settings WHERE store_id = ${store_id} FOR UPDATE`;
}

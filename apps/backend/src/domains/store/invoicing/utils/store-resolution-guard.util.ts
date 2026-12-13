import type { PrismaClient } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * F8 · `invoice_resolution_establishments.store_id` es `ON DELETE RESTRICT`:
 * borrar una tienda con una resolución asignada fallaría en la base (500).
 * Esta guarda responde antes con un 409 que dice qué hacer.
 *
 * Solo cuentan las resoluciones vigentes (no archivadas): esas se le quitan a
 * la tienda editándolas en Organización → Facturación → Resoluciones. Una
 * resolución archivada es de solo lectura y ya no numera, así que su
 * asignación no bloquea (P2-3): {@link releaseArchivedResolutions} la suelta
 * en el mismo lote transaccional que borra la tienda.
 *
 * `client` = un cliente sin scope (`withoutScope()` o `GlobalPrismaService`).
 */
export async function assertStoreHasNoAssignedResolution(
  client: any,
  store_id: number,
): Promise<void> {
  const assigned: number =
    await client.invoice_resolution_establishments.count({
      where: { store_id, invoice_resolution: { archived_at: null } },
    });
  if (assigned > 0) {
    throw new VendixHttpException(
      ErrorCodes.STORE_HAS_ASSIGNED_RESOLUTION,
      'Esta tienda tiene una resolución de facturación asignada. Quítasela antes de eliminar la tienda.',
      { assigned_resolutions: assigned },
    );
  }
}

/**
 * The release of the archived assignments, as a query not yet run: the store
 * deletion puts it in the same batch transaction as `stores.delete`,
 * after {@link assertStoreHasNoAssignedResolution}.
 */
export function releaseArchivedResolutions(
  client: Pick<PrismaClient, 'invoice_resolution_establishments'>,
  store_id: number,
) {
  return client.invoice_resolution_establishments.deleteMany({
    where: { store_id, invoice_resolution: { archived_at: { not: null } } },
  });
}

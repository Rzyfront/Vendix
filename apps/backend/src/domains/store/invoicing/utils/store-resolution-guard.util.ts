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
 * asignación no bloquea (P2-3): {@link prepareStoreDeletionResolutions} la
 * suelta justo antes de borrar la tienda.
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
 * Antes de borrar una tienda: 409 si tiene una resolución vigente asignada; si
 * no, borra sus asignaciones a resoluciones ARCHIVADAS (lo único que queda y
 * que la FK RESTRICT impediría). No toca resoluciones ni documentos: las
 * facturas guardan su propia `resolution_id`.
 */
export async function prepareStoreDeletionResolutions(
  client: any,
  store_id: number,
): Promise<void> {
  await assertStoreHasNoAssignedResolution(client, store_id);
  await releaseArchivedResolutions(client, store_id);
}

/**
 * The release of the archived assignments, as a query not yet run: the store
 * deletion puts it in the same batch transaction as `stores.delete`
 * (QUI-1199 r7 H9), after {@link assertStoreHasNoAssignedResolution}.
 */
export function releaseArchivedResolutions(
  client: Pick<PrismaClient, 'invoice_resolution_establishments'>,
  store_id: number,
) {
  return client.invoice_resolution_establishments.deleteMany({
    where: { store_id, invoice_resolution: { archived_at: { not: null } } },
  });
}

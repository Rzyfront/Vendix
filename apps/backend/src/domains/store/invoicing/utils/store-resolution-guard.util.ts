import { ErrorCodes, VendixHttpException } from 'src/common/errors';

/**
 * F8 · `invoice_resolution_establishments.store_id` es `ON DELETE RESTRICT`:
 * borrar una tienda con una resolución asignada fallaría en la base (500).
 * Esta guarda responde antes con un 409 que dice qué hacer.
 *
 * `client` = un cliente sin scope (`withoutScope()` o `GlobalPrismaService`).
 */
export async function assertStoreHasNoAssignedResolution(
  client: any,
  store_id: number,
): Promise<void> {
  const assigned: number =
    await client.invoice_resolution_establishments.count({
      where: { store_id },
    });
  if (assigned > 0) {
    throw new VendixHttpException(
      ErrorCodes.STORE_HAS_ASSIGNED_RESOLUTION,
      'Esta tienda tiene una resolución de facturación asignada. Quítasela antes de eliminar la tienda.',
      { assigned_resolutions: assigned },
    );
  }
}

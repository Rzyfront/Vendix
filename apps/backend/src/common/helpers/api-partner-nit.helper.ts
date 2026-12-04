import { ErrorCodes, VendixHttpException } from '@common/errors';

/**
 * Un NIT, un comercio por aliado (ODD vendix-factura-api, I1/I2).
 *
 * La regla vale en los dos caminos que escriben `stores.tax_id` de un aliado:
 * el alta de comercio (`ApiPartnerMerchantsService.create`) y la edición fiscal
 * (`PATCH /organization/settings/fiscal-data?store_id=`). Ambos toman el mismo
 * bloqueo y responden los mismos 409, así que viven aquí.
 */

// `API_PARTNER` entra al enum en la migración de A1 y el cliente Prisma
// compartido aún no lo trae generado: se usa el literal de string.
export const API_PARTNER_ACCOUNT_TYPE = 'API_PARTNER';

/** Llave del `pg_advisory_xact_lock` por organización + NIT normalizado. */
export function apiPartnerNitLockKey(organizationId: number, nit: string) {
  return `api_partner_merchant_nit:${organizationId}:${nit}`;
}

/**
 * Serializa, dentro de la transacción `tx`, las escrituras del mismo NIT en la
 * misma organización. Se libera sola al terminar la transacción.
 */
export async function lockApiPartnerNit(
  tx: any,
  organizationId: number,
  nit: string,
): Promise<void> {
  await tx.$executeRawUnsafe(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    apiPartnerNitLockKey(organizationId, nit),
  );
}

/**
 * 409 si el NIT ya es de un comercio de OTRO aliado
 * (`API_PARTNER_MERCHANT_OTHER_PARTNER`) o de otra tienda de esta organización
 * (`API_PARTNER_MERCHANT_DUPLICATE`). `excludeStoreId` es la tienda que se está
 * editando: su propio NIT no cuenta como duplicado.
 */
export async function assertApiPartnerNitAvailable(
  db: any,
  params: { organizationId: number; nit: string; excludeStoreId?: number },
): Promise<void> {
  const { organizationId, nit, excludeStoreId } = params;
  const notSelf =
    excludeStoreId === undefined ? {} : { id: { not: excludeStoreId } };

  const withOtherPartner = await db.stores.findFirst({
    where: {
      tax_id: nit,
      organization_id: { not: organizationId },
      organizations: { account_type: API_PARTNER_ACCOUNT_TYPE },
    },
    select: { id: true },
  });
  if (withOtherPartner) {
    throw new VendixHttpException(
      ErrorCodes.API_PARTNER_MERCHANT_OTHER_PARTNER,
    );
  }

  const alreadyOwn = await db.stores.findFirst({
    where: { tax_id: nit, organization_id: organizationId, ...notSelf },
    select: { id: true },
  });
  if (alreadyOwn) {
    throw new VendixHttpException(ErrorCodes.API_PARTNER_MERCHANT_DUPLICATE);
  }
}

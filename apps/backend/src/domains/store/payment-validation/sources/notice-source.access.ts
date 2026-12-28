import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { mergedDestinationIds, saveDestinationIds, storeSources, StoreSource } from './notice-source.store';

/** Cuentas activas que ve una tienda: propias, de la organización o asignadas. */
export function accountsVisibleTo(storeId: number, organizationId: number | undefined): Record<string, unknown> {
  return {
    status: 'active',
    OR: [
      { store_id: storeId },
      ...(organizationId ? [{ organization_id: organizationId, store_id: null, available_in_all_stores: true }] : []),
      { store_assignments: { some: { store_id: storeId } } },
    ],
  };
}

/** De esas cuentas, las que ve la tienda. */
export async function visibleAccountIds(
  prisma: Pick<StorePrismaService, 'bank_accounts'>,
  storeId: number,
  organizationId: number | undefined,
  ids: number[],
): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const visible: Array<{ id: number }> = await prisma.bank_accounts.findMany({
    where: { id: { in: ids }, ...accountsVisibleTo(storeId, organizationId) },
    select: { id: true },
  });
  return new Set(visible.map((account) => account.id));
}

/**
 * Tiendas activas de la organización que esta persona puede manejar: todas si
 * es la dueña; un administrador, solo las suyas; los demás, ninguna.
 */
export async function manageableStores(prisma: StorePrismaService): Promise<Array<{ id: number; name: string }>> {
  const organizationId = RequestContextService.getOrganizationId();
  const userId = RequestContextService.getUserId();
  if (!organizationId || !RequestContextService.isOwnerOrAdmin()) return [];
  const isOwner = RequestContextService.isOwner() || RequestContextService.hasRole('owner');
  if (!isOwner && !userId) return [];
  return prisma.stores.findMany({
    where: {
      organization_id: organizationId,
      is_active: true,
      ...(isOwner ? {} : { store_users: { some: { user_id: userId } } }),
    },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });
}

/** Un correo que sirve a varias tiendas solo lo cambia quien maneja todas las activas. */
export async function canEditSource(
  prisma: StorePrismaService,
  source: Pick<StoreSource, 'scope' | 'store_ids'>,
): Promise<boolean> {
  if (source.scope !== 'organization') return true;
  const mine = new Set((await manageableStores(prisma)).map((store) => store.id));
  return source.store_ids.every((id) => mine.has(id));
}

export async function assertCanEditSource(
  prisma: StorePrismaService,
  source: Pick<StoreSource, 'scope' | 'store_ids'>,
): Promise<void> {
  if (!(await canEditSource(prisma, source))) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_SOURCE_STORES_FORBIDDEN);
  }
}

/**
 * Las cuentas que cruza una tienda siguen a las de sus correos. `source` trae
 * las de antes del cambio. `tx` va sin alcance: la tienda puede no ser la actual.
 */
export async function syncStoreAccounts(tx: any, storeId: number, source: StoreSource, accountIds: number[]): Promise<void> {
  const visible = [...(await visibleAccountIds(tx, storeId, source.organization_id, accountIds))];
  const settings =
    (await tx.payment_assistant_settings.findFirst({
      where: { store_id: storeId },
      include: { destination_accounts: { select: { bank_account_id: true } } },
    })) ??
    // Nace con todo apagado: cada tienda enciende su asistente.
    (visible.length ? { ...(await tx.payment_assistant_settings.create({ data: { store_id: storeId } })), destination_accounts: [] } : null);
  if (!settings) return;
  const stored: number[] = settings.destination_accounts.map((a: { bank_account_id: number }) => a.bank_account_id);
  const others = (await storeSources(tx, storeId)).filter((other) => other.id !== source.id);
  // Una cuenta cerrada que ya estaba elegida no se pierde por guardar otra cosa.
  const kept = stored.filter((id) => accountIds.includes(id));
  await saveDestinationIds(
    tx,
    storeId,
    settings.id,
    mergedDestinationIds(stored, source.account_ids, [...new Set([...kept, ...visible])], others),
  );
}

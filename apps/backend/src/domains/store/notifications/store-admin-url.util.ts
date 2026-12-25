import type { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';

/** URL absoluta de una ruta del panel sobre el dominio admin de la tienda; `null` sin dominio o con una ruta externa. */
export async function storeAdminUrl(
  prisma: Pick<GlobalPrismaService, 'domain_settings'>,
  store_id: number,
  url: string | null,
): Promise<string | null> {
  if (!url || !url.startsWith('/') || url.startsWith('//') || /\s/.test(url)) {
    return null;
  }
  const domain = await prisma.domain_settings.findFirst({
    where: { store_id, app_type: 'STORE_ADMIN', status: 'active' },
    orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
    select: { hostname: true },
  });
  return domain?.hostname ? `https://${domain.hostname}${url}` : null;
}

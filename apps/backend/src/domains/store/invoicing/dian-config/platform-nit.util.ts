import { readOwnerIdentityNit } from '@common/helpers/fiscal-identity.helper';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { normalizeIssuerNit } from '../utils/cross-tenant-numbering-guard.util';

type UnscopedPrisma = Pick<StorePrismaService, 'withoutScope'>;

/**
 * ¿Es este el NIT con el que emite la plataforma (organización `is_platform`)?
 *
 * Cuenta el de su identidad fiscal y el de sus configuraciones DIAN propias
 * (`store_id` nulo): el alta de la plataforma acepta una configuración antes de
 * completar la identidad. Lee otra cuenta a propósito y solo devuelve sí o no.
 * Sin organización plataforma marcada responde `false` (la regla general sigue).
 */
export async function isPlatformNit(
  prisma: UnscopedPrisma,
  nit: string | null | undefined,
): Promise<boolean> {
  const wanted = normalizeIssuerNit(nit);
  if (!wanted) return false;

  const client = prisma.withoutScope();
  const platform = await client.organizations.findFirst({
    where: { is_platform: true },
    select: { id: true },
  });
  if (!platform) return false;

  const identity = await readOwnerIdentityNit(client, {
    organization_id: platform.id,
    store_id: null,
  });
  if (normalizeIssuerNit(identity.nit) === wanted) return true;

  const configs = await client.dian_configurations.findMany({
    where: { organization_id: platform.id, store_id: null },
    select: { nit: true },
  });
  return configs.some((c) => normalizeIssuerNit(c.nit) === wanted);
}

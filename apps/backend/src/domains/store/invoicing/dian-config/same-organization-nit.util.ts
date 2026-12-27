import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { isPlatformNit } from './platform-nit.util';

type UnscopedPrisma = Pick<StorePrismaService, 'withoutScope'>;

/** Roles que `EnvironmentSwitchService` deja entrar al panel de la organización. */
const ORGANIZATION_PANEL_ROLES = ['owner', 'org_admin'];
const FISCAL_SCOPE_WRITE = 'organization:settings:fiscal_scope:write';
const MAX_MANAGERS = 3;

/** Respuesta del aviso temprano. Nunca lleva ids ni datos de otra organización. */
export interface SameNitCheck {
  /** Otra tienda de ESTA organización ya tiene el NIT en su configuración DIAN. */
  in_use: boolean;
  /** Esta tienda ya lo tenía configurado: editarla no se rechaza. */
  configured_here: boolean;
  store_name: string | null;
  /** La persona puede cambiar el modo fiscal desde el panel de la organización. */
  can_configure_organization: boolean;
  /** Quiénes pueden hacerlo, cuando la persona no puede. */
  organization_managers: string[];
}

export const NIT_NOT_SHARED: SameNitCheck = {
  in_use: false,
  configured_here: false,
  store_name: null,
  can_configure_organization: false,
  organization_managers: [],
};

export const onlyNitDigits = (value: string | null | undefined): string =>
  (value ?? '').replace(/\D/g, '');

/** El mismo texto en el rechazo, en el aviso y en Vex (QUI-1451). */
export function sameNitExplanation(store_name: string | null): string {
  return (
    `Este NIT ya lo usa ${store_name ? `la tienda «${store_name}»` : 'otra tienda de tu organización'}. ` +
    'Ante la DIAN, un NIT es una sola empresa, y tus tiendas son sus establecimientos. ' +
    'Por eso se configura una sola vez, en la organización, y cada tienda recibe su propia numeración.'
  );
}

/**
 * Regla única de «mismo NIT en dos tiendas»: la usan el rechazo
 * (`FISCAL_NIT_DUPLICATE`) y el aviso temprano. Solo mira la organización
 * recibida, y exceptúa el NIT de la plataforma (QUI-1430).
 */
export async function findStoreWithSameNit(
  prisma: UnscopedPrisma,
  organization_id: number,
  store_id: number,
  nit: string | null | undefined,
): Promise<{ store_name: string | null } | null> {
  const digits = onlyNitDigits(nit);
  if (!digits) return null;
  const rows = await prisma.withoutScope().dian_configurations.findMany({
    where: {
      organization_id,
      store_id: { not: null },
      NOT: { store_id },
    },
    select: { nit: true, store_id: true },
  });
  const clash = rows.find((r) => onlyNitDigits(r.nit) === digits);
  if (!clash) return null;
  if (await isPlatformNit(prisma, digits)) return null;
  const store = await prisma.withoutScope().stores.findUnique({
    where: { id: Number(clash.store_id) },
    select: { name: true },
  });
  return { store_name: store?.name ?? null };
}

/** Aviso temprano: la regla de arriba más quién puede resolverlo. */
export async function checkSameNit(
  prisma: UnscopedPrisma,
  params: {
    organization_id: number;
    store_id: number;
    user_id: number | null | undefined;
    nit: string | null | undefined;
  },
): Promise<SameNitCheck> {
  const { organization_id, store_id, user_id, nit } = params;
  const clash = await findStoreWithSameNit(prisma, organization_id, store_id, nit);
  if (!clash) return NIT_NOT_SHARED;

  const client = prisma.withoutScope();
  const [own, managers] = await Promise.all([
    client.dian_configurations.findMany({
      where: { organization_id, store_id },
      select: { nit: true },
    }),
    // Solo asignaciones de toda la organización (`store_id` nulo): son las que
    // quedan al entrar a su panel (QUI-72).
    client.users.findMany({
      where: {
        organization_id,
        state: 'active',
        user_roles: {
          some: {
            store_id: null,
            roles: {
              name: { in: ORGANIZATION_PANEL_ROLES },
              role_permissions: {
                some: { granted: true, permissions: { name: FISCAL_SCOPE_WRITE } },
              },
            },
          },
        },
      },
      select: { id: true, first_name: true, last_name: true },
      orderBy: { id: 'asc' },
    }),
  ]);

  const can_configure = managers.some((m) => m.id === user_id);
  return {
    in_use: true,
    configured_here: own.some((r) => onlyNitDigits(r.nit) === onlyNitDigits(nit)),
    store_name: clash.store_name,
    can_configure_organization: can_configure,
    organization_managers: can_configure
      ? []
      : managers
          .slice(0, MAX_MANAGERS)
          .map((m) => `${m.first_name ?? ''} ${m.last_name ?? ''}`.trim())
          .filter(Boolean),
  };
}

import type { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';

/**
 * Dueños activos de la organización de la tienda, con correo. El rol `owner`
 * cuenta si es el del sistema (`organization_id` nulo) o el de esa misma
 * organización: nunca un rol `owner` de otra organización.
 */
export async function findOwnerEmails(
  prisma: Pick<GlobalPrismaService, 'users'>,
  organization_id: number,
): Promise<string[]> {
  const users = await prisma.users.findMany({
    where: {
      organization_id,
      state: 'active',
      email: { not: null },
      user_roles: {
        some: {
          roles: {
            name: 'owner',
            OR: [{ organization_id: null }, { organization_id }],
          },
        },
      },
    },
    select: { email: true },
    orderBy: { id: 'asc' },
  });
  const emails = users.map((user) => user.email?.trim().toLowerCase() ?? '');
  return [...new Set(emails.filter(Boolean))];
}

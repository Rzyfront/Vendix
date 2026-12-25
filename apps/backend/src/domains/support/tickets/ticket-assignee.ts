import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { PLATFORM_SUPER_ADMIN_ROLE_NAMES } from '../../superadmin/platform-notifications/platform-notification-catalog';

/** Who may receive the ticket: the Vendix team, or the tenant's own staff. */
export type TicketAssigneeTeam =
  | { platform: true }
  | { organization_id: number; store_id?: number | null };

interface AssigneeReader {
  users: {
    findFirst(args: {
      where: Prisma.usersWhereInput;
      select: { id: true };
    }): PromiseLike<{ id: number } | null>;
  };
}

/**
 * The organization and store go written in the filter: `GlobalPrismaService`
 * does not scope `users`, and `OrganizationPrismaService` only by organization.
 */
function assigneeWhere(team: TicketAssigneeTeam): Prisma.usersWhereInput {
  const staff: Prisma.usersWhereInput = {
    state: { not: 'archived' },
    user_roles: { some: { roles: { is: { name: { not: 'customer' } } } } },
  };
  if ('platform' in team) {
    return {
      ...staff,
      OR: [
        { organizations: { is: { is_platform: true } } },
        {
          user_roles: {
            some: {
              roles: { is: { name: { in: PLATFORM_SUPER_ADMIN_ROLE_NAMES } } },
            },
          },
        },
      ],
    };
  }
  return {
    ...staff,
    organization_id: team.organization_id,
    ...(team.store_id
      ? {
          OR: [
            { store_users: { some: { store_id: team.store_id } } },
            { main_store_id: team.store_id },
            // Dueños y administradores atienden todas las tiendas.
            {
              user_roles: {
                some: { roles: { is: { name: { in: ['owner', 'admin'] } } } },
              },
            },
          ],
        }
      : {}),
  };
}

/**
 * 404 unless the person belongs to the team. Keeping who already has the
 * ticket, leaving it unassigned and taking it oneself need no lookup.
 */
export async function assertTicketAssignee(
  prisma: AssigneeReader,
  params: {
    assigneeId: number | null | undefined;
    currentAssigneeId?: number | null;
    actingUserId: number;
    team: TicketAssigneeTeam;
  },
): Promise<void> {
  const { assigneeId, currentAssigneeId, actingUserId, team } = params;
  if (
    assigneeId == null ||
    assigneeId === currentAssigneeId ||
    assigneeId === actingUserId
  ) {
    return;
  }
  const person = await prisma.users.findFirst({
    where: { id: assigneeId, ...assigneeWhere(team) },
    select: { id: true },
  });
  if (!person) {
    throw new VendixHttpException(
      ErrorCodes.SUP_USER_001,
      'No encontramos a esa persona en el equipo.',
    );
  }
}

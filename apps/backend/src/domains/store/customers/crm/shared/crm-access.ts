import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodeEntry, VendixHttpException } from '../../../../../common/errors';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';

/**
 * One rule for the whole store CRM (DECISIONES §6): owner, super admin and
 * whoever can assign (`store:crm_inbox:assign`, i.e. owner/admin roles) see
 * every conversation, task and opportunity of the store. Seller and cashier
 * only see what is assigned to them.
 */
export const CRM_SEE_ALL_PERMISSION = 'store:crm_inbox:assign';
export const CRM_TASKS_READ_ALL_PERMISSION = 'store:crm_tasks:read_all';

export interface CrmViewer {
  store_id: number;
  user_id: number;
  can_see_all: boolean;
  can_see_all_tasks: boolean;
}

/** Who is asking: the part of the request context the CRM rules read. */
export interface CrmAccessContext {
  is_super_admin?: boolean;
  is_owner?: boolean;
  permissions?: string[];
}

/** Owner, super admin or `store:crm_inbox:assign`: every conversation and opportunity. */
export function canSeeAllCrm(context: CrmAccessContext): boolean {
  return (
    !!context.is_super_admin ||
    !!context.is_owner ||
    !!context.permissions?.includes(CRM_SEE_ALL_PERMISSION)
  );
}

/**
 * Every task of the store: whoever sees all the CRM, or has
 * `store:crm_tasks:read_all`. One rule for the Tareas screen and the Agenda.
 */
export function canSeeAllCrmTasks(context: CrmAccessContext): boolean {
  return (
    canSeeAllCrm(context) ||
    !!context.permissions?.includes(CRM_TASKS_READ_ALL_PERMISSION)
  );
}

/**
 * Opportunities a viewer reaches (QUI-1220): see-all reaches every one; a
 * seller reaches the ones they own or help with as auxiliary owner. One rule
 * for the board, the tasks and the customer profile.
 */
export function opportunityVisibility(
  viewer: CrmViewer,
): Prisma.crm_opportunitiesWhereInput {
  return viewer.can_see_all ? {} : opportunityOwnedBy(viewer.user_id);
}

/**
 * QUI-1254 · Profile notes a viewer reaches. See-all reaches every one; a
 * seller or cashier reaches the notes written in the profile and, of the ones
 * written as an internal note in the inbox, only those whose conversation is
 * assigned to them: the same rule the inbox applies to the message.
 */
export function crmNoteVisibility(
  viewer: Pick<CrmViewer, 'user_id' | 'can_see_all'>,
): Prisma.crm_notesWhereInput {
  return viewer.can_see_all
    ? {}
    : {
        OR: [
          { source_conversation_id: null },
          { source_conversation: { assigned_user_id: viewer.user_id } },
        ],
      };
}

/**
 * Tasks a viewer reaches: `can_see_all_tasks` reaches every one; anyone else
 * the ones assigned to them, created by them or where they give support. One
 * rule for the Tareas screen, the Agenda and the board's next task.
 */
export function crmTaskVisibility(viewer: CrmViewer): Prisma.crm_tasksWhereInput {
  return viewer.can_see_all_tasks
    ? {}
    : {
        OR: [
          { assigned_user_id: viewer.user_id },
          { created_by_user_id: viewer.user_id },
          { supporters: { some: { user_id: viewer.user_id } } },
        ],
      };
}

/** Main owner or auxiliary owner of the opportunity. */
export function opportunityOwnedBy(
  userId: number,
): Prisma.crm_opportunitiesWhereInput {
  return {
    OR: [
      { owner_user_id: userId },
      { assignees: { some: { user_id: userId } } },
    ],
  };
}

/** Store and user of the request; `missing` is thrown when there is none. */
export function resolveCrmViewer(missing: ErrorCodeEntry): CrmViewer {
  const context = RequestContextService.getContext();
  if (!context?.store_id || !context.user_id) {
    throw new VendixHttpException(missing);
  }
  return {
    store_id: context.store_id,
    user_id: context.user_id,
    can_see_all: canSeeAllCrm(context),
    can_see_all_tasks: canSeeAllCrmTasks(context),
  };
}

/**
 * "Active staff" of the store: an active user whose role grants `permission`.
 * One definition for checking a user ({@link isActiveStoreStaff}) and for
 * listing them (the task support picker).
 */
export function activeStoreStaffUserWhere(
  permission: string,
): Prisma.usersWhereInput {
  return {
    state: 'active',
    user_roles: {
      some: {
        roles: {
          role_permissions: {
            some: {
              permissions: { name: permission, status: 'active' },
            },
          },
        },
      },
    },
  };
}

/**
 * Active member of the store of the request whose role grants `permission`,
 * so whatever is assigned to them is never invisible to them (and never
 * assigned to a customer). `store_users` is store-scoped by the client.
 */
export async function isActiveStoreStaff(
  prisma: StorePrismaService,
  userId: number,
  permission: string,
): Promise<boolean> {
  const row = await prisma.store_users.findFirst({
    where: { user_id: userId, user: activeStoreStaffUserWhere(permission) },
    select: { id: true },
  });
  return !!row;
}

/** The customer belongs to the store of the request (`store_users` is scoped). */
export async function isStoreCustomer(
  prisma: StorePrismaService,
  customerId: number,
): Promise<boolean> {
  const row = await prisma.store_users.findFirst({
    where: { user_id: customerId },
    select: { id: true },
  });
  return !!row;
}

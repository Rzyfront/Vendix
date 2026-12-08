import { Prisma } from '@prisma/client';
import { normalizeEmail } from '../../common/utils/email.util';

/** Roles that are not the store's staff (shoppers and the platform). */
export const NON_STAFF_ROLES = ['customer', 'super_admin'];

/** Minimal client the lookup needs (an unscoped Prisma client fits). */
export interface StaffLookupDb {
  users: { count(args: { where: Prisma.usersWhereInput }): Promise<number> };
}

/**
 * QUI-1198 (D12, r3 H1 H4 H10): `exclude_recipient` of a send that may reach
 * the store's own team (a flow copy, an invoice sent to an advisor, a staff
 * signer). `true` when the address belongs to a user of the organization with
 * any role other than customer, whatever the user's state: a suspended or
 * inactive employee is still not a customer of the store.
 *
 * The recorder calls it after the send and off its path; a failed lookup
 * records nothing for that copy (see `OutboundEmailLogContext`).
 */
export function staffRecipientExcluder(
  db: StaffLookupDb,
  scope: { organization_id: number } | { store_id: number },
): (address: string) => Promise<boolean> {
  const owner: Prisma.usersWhereInput =
    'organization_id' in scope
      ? { organization_id: scope.organization_id }
      : { organizations: { stores: { some: { id: scope.store_id } } } };
  return async (address) =>
    (await db.users.count({
      where: {
        ...owner,
        // Stored lower-cased: exact match uses `users_email_idx` (r2 H6).
        email: normalizeEmail(address),
        user_roles: { some: { roles: { name: { notIn: NON_STAFF_ROLES } } } },
      },
    })) > 0;
}

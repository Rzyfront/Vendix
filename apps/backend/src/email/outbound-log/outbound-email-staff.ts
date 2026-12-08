import { Prisma } from '@prisma/client';
import { emailEquals, normalizeEmail } from '../../common/utils/email.util';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';

/** Roles that are not the store's staff (shoppers and the platform). */
export const NON_STAFF_ROLES = ['customer', 'super_admin'];

/**
 * Vendix reception mailboxes (inbox replies `bandeja-`, flows `flujos-`,
 * received documents `facturas-`): a copy sent there is never a customer's.
 */
const OWN_RECEPTION_MAILBOX = /^(?:bandeja|flujos|facturas)-[0-9a-f]{32}@[^@\s]+$/;

/** Most staff addresses one store loads for the Reply-To decision (r7 H1). */
export const INTERNAL_ADDRESSES_MAX = 5_000;

/** Minimal client the lookup needs (an unscoped Prisma client fits). */
export interface StaffLookupDb {
  users: { count(args: { where: Prisma.usersWhereInput }): Promise<number> };
  organizations: { count(args: { where: Prisma.organizationsWhereInput }): Promise<number> };
}

/** Client that lists a store's internal addresses. */
export type InternalAddressesDb = Pick<GlobalPrismaService, 'users' | 'organizations'>;

type StaffScope = { organization_id: number } | { store_id: number };

/** `true` for a Vendix reception mailbox; the address is normalized first. */
export function isOwnReceptionMailbox(address: string): boolean {
  return OWN_RECEPTION_MAILBOX.test(normalizeEmail(address));
}

function usersOwner(scope: StaffScope): Prisma.usersWhereInput {
  return 'organization_id' in scope
    ? { organization_id: scope.organization_id }
    : { organizations: { stores: { some: { id: scope.store_id } } } };
}

function organizationOf(scope: StaffScope): Prisma.organizationsWhereInput {
  return 'organization_id' in scope
    ? { id: scope.organization_id }
    : { stores: { some: { id: scope.store_id } } };
}

const STAFF_ROLE: Prisma.usersWhereInput = {
  user_roles: { some: { roles: { name: { notIn: NON_STAFF_ROLES } } } },
};

/**
 * QUI-1198 (D12, r3 H1 H4 H10, r7 H7): `exclude_recipient` of a send that may
 * reach the store's own team (a flow copy, an invoice sent to an advisor, a
 * staff signer). `true` when the address is internal:
 * - a Vendix reception mailbox (no lookup);
 * - a user of the organization with any role other than customer, whatever
 *   the user's state: a suspended or inactive employee is still not a
 *   customer of the store;
 * - the organization's own mailbox (`organizations.email`, e.g. `info@`),
 *   which has no user behind it (r7 H7).
 *
 * The recorder calls it after the send and off its path; a failed lookup
 * records nothing for that copy (see `OutboundEmailLogContext`).
 */
export function staffRecipientExcluder(
  db: StaffLookupDb,
  scope: StaffScope,
): (address: string) => Promise<boolean> {
  const owner = usersOwner(scope);
  const organization = organizationOf(scope);
  return async (address) => {
    if (isOwnReceptionMailbox(address)) return true;
    const isStaff =
      (await db.users.count({
        where: {
          ...owner,
          // Stored lower-cased: exact match uses `users_email_idx` (r2 H6).
          email: normalizeEmail(address),
          ...STAFF_ROLE,
        },
      })) > 0;
    if (isStaff) return true;
    // One organization row: the case-insensitive match never scans the table.
    return (
      (await db.organizations.count({
        where: { ...organization, email: emailEquals(address) },
      })) > 0
    );
  };
}

/**
 * r7 H1: the store's internal addresses (staff of its organization and the
 * organization's mailbox), lower-cased, so the send can decide its Reply-To
 * synchronously. `null` when the list would pass {@link INTERNAL_ADDRESSES_MAX}:
 * the caller then keeps the current Reply-To for every email of the store.
 */
export async function loadStoreInternalAddresses(
  db: InternalAddressesDb,
  storeId: number,
): Promise<ReadonlySet<string> | null> {
  const scope = { store_id: storeId };
  const [staff, organization] = await Promise.all([
    db.users.findMany({
      where: { ...usersOwner(scope), ...STAFF_ROLE },
      select: { email: true },
      take: INTERNAL_ADDRESSES_MAX + 1,
    }),
    db.organizations.findFirst({ where: organizationOf(scope), select: { email: true } }),
  ]);
  if (staff.length > INTERNAL_ADDRESSES_MAX) return null;
  const internal = new Set<string>();
  for (const { email } of [...staff, organization ?? { email: null }]) {
    if (email) internal.add(normalizeEmail(email));
  }
  return internal;
}

/** Synchronous check against a list from {@link loadStoreInternalAddresses}. */
export function isInternalAddress(address: string, internal: ReadonlySet<string>): boolean {
  const normalized = normalizeEmail(address);
  return internal.has(normalized) || OWN_RECEPTION_MAILBOX.test(normalized);
}

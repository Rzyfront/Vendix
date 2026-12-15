import { Prisma, user_state_enum } from '@prisma/client';
import type { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { normalizeEmail } from '../../common/utils/email.util';
import { normalizeE164 } from '../utils/sms.util';

/**
 * QUI-1256: the one rule that decides which customers of a store own a contact
 * of the inbox (a phone or an email). Used by the inbound channels, by the
 * link that runs when a customer is created or edited and by the inbox itself,
 * so the three always agree.
 *
 * Another identifier (e.g. a WhatsApp user name) is a new `kind` here plus its
 * branch in `findStoreCustomersByContact`; the callers do not change.
 */
export type ContactIdentifierKind = 'phone' | 'email';

export interface ContactIdentifier {
  kind: ContactIdentifierKind;
  value: string;
}

/** Global client: every query below carries the store explicitly. */
export type ContactCustomerDb = Pick<GlobalPrismaService, '$queryRaw' | 'users'>;

/** Channels whose `contact_address` is a phone in E.164. */
export const PHONE_CONTACT_CHANNELS = ['whatsapp', 'sms'] as const;

/** Enough to say «one» or «several»; the inbox never lists more than these. */
export const MAX_CONTACT_MATCHES = 10;

/** Shorter numbers are extensions or typos: they never identify anybody. */
const MIN_PHONE_DIGITS = 8;

/** Calling code of a number saved without one (same setting as SMS). */
function defaultCallingCode(): string {
  return (process.env.SNS_SMS_DEFAULT_COUNTRY_CODE || '57').replace(/\D/g, '') || '57';
}

/** Identifier of a conversation, or null when its channel has no contact. */
export function contactIdentifier(
  channel: string,
  address: string | null | undefined,
): ContactIdentifier | null {
  const value = address?.trim();
  if (!value) return null;
  if ((PHONE_CONTACT_CHANNELS as readonly string[]).includes(channel)) {
    return { kind: 'phone', value };
  }
  return channel === 'email' ? { kind: 'email', value } : null;
}

/**
 * Identifier of a phone as a person types it (`300 123 4567`): completed with
 * the default calling code, so it finds the same customers as the contact of
 * a WhatsApp conversation.
 */
export function typedPhoneIdentifier(
  phone: string | null | undefined,
): ContactIdentifier | null {
  const value = normalizeE164(phone, defaultCallingCode()) ?? phone?.trim();
  return value ? { kind: 'phone', value } : null;
}

export function phoneDigits(phone: string | null | undefined): string {
  return (phone ?? '').replace(/\D/g, '');
}

/**
 * Every way a store may have saved this contact number, digits only: with the
 * calling code (`573001234567`, `00573001234567`) or without it
 * (`3001234567`, `03001234567`). Spaces, dashes and `+` are gone before the
 * comparison.
 *
 * A number of the default country only drops ITS calling code, so a US number
 * never matches a Colombian one by its last digits. For other countries the
 * code is unknown, so one to three leading digits may be missing.
 */
export function phoneDigitVariants(
  phone: string | null | undefined,
  callingCode = defaultCallingCode(),
): string[] {
  const full = phoneDigits(phone);
  if (full.length < MIN_PHONE_DIGITS) return [];
  const variants = new Set([full, `00${full}`]);
  const prefixes = full.startsWith(callingCode) ? [callingCode.length] : [1, 2, 3];
  for (const length of prefixes) {
    const national = full.slice(length);
    if (national.length < MIN_PHONE_DIGITS) continue;
    variants.add(national);
    variants.add(`0${national}`);
  }
  return [...variants];
}

/** Whether a saved phone is the number of the contact. */
export function isSamePhone(
  contact: string | null | undefined,
  saved: string | null | undefined,
): boolean {
  const digits = phoneDigits(saved);
  return digits.length > 0 && phoneDigitVariants(contact).includes(digits);
}

/**
 * Customers of THAT store who own the contact, oldest first, up to `limit`.
 * Only users with the `customer` role and a membership in the store; staff,
 * archived customers and customers of other stores never match.
 */
export async function findStoreCustomersByContact(
  prisma: ContactCustomerDb,
  storeId: number,
  contact: ContactIdentifier,
  limit = MAX_CONTACT_MATCHES,
): Promise<number[]> {
  if (contact.kind === 'email') {
    // `users.email` is stored lower-cased, so the exact match on the
    // normalized address uses `users_email_idx`.
    const rows = await prisma.users.findMany({
      where: {
        email: normalizeEmail(contact.value),
        state: { not: user_state_enum.archived },
        store_users: { some: { store_id: storeId } },
        user_roles: { some: { roles: { name: 'customer' } } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map((row) => row.id);
  }

  const variants = phoneDigitVariants(contact.value);
  if (!variants.length) return [];
  // The scan is bounded by `store_users.store_id`.
  const rows = await prisma.$queryRaw<Array<{ user_id: number }>>(
    Prisma.sql`
      SELECT su.user_id
      FROM store_users su
      JOIN users u ON u.id = su.user_id
      WHERE su.store_id = ${storeId}::int
        AND u.phone IS NOT NULL
        AND u.state IS DISTINCT FROM 'archived'
        AND regexp_replace(u.phone, '\\D', '', 'g') IN (${Prisma.join(variants)})
        AND EXISTS (
          SELECT 1
          FROM user_roles ur
          JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id AND r.name = 'customer'
        )
      ORDER BY su.user_id
      LIMIT ${limit}
    `,
  );
  return rows.map((row) => Number(row.user_id));
}

export interface SingleContactMatch {
  customer_id: number | null;
  /** Two or more customers share the contact: nobody is chosen. */
  ambiguous: boolean;
}

/** The customer who owns the contact, only when exactly one matches. */
export async function findOnlyStoreCustomer(
  prisma: ContactCustomerDb,
  storeId: number,
  contact: ContactIdentifier,
): Promise<SingleContactMatch> {
  const ids = await findStoreCustomersByContact(prisma, storeId, contact, 2);
  return {
    customer_id: ids.length === 1 ? ids[0] : null,
    ambiguous: ids.length > 1,
  };
}

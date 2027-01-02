import { Prisma } from '@prisma/client';

/**
 * Customer contact permissions (QUI-1217).
 *
 * Two permissions are asked wherever a customer is created or edited:
 * - «Permiso para comunicarnos contigo» (`contact_consent`): marketing by
 *   WhatsApp, SMS and email at once.
 * - «Publicidad inteligente a tu medida» (`smart_ads_consent`): smart systems
 *   that tailor the advertising the customer receives.
 *
 * Every change is written to `crm_consent_events` (decision 8B): who, when,
 * from where. Service messages (orders, invoices, bookings) never depend on
 * these permissions.
 */

export type ConsentValue = 'unknown' | 'opted_in' | 'opted_out';
export type ConsentKind = 'whatsapp' | 'sms' | 'email' | 'ai_ads';

/**
 * DECISION 7C (Rafael, 13-dic): customers with no recorded answer
 * (`unknown`) count as ACCEPTED for WhatsApp marketing and smart ads.
 * Meta requires explicit opt-in for WhatsApp marketing: set this to
 * `'opted_out'` to require an explicit «sí». No stored row is rewritten,
 * so the switch is reversible at any time.
 */
export const UNKNOWN_CONSENT_COUNTS_AS: Exclude<ConsentValue, 'unknown'> = 'opted_in';

export const CONSENT_KINDS: readonly ConsentKind[] = ['whatsapp', 'sms', 'email', 'ai_ads'];

/** Where a permission change came from (`crm_consent_events.source`). */
export const CONSENT_SOURCES = [
  'checkout',
  'customer_register',
  'customer_form',
  'pos',
  'import',
  'crm_profile',
  'whatsapp_keyword',
  'whatsapp_button',
  'unsubscribe_link',
  // QUI-1411: edición masiva; de dónde salió la autorización va en `note`.
  'bulk_edit',
  // QUI-1492: al activar la tarjeta de fidelidad o desde «Mis datos».
  'loyalty_signup',
] as const;
export type ConsentSource = (typeof CONSENT_SOURCES)[number];

/** Sources a customer form may declare (`CreateCustomerDto.consent_source`). */
export const CUSTOMER_FORM_CONSENT_SOURCES = ['customer_form', 'pos', 'import'] as const;
export type CustomerFormConsentSource = (typeof CUSTOMER_FORM_CONSENT_SOURCES)[number];

const COLUMN: Record<ConsentKind, 'whatsapp_consent' | 'sms_consent' | 'email_consent' | 'ai_ads_consent'> = {
  whatsapp: 'whatsapp_consent',
  sms: 'sms_consent',
  email: 'email_consent',
  ai_ads: 'ai_ads_consent',
};

export type ConsentChanges = Partial<Record<ConsentKind, ConsentValue>>;

/**
 * Whether a stored value allows marketing that needs a «sí» (WhatsApp, smart
 * ads). `unknown` follows UNKNOWN_CONSENT_COUNTS_AS (decision 7C).
 */
export function consentGranted(value: string | null | undefined): boolean {
  if (value === 'opted_in') return true;
  if (value === 'opted_out') return false;
  return UNKNOWN_CONSENT_COUNTS_AS === 'opted_in';
}

/** The two form permissions people see, as stored channel values. */
export interface ConsentPermissions {
  contact_consent?: boolean | null;
  smart_ads_consent?: boolean | null;
}

/** Absent (or null) permissions are left unchanged. */
export function changesFromPermissions(permissions: ConsentPermissions | null | undefined): ConsentChanges {
  const changes: ConsentChanges = {};
  if (!permissions) return changes;
  const value = (granted: boolean): ConsentValue => (granted ? 'opted_in' : 'opted_out');
  if (typeof permissions.contact_consent === 'boolean') {
    const contact = value(permissions.contact_consent);
    changes.whatsapp = contact;
    changes.sms = contact;
    changes.email = contact;
  }
  if (typeof permissions.smart_ads_consent === 'boolean') {
    changes.ai_ads = value(permissions.smart_ads_consent);
  }
  return changes;
}

/** Form view of the stored values (unknown follows decision 7C). */
export function permissionsFromRow(row: {
  whatsapp_consent: string;
  ai_ads_consent: string;
}): { contact_consent: boolean; smart_ads_consent: boolean } {
  return {
    contact_consent: consentGranted(row.whatsapp_consent),
    smart_ads_consent: consentGranted(row.ai_ads_consent),
  };
}

type ConsentRow = {
  id: number;
  whatsapp_consent: ConsentValue;
  sms_consent: ConsentValue;
  email_consent: ConsentValue;
  ai_ads_consent: ConsentValue;
};

/** The Prisma delegates the recorder needs (global, scoped or a transaction). */
export interface ConsentDb {
  store_users: {
    findFirst(args: {
      where: { store_id: number; user_id: number };
      select: Record<keyof ConsentRow, true>;
    }): PromiseLike<ConsentRow | null>;
    update(args: { where: { id: number }; data: Prisma.store_usersUncheckedUpdateInput }): PromiseLike<unknown>;
  };
  crm_consent_events: {
    createMany(args: { data: Prisma.crm_consent_eventsCreateManyInput[] }): PromiseLike<unknown>;
  };
  /**
   * Present on a client (global, scoped), absent on a transaction: a client
   * runs the recorder in its own transaction so a value never changes
   * without its history row.
   */
  $transaction?(fn: (tx: unknown) => Promise<ConsentKind[]>): PromiseLike<ConsentKind[]>;
}

export interface RecordConsentInput {
  store_id: number;
  customer_id: number;
  changes: ConsentChanges;
  source: ConsentSource;
  actor_user_id?: number | null;
  note?: string | null;
  at?: Date;
}

/**
 * Applies the changed permissions to the customer's `store_users` row and
 * appends one history row per permission that actually changed. Unchanged
 * values write nothing. Returns the permissions that changed. The value and
 * its history are written atomically: given a client, the recorder opens its
 * own transaction; given a transaction, it joins it.
 */
export async function recordConsentChanges(db: ConsentDb, input: RecordConsentInput): Promise<ConsentKind[]> {
  if (!CONSENT_KINDS.some((kind) => input.changes[kind] !== undefined)) return [];
  if (typeof db.$transaction === 'function') {
    return db.$transaction((tx) => applyConsentChanges(tx as ConsentDb, input));
  }
  return applyConsentChanges(db, input);
}

async function applyConsentChanges(db: ConsentDb, input: RecordConsentInput): Promise<ConsentKind[]> {
  const requested = CONSENT_KINDS.filter((kind) => input.changes[kind] !== undefined);
  const row = await db.store_users.findFirst({
    where: { store_id: input.store_id, user_id: input.customer_id },
    select: { id: true, whatsapp_consent: true, sms_consent: true, email_consent: true, ai_ads_consent: true },
  });
  if (!row) return [];

  const changed = requested.filter((kind) => row[COLUMN[kind]] !== input.changes[kind]);
  if (!changed.length) return [];

  const at = input.at ?? new Date();
  const data: Prisma.store_usersUncheckedUpdateInput = {
    consent_updated_at: at,
    consent_source: input.source,
  };
  for (const kind of changed) data[COLUMN[kind]] = input.changes[kind];
  await db.store_users.update({ where: { id: row.id }, data });
  await db.crm_consent_events.createMany({
    data: changed.map((kind) => ({
      store_id: input.store_id,
      customer_id: input.customer_id,
      consent: kind,
      previous_value: row[COLUMN[kind]],
      new_value: input.changes[kind] as ConsentValue,
      source: input.source,
      actor_user_id: input.actor_user_id ?? null,
      note: input.note ? input.note.slice(0, 200) : null,
      created_at: at,
    })),
  });
  return changed;
}

/** Yes/no cell of an import file («Sí», «No», «x», «1», «true»…); otherwise undefined. */
export function parseConsentCell(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== 'string') return undefined;
  const normalized = value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim()
    .toLowerCase();
  if (['si', 's', 'x', '1', 'true', 'verdadero', 'yes', 'y', 'acepta', 'aceptado'].includes(normalized)) return true;
  if (['no', 'n', '0', 'false', 'falso', 'rechaza', 'rechazado'].includes(normalized)) return false;
  return undefined;
}

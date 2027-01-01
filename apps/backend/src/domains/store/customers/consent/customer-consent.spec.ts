import {
  changesFromPermissions,
  consentGranted,
  ConsentDb,
  parseConsentCell,
  permissionsFromRow,
  recordConsentChanges,
  UNKNOWN_CONSENT_COUNTS_AS,
} from './customer-consent';

function fakeDb(row: Record<string, unknown> | null) {
  const db = {
    store_users: {
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue({}),
    },
    crm_consent_events: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  return db as typeof db & ConsentDb;
}

const ROW = {
  id: 9,
  whatsapp_consent: 'unknown',
  sms_consent: 'unknown',
  email_consent: 'opted_in',
  ai_ads_consent: 'unknown',
};

describe('customer consent (QUI-1217)', () => {
  it.each([['Verdadero', true], ['Y', true], ['FALSO', false], ['n', false]])('reads «%s» of a file as %s', (cell, value) => {
    expect(parseConsentCell(cell)).toBe(value);
  });

  it('decision 7C: customers without data count as accepted', () => {
    expect(UNKNOWN_CONSENT_COUNTS_AS).toBe('opted_in');
    expect(consentGranted('unknown')).toBe(true);
    expect(consentGranted('opted_in')).toBe(true);
    expect(consentGranted('opted_out')).toBe(false);
  });

  it('maps the contact permission to the three channels and smart ads to ai_ads', () => {
    expect(changesFromPermissions({ contact_consent: false, smart_ads_consent: true })).toEqual({
      whatsapp: 'opted_out',
      sms: 'opted_out',
      email: 'opted_out',
      ai_ads: 'opted_in',
    });
    expect(changesFromPermissions({ smart_ads_consent: null })).toEqual({});
    expect(changesFromPermissions(undefined)).toEqual({});
  });

  it('shows unknown values as checked on forms', () => {
    expect(permissionsFromRow({ whatsapp_consent: 'unknown', ai_ads_consent: 'opted_out' })).toEqual({
      contact_consent: true,
      smart_ads_consent: false,
    });
  });

  it('writes only the permissions that changed, with one history row each', async () => {
    const db = fakeDb(ROW);
    const at = new Date('2026-12-13T10:00:00Z');
    const changed = await recordConsentChanges(db, {
      store_id: 1,
      customer_id: 5,
      changes: changesFromPermissions({ contact_consent: true }),
      source: 'pos',
      actor_user_id: 3,
      at,
    });

    expect(changed).toEqual(['whatsapp', 'sms']);
    expect(db.store_users.update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: { consent_updated_at: at, consent_source: 'pos', whatsapp_consent: 'opted_in', sms_consent: 'opted_in' },
    });
    expect(db.crm_consent_events.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ consent: 'whatsapp', previous_value: 'unknown', new_value: 'opted_in', source: 'pos', actor_user_id: 3, store_id: 1, customer_id: 5 }),
        expect.objectContaining({ consent: 'sms', previous_value: 'unknown', new_value: 'opted_in', source: 'pos' }),
      ],
    });
  });

  it('writes nothing when nothing changes or the customer is not in the store', async () => {
    const same = fakeDb(ROW);
    expect(await recordConsentChanges(same, { store_id: 1, customer_id: 5, changes: { email: 'opted_in' }, source: 'crm_profile' })).toEqual([]);
    expect(same.store_users.update).not.toHaveBeenCalled();
    expect(same.crm_consent_events.createMany).not.toHaveBeenCalled();

    const missing = fakeDb(null);
    expect(await recordConsentChanges(missing, { store_id: 1, customer_id: 5, changes: { email: 'opted_out' }, source: 'import' })).toEqual([]);
    expect(missing.store_users.update).not.toHaveBeenCalled();

    const empty = fakeDb(ROW);
    expect(await recordConsentChanges(empty, { store_id: 1, customer_id: 5, changes: {}, source: 'import' })).toEqual([]);
    expect(empty.store_users.findFirst).not.toHaveBeenCalled();
  });

  it('given a client, writes the value and its history inside one transaction (no partial write)', async () => {
    const tx = fakeDb(ROW);
    const client = {
      store_users: { findFirst: jest.fn(), update: jest.fn() },
      crm_consent_events: { createMany: jest.fn() },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tx)),
    };
    const changed = await recordConsentChanges(client as unknown as ConsentDb, {
      store_id: 1,
      customer_id: 5,
      changes: { whatsapp: 'opted_out' },
      source: 'whatsapp_keyword',
    });
    expect(changed).toEqual(['whatsapp']);
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.store_users.update).toHaveBeenCalled();
    expect(tx.crm_consent_events.createMany).toHaveBeenCalled();
    expect(client.store_users.update).not.toHaveBeenCalled();
    expect(client.crm_consent_events.createMany).not.toHaveBeenCalled();

    // A failure writing the history rejects the whole transaction.
    const failing = fakeDb(ROW);
    failing.crm_consent_events.createMany.mockRejectedValueOnce(new Error('db down'));
    const rollback = { ...client, $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(failing)) };
    await expect(
      recordConsentChanges(rollback as unknown as ConsentDb, {
        store_id: 1,
        customer_id: 5,
        changes: { whatsapp: 'opted_out' },
        source: 'whatsapp_keyword',
      }),
    ).rejects.toThrow('db down');
  });

  it('no requested change opens no transaction', async () => {
    const client = { ...fakeDb(ROW), $transaction: jest.fn() };
    expect(await recordConsentChanges(client as unknown as ConsentDb, { store_id: 1, customer_id: 5, changes: {}, source: 'import' })).toEqual([]);
    expect(client.$transaction).not.toHaveBeenCalled();
  });
});

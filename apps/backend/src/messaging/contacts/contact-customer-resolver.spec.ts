import {
  contactIdentifier,
  conversationContacts,
  findOnlyStoreCustomer,
  findStoreCustomersByContact,
  isSamePhone,
  phoneDigitVariants,
  typedPhoneIdentifier,
} from './contact-customer-resolver';

const CONTACT = '+573001234567';

function db(phoneRows: number[] = [], emailRows: number[] = []) {
  return {
    $queryRaw: jest.fn().mockResolvedValue(phoneRows.map((user_id) => ({ user_id }))),
    users: { findMany: jest.fn().mockResolvedValue(emailRows.map((id) => ({ id }))) },
  };
}

describe('contact-customer-resolver (QUI-1256)', () => {
  describe('isSamePhone', () => {
    it.each([
      '+573001234567',
      '573001234567',
      '00573001234567',
      '3001234567',
      '03001234567',
      '300 123 4567',
      '(300) 123-4567',
      '+57 300 123 4567',
      '+57-300-123-4567',
    ])('a customer saved as «%s» is the contact +573001234567', (saved) => {
      expect(isSamePhone(CONTACT, saved)).toBe(true);
    });

    it.each([
      ['another number', '3001234568'],
      ['a shorter number with the same ending', '1234567'],
      ['a number that only shares the last digits', '+13001234567'],
      ['no digits', 'sin teléfono'],
      ['nothing', null],
    ])('%s is not', (_name, saved) => {
      expect(isSamePhone(CONTACT, saved)).toBe(false);
    });

    it('a foreign contact matches its number saved with or without its calling code', () => {
      expect(isSamePhone('+13055551234', '+1 305 555 1234')).toBe(true);
      expect(isSamePhone('+13055551234', '305 555 1234')).toBe(true);
      expect(isSamePhone('+13055551234', '+573055551234')).toBe(false);
    });

    it('a contact too short to identify anybody matches nothing', () => {
      expect(phoneDigitVariants('+12345')).toEqual([]);
      expect(isSamePhone('+12345', '12345')).toBe(false);
    });
  });

  it('a phone typed without the calling code finds the customers saved with it', () => {
    expect(typedPhoneIdentifier('300 123 4567')).toEqual({ kind: 'phone', value: CONTACT });
    expect(typedPhoneIdentifier('  ')).toBeNull();
  });

  it('the identifier comes from the channel of the conversation', () => {
    expect(contactIdentifier('whatsapp', CONTACT)).toEqual({ kind: 'phone', value: CONTACT });
    expect(contactIdentifier('sms', CONTACT)).toEqual({ kind: 'phone', value: CONTACT });
    expect(contactIdentifier('email', 'ana@correo.co')).toEqual({
      kind: 'email',
      value: 'ana@correo.co',
    });
    expect(contactIdentifier('internal_note', 'x')).toBeNull();
    expect(contactIdentifier('whatsapp', ' ')).toBeNull();
  });

  describe('findStoreCustomersByContact', () => {
    it('searches a phone only among the active customers of that store', async () => {
      const prisma = db([42]);
      await expect(
        findStoreCustomersByContact(prisma as never, 10, { kind: 'phone', value: CONTACT }),
      ).resolves.toEqual([42]);
      const sql = prisma.$queryRaw.mock.calls[0][0];
      expect(sql.values[0]).toBe(10);
      expect(sql.values).toEqual(expect.arrayContaining(['573001234567', '3001234567']));
      expect(sql.sql).toContain('su.store_id =');
      expect(sql.sql).toContain("u.state IS DISTINCT FROM 'archived'");
      expect(sql.sql).toContain("r.name = 'customer'");
      expect(sql.sql).toContain("regexp_replace(u.phone, '\\D', '', 'g')");
    });

    it('searches an email in any case, only among the active customers of that store', async () => {
      const prisma = db([], [55]);
      await expect(
        findStoreCustomersByContact(prisma as never, 10, {
          kind: 'email',
          value: '  Ana@Correo.CO ',
        }),
      ).resolves.toEqual([55]);
      expect(prisma.users.findMany.mock.calls[0][0].where).toEqual({
        email: 'ana@correo.co',
        state: { not: 'archived' },
        store_users: { some: { store_id: 10 } },
        user_roles: { some: { roles: { name: 'customer' } } },
      });
    });

    it('does not query for a contact that cannot identify anybody', async () => {
      const prisma = db([42]);
      await expect(
        findStoreCustomersByContact(prisma as never, 10, { kind: 'phone', value: '+123' }),
      ).resolves.toEqual([]);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['nobody', [], { customer_id: null, ambiguous: false }],
    ['exactly one', [42], { customer_id: 42, ambiguous: false }],
    ['two customers', [42, 43], { customer_id: null, ambiguous: true }],
  ])('findOnlyStoreCustomer with %s', async (_name, rows, expected) => {
    await expect(
      findOnlyStoreCustomer(db(rows) as never, 10, { kind: 'phone', value: CONTACT }),
    ).resolves.toEqual(expected);
  });

  describe('WhatsApp user (QUI-1257)', () => {
    it('a user id of Meta is never taken as a phone', () => {
      expect(contactIdentifier('whatsapp', 'CO.13491208655302741918')).toBeNull();
    });

    it('the phone goes first and the user name after; only on WhatsApp', () => {
      const username = { kind: 'whatsapp_username', value: 'laura.g' };
      expect(
        conversationContacts({ channel: 'whatsapp', contact_address: CONTACT, contact_username: 'laura.g' }),
      ).toEqual([{ kind: 'phone', value: CONTACT }, username]);
      expect(
        conversationContacts({ channel: 'whatsapp', contact_address: 'CO.1', contact_username: 'laura.g' }),
      ).toEqual([username]);
      expect(
        conversationContacts({ channel: 'email', contact_address: 'a@b.co', contact_username: 'laura.g' }),
      ).toEqual([{ kind: 'email', value: 'a@b.co' }]);
    });

    it('searches the user name, with «@» or capitals, only among the active customers of that store', async () => {
      const prisma = db([], [8]);
      await expect(
        findStoreCustomersByContact(prisma as never, 10, {
          kind: 'whatsapp_username',
          value: '@Laura.G',
        }),
      ).resolves.toEqual([8]);
      expect(prisma.users.findMany.mock.calls[0][0].where).toEqual({
        state: { not: 'archived' },
        store_users: { some: { store_id: 10, whatsapp_username: 'laura.g' } },
        user_roles: { some: { roles: { name: 'customer' } } },
      });
    });
  });
});

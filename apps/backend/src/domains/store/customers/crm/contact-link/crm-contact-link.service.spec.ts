import { CrmContactLinkListener } from './crm-contact-link.listener';
import { CrmContactLinkService } from './crm-contact-link.service';
import { PersonInput, Row, STORE_A, STORE_B, testDb } from '../../../../../testing/crm-contact-link.test-db';

const PHONE = '+573001234567';
const LAURA: PersonInput = {
  id: 4,
  stores: [STORE_A],
  phone: '300 123 4567',
  email: 'laura@correo.co',
};

const whatsapp = (id: number, store_id = STORE_A, extra: Row = {}): Row => ({
  id,
  store_id,
  channel: 'whatsapp',
  contact_address: PHONE,
  ...extra,
});
const email = (id: number, store_id = STORE_A, extra: Row = {}): Row => ({
  id,
  store_id,
  channel: 'email',
  contact_address: 'laura@correo.co',
  ...extra,
});

function build(people: PersonInput[], conversations: Row[], messages: Row[] = []) {
  const db = testDb(people, conversations, messages);
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const service = new CrmContactLinkService(db.prisma as never, events as never);
  return { ...db, events, service };
}

describe('CrmContactLinkService (QUI-1256)', () => {
  describe('linkCustomerConversations: a customer is registered or edited', () => {
    it('links the WhatsApp and email conversations that were waiting and tells the open inboxes', async () => {
      const t = build([LAURA], [
        whatsapp(1, STORE_A, { assigned_user_id: 7, status: 'closed' }),
        email(2),
      ]);

      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(2);

      expect(t.customerOf(1)).toBe(4);
      expect(t.customerOf(2)).toBe(4);
      expect(t.events.publish).toHaveBeenCalledWith({
        type: 'crm.conversation',
        store_id: STORE_A,
        conversation_id: 1,
        assigned_user_id: 7,
        status: 'closed',
      });
      expect(t.events.publish).toHaveBeenCalledTimes(2);
    });

    it('never links a conversation of another store with the same phone and email', async () => {
      const t = build([LAURA], [whatsapp(1, STORE_B), email(2, STORE_B)]);

      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(0);

      expect(t.customerOf(1)).toBeNull();
      expect(t.customerOf(2)).toBeNull();
      expect(t.events.publish).not.toHaveBeenCalled();
    });

    it('ignores a customer who does not belong to the store', async () => {
      const t = build([{ ...LAURA, stores: [STORE_B] }], [whatsapp(1)]);
      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(0);
      expect(t.customerOf(1)).toBeNull();
    });

    it('another store having a customer with the same phone does not make it ambiguous', async () => {
      const t = build([LAURA, { ...LAURA, id: 5, stores: [STORE_B] }], [whatsapp(1)]);
      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(1);
      expect(t.customerOf(1)).toBe(4);
    });

    it('leaves it unlinked when two customers of the store share the phone', async () => {
      const t = build([LAURA, { ...LAURA, id: 5, phone: PHONE, email: null }], [
        whatsapp(1),
        email(2),
      ]);

      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(1);

      expect(t.customerOf(1)).toBeNull();
      // The email is only Laura's.
      expect(t.customerOf(2)).toBe(4);
    });

    it('never replaces the customer somebody linked by hand', async () => {
      const t = build([LAURA], [whatsapp(1, STORE_A, { customer_id: 99 })]);
      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(0);
      expect(t.customerOf(1)).toBe(99);
    });

    it('a conversation linked by hand between the search and the write is not replaced either', async () => {
      const t = build([LAURA], [whatsapp(1)]);
      const { findMany } = t.prisma.crm_conversations;
      const search = findMany.getMockImplementation()!;
      findMany.mockImplementation(async (args: Row) => {
        const found = (await search(args)).map((row) => ({ ...row }));
        t.rows[0].customer_id = 99;
        return found;
      });

      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(0);

      expect(t.customerOf(1)).toBe(99);
      expect(t.events.publish).not.toHaveBeenCalled();
    });

    it.each([
      ['a phone that only shares its last digits', { phone: '+1 300 123 4567', email: null }],
      ['a phone with too few digits', { phone: '4567', email: null }],
      ['no phone or email', { phone: null, email: null }],
      ['an archived customer', { state: 'archived' }],
      ['a staff user', { role: 'employee' }],
    ])('links nothing with %s', async (_name, change) => {
      const t = build([{ ...LAURA, ...change }], [whatsapp(1), email(2)]);
      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(0);
    });

    it('gives the customer the ad that opened the chat, and the link stays if that fails', async () => {
      const t = build([LAURA], [
        whatsapp(1, STORE_A, { ad_id: 70, ad_referred_at: new Date('2027-01-02T00:00:00Z') }),
      ]);
      t.prisma.store_users.updateMany.mockRejectedValue(new Error('db down'));

      await expect(t.service.linkCustomerConversations(STORE_A, 4)).resolves.toBe(1);

      expect(t.prisma.store_users.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { store_id: STORE_A, user_id: 4, crm_source: null },
        }),
      );
      expect(t.customerOf(1)).toBe(4);
      expect(t.events.publish).toHaveBeenCalledTimes(1);
    });
  });

  describe('linkByContact: opening a conversation without a customer', () => {
    it('links the only match', async () => {
      const t = build([LAURA], [whatsapp(1)]);
      await expect(t.service.linkByContact(STORE_A, 1)).resolves.toEqual({
        linked: true,
        matches: [],
      });
      expect(t.customerOf(1)).toBe(4);
    });

    it('offers the candidates of the store, and only those, when several match', async () => {
      const t = build(
        [LAURA, { ...LAURA, id: 5, phone: PHONE }, { ...LAURA, id: 6, stores: [STORE_B] }],
        [whatsapp(1)],
      );
      const result = await t.service.linkByContact(STORE_A, 1);
      expect(result.linked).toBe(false);
      expect(result.matches.map((match) => match.id)).toEqual([4, 5]);
      expect(t.customerOf(1)).toBeNull();
    });

    it('a conversation of another store is not read', async () => {
      const t = build([LAURA], [whatsapp(1, STORE_B)]);
      await expect(t.service.linkByContact(STORE_A, 1)).resolves.toEqual({
        linked: false,
        matches: [],
      });
    });

    it('an email from an unverified sender is offered, not linked (QUI-1198 r7 H8)', async () => {
      const unverified = { conversation_id: 1, channel: 'email', direction: 'inbound', sender_verified: false };
      const t = build([LAURA], [email(1)], [unverified]);
      const result = await t.service.linkByContact(STORE_A, 1);
      expect(result).toMatchObject({ linked: false, matches: [{ id: 4 }] });

      const verified = build([LAURA], [email(1)], [{ ...unverified, sender_verified: true }]);
      await expect(verified.service.linkByContact(STORE_A, 1)).resolves.toMatchObject({
        linked: true,
      });
    });
  });

  it('linkTo does not replace a customer', async () => {
    const t = build([LAURA], [whatsapp(1, STORE_A, { customer_id: 99 }), whatsapp(2)]);
    await expect(t.service.linkTo(STORE_A, 1, 4)).resolves.toBe(false);
    await expect(t.service.linkTo(STORE_A, 2, 4)).resolves.toBe(true);
    expect(t.customerOf(1)).toBe(99);
    expect(t.customerOf(2)).toBe(4);
  });
});

describe('CrmContactLinkListener (QUI-1256)', () => {
  const listenerOf = (link: jest.Mock) =>
    new CrmContactLinkListener({ linkCustomerConversations: link } as never);

  it('listens to a new customer, an updated one and a changed contact', () => {
    const metadata = Reflect.getMetadata(
      'EVENT_LISTENER_METADATA',
      CrmContactLinkListener.prototype.handle,
    ) as Array<{ event: string }>;
    expect(metadata.map((item) => item.event).sort()).toEqual([
      'customer.contact_changed',
      'customer.created',
      'customer.updated',
    ]);
  });

  it('links with the store and the customer of the event', async () => {
    const link = jest.fn().mockResolvedValue(1);
    await listenerOf(link).handle({ store_id: STORE_A, customer_id: 4 });
    expect(link).toHaveBeenCalledWith(STORE_A, 4);
  });

  it('does nothing without a store or a customer, and never throws back', async () => {
    const link = jest.fn().mockRejectedValue(new Error('db down'));
    await listenerOf(link).handle({ customer_id: 4 });
    await listenerOf(link).handle({ store_id: STORE_A });
    expect(link).not.toHaveBeenCalled();
    await expect(
      listenerOf(link).handle({ store_id: STORE_A, customer_id: 4 }),
    ).resolves.toBeUndefined();
  });

  describe('WhatsApp user (QUI-1257)', () => {
    const BY_USER: PersonInput = { id: 8, stores: [STORE_A], whatsapp_username: 'laura.g' };
    const hidden = (id: number, store_id = STORE_A, extra: Row = {}) =>
      whatsapp(id, store_id, {
        contact_address: `CO.${id}`,
        contact_username: 'laura.g',
        ...extra,
      });

    it('registering the user name links the chat that was waiting, never the one of another store', async () => {
      const t = build([BY_USER], [hidden(1), hidden(2, STORE_B)]);
      await expect(t.service.linkCustomerConversations(STORE_A, 8)).resolves.toBe(1);
      expect(t.customerOf(1)).toBe(8);
      expect(t.customerOf(2)).toBeNull();
    });

    it('a customer of another store with the same user name is not linked', async () => {
      const t = build([{ ...BY_USER, stores: [STORE_B] }], [hidden(1)]);
      await expect(t.service.linkByContact(STORE_A, 1)).resolves.toEqual({
        linked: false,
        matches: [],
      });
      expect(t.customerOf(1)).toBeNull();
    });

    it('opening the chat links its only customer', async () => {
      const t = build([BY_USER], [hidden(1)]);
      await expect(t.service.linkByContact(STORE_A, 1)).resolves.toMatchObject({ linked: true });
      expect(t.customerOf(1)).toBe(8);
    });

    it('never replaces the customer somebody linked by hand', async () => {
      const t = build([BY_USER], [hidden(1, STORE_A, { customer_id: 99 })]);
      await expect(t.service.linkCustomerConversations(STORE_A, 8)).resolves.toBe(0);
      expect(t.customerOf(1)).toBe(99);
    });

    it('a chat whose phone belongs to somebody else stays with the owner of the phone', async () => {
      const t = build([LAURA, BY_USER], [
        whatsapp(1, STORE_A, { contact_username: 'laura.g' }),
      ]);
      await expect(t.service.linkCustomerConversations(STORE_A, 8)).resolves.toBe(0);
      await expect(t.service.linkByContact(STORE_A, 1)).resolves.toMatchObject({ linked: true });
      expect(t.customerOf(1)).toBe(4);
    });
  });
});

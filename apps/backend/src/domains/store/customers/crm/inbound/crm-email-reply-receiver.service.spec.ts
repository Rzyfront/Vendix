// The shared node_modules of the worktrees lacks mailparser (plan D31): the
// MIME service is replaced by a mock below, so a virtual module is enough.
jest.mock('mailparser', () => ({ MailParser: class MailParser {} }), { virtual: true });

import { BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Readable } from 'node:stream';
import {
  CRM_EMAIL_INBOUND_PROVIDER,
  CrmEmailReplyReceiverService,
  REPLY_DAILY_MAX_ATTACHMENT_BYTES,
  REPLY_DAILY_MAX_MESSAGES,
} from './crm-email-reply-receiver.service';
import type { CrmEmailReplyDelivery } from './crm-email-reply.types';

const DOMAIN = 'recepcion.vendix.online';
const BOX_A = 'bandeja-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BOX_B = 'bandeja-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const STORE_A = 10;
const STORE_B = 20;
const CUSTOMER_A = 4;

type Row = Record<string, any>;

/**
 * In-memory stand-in for `GlobalPrismaService` (no tenant scope: the receiver
 * names the store of the mailbox in every query, and the spec checks it).
 */
function setup(
  mail: Partial<{ sender: string; subject: string; text: string; thread_message_ids: string[]; auto_reply: boolean; parts: Row[] }> = {},
  options: { redis?: unknown } = {},
) {
  const mailboxes: Row[] = [
    { id: 1, store_id: STORE_A, local_part: BOX_A, domain: DOMAIN },
    { id: 2, store_id: STORE_B, local_part: BOX_B, domain: DOMAIN },
  ];
  const conversations: Row[] = [
    { id: 100, store_id: STORE_A, channel: 'email', contact_address: 'ana@correo.co', customer_id: CUSTOMER_A, assigned_user_id: 3, status: 'closed', closed_at: new Date('2026-12-01'), unread_count: 0, last_message_at: new Date('2026-12-01'), last_inbound_at: null },
    { id: 200, store_id: STORE_B, channel: 'email', contact_address: 'ana@correo.co', customer_id: null, assigned_user_id: null, status: 'closed', closed_at: null, unread_count: 0, last_message_at: null, last_inbound_at: null },
  ];
  const messages: Row[] = [
    { id: 1, store_id: STORE_A, conversation_id: 100, channel: 'email', direction: 'outbound', provider: 'ses_email', provider_message_id: '0100abc-ses', provider_message_id_alt: '<pedido-1@vendix.online>' },
    { id: 2, store_id: STORE_B, conversation_id: 200, channel: 'email', direction: 'outbound', provider: 'ses_email', provider_message_id: 'ses-b', provider_message_id_alt: '<factura-b@vendix.online>' },
  ];
  const attachments: Row[] = [];
  let nextId = 1000;

  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, wanted]) => {
      if (key === 'OR') return (wanted as Row[]).some((w) => matches(row, w));
      if (key === 'conversation') {
        return matches(conversations.find((c) => c.id === row.conversation_id)!, wanted);
      }
      if (wanted && typeof wanted === 'object' && 'in' in wanted) return wanted.in.includes(row[key]);
      return row[key] === wanted;
    });
  const pick = (row: Row, select: Row) =>
    Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));

  const prisma = {
    crm_email_mailboxes: {
      findFirst: jest.fn(async ({ where }: Row) => mailboxes.find((m) => matches(m, where)) ?? null),
    },
    crm_messages: {
      findUnique: jest.fn(async ({ where }: Row) => {
        const key = where.provider_provider_message_id;
        return messages.find((m) => m.provider === key.provider && m.provider_message_id === key.provider_message_id) ?? null;
      }),
      findFirst: jest.fn(async ({ where, select }: Row) => {
        const found = [...messages].reverse().find((m) => matches(m, where));
        if (!found) return null;
        const conv = conversations.find((c) => c.id === found.conversation_id)!;
        return { conversation: pick(conv, select.conversation.select) };
      }),
      create: jest.fn(async ({ data }: Row) => {
        if (messages.some((m) => m.provider === data.provider && m.provider_message_id === data.provider_message_id)) {
          throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        }
        const row = { id: nextId++, ...data };
        messages.push(row);
        return { id: row.id };
      }),
    },
    crm_conversations: {
      findUnique: jest.fn(async ({ where, select }: Row) => {
        const key = where.store_id_channel_contact_address;
        const found = conversations.find((c) => c.store_id === key.store_id && c.channel === key.channel && c.contact_address === key.contact_address);
        return found ? pick(found, select) : null;
      }),
      create: jest.fn(async ({ data, select }: Row) => {
        const row = { id: nextId++, assigned_user_id: null, unread_count: 0, last_inbound_at: null, closed_at: null, ...data };
        conversations.push(row);
        return pick(row, select);
      }),
      updateMany: jest.fn(async ({ where, data }: Row) => {
        const found = conversations.filter((c) => matches(c, where));
        for (const row of found) {
          for (const [key, value] of Object.entries(data)) {
            row[key] = (value as Row)?.increment != null ? row[key] + (value as Row).increment : value;
          }
        }
        return { count: found.length };
      }),
    },
    store_users: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    users: {
      findMany: jest.fn(async ({ where }: Row) =>
        where.email === 'nuevo-cliente@correo.co' && where.store_users.some.store_id === STORE_A ? [{ id: 55 }] : [],
      ),
      // r7 H1: staff of the organization that owns the mailbox's store.
      count: jest.fn(async ({ where }: Row) =>
        where.email === 'asesor@tienda.co' && where.organizations.stores.some.id === STORE_A ? 1 : 0,
      ),
    },
    organizations: {
      count: jest.fn(async ({ where }: Row) => (where.email.equals === 'info@tienda.co' ? 1 : 0)),
    },
    crm_message_attachments: {
      createMany: jest.fn(async ({ data }: Row) => {
        attachments.push(...data);
        return { count: data.length };
      }),
    },
  };
  const parsed = {
    sender: 'Ana@Correo.co',
    subject: 'Re: Tu pedido',
    text: 'Gracias, ¿cuándo llega?',
    rfc_message_id_hash: null,
    thread_message_ids: ['pedido-1@vendix.online'],
    auto_reply: false,
    parts: [],
    ...mail,
  };
  const mime = { parse: jest.fn().mockResolvedValue(parsed) };
  const events = { publish: jest.fn().mockResolvedValue(undefined) };
  const s3 = { uploadFile: jest.fn(async (_buffer: Buffer, key: string) => key) };
  const service = new CrmEmailReplyReceiverService(
    prisma as never,
    mime as never,
    events as never,
    s3 as never,
    options.redis as never,
  );
  return { service, prisma, mime, events, s3, messages, conversations, attachments };
}

function delivery(extra: Partial<CrmEmailReplyDelivery> = {}): CrmEmailReplyDelivery {
  return {
    recipient: `${BOX_A}@${DOMAIN}`,
    ses_message_id: 'ses-inbound-1',
    from_header: 'Ana <ana@correo.co>',
    facts: { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'PASS', dkim_status: 'PASS', dmarc_status: 'PASS' },
    openRaw: jest.fn(async () => Readable.from([Buffer.from('raw')])),
    ...extra,
  };
}

describe('CrmEmailReplyReceiverService (QUI-1198 P6)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('matches the SES Message-ID the customer saw (<ses-id@email.amazonses.com>) by its SES id', async () => {
    const h = setup({ sender: 'otra@correo.co', thread_message_ids: ['0100abc-ses@email.amazonses.com'] });
    const outcome = await h.service.receive(delivery({ from_header: 'otra@correo.co' }));
    expect(outcome).toEqual({ status: 'accepted', message_id: expect.any(Number), conversation_id: 100 });
  });

  it('an SES Message-ID of another store matches nothing and falls back to the sender', async () => {
    const h = setup({ sender: 'otra@correo.co', thread_message_ids: ['ses-b@email.amazonses.com'] });
    const outcome = await h.service.receive(delivery({ from_header: 'otra@correo.co' }));
    expect(outcome).toEqual({ status: 'accepted', message_id: expect.any(Number), conversation_id: expect.any(Number) });
    expect((outcome as { conversation_id: number }).conversation_id).not.toBe(200);
    expect((outcome as { conversation_id: number }).conversation_id).not.toBe(100);
  });

  it('matches by In-Reply-To: inbound message in the answered conversation, reopened and unread, with SSE', async () => {
    const h = setup();
    const outcome = await h.service.receive(delivery());
    expect(outcome).toEqual({ status: 'accepted', message_id: expect.any(Number), conversation_id: 100 });
    const created = h.messages.at(-1)!;
    expect(created).toMatchObject({
      store_id: STORE_A,
      conversation_id: 100,
      direction: 'inbound',
      channel: 'email',
      status: 'received',
      body: 'Gracias, ¿cuándo llega?',
      subject: 'Re: Tu pedido',
      provider: CRM_EMAIL_INBOUND_PROVIDER,
      provider_message_id: 'ses-inbound-1:1',
      from_address: 'ana@correo.co',
      sender_verified: true,
    });
    expect(h.conversations[0]).toMatchObject({ status: 'open', closed_at: null, unread_count: 1 });
    expect(h.conversations[0].last_inbound_at).toBeInstanceOf(Date);
    expect(h.prisma.store_users.updateMany).toHaveBeenCalledWith({
      where: { store_id: STORE_A, user_id: CUSTOMER_A },
      data: { crm_last_contact_at: expect.any(Date) },
    });
    expect(h.events.publish).toHaveBeenCalledWith({
      type: 'crm.message',
      store_id: STORE_A,
      conversation_id: 100,
      assigned_user_id: 3,
      message_id: created.id,
      status: 'received',
      direction: 'inbound',
    });
  });

  it('QUI-1482: an automatic reply is kept in the chat, marked as not an answer', async () => {
    const automatic = setup({ auto_reply: true });
    await automatic.service.receive(delivery());
    expect(automatic.messages[automatic.messages.length - 1]).toMatchObject({ direction: 'inbound', origin_key: 'email_auto_reply' });
    const person = setup();
    await person.service.receive(delivery());
    expect(person.messages[person.messages.length - 1]).not.toHaveProperty('origin_key');
  });

  it('matches by References and by the SES id too; a reply from another address keeps its real sender', async () => {
    const h = setup({ sender: 'ana.trabajo@empresa.co', thread_message_ids: ['otro@x.co', '0100abc-ses'] });
    await expect(h.service.receive(delivery())).resolves.toMatchObject({ conversation_id: 100 });
    // DMARC passed, but the sender is not the conversation's address: flagged (r2 H1).
    expect(h.messages.at(-1)).toMatchObject({ conversation_id: 100, from_address: 'ana.trabajo@empresa.co', sender_verified: false });
  });

  it('r5 H19 · keeps a long subject whole up to the column size (998), not 200', async () => {
    const long = `Re: ${'pedido '.repeat(100)}`.trim();
    const h = setup({ subject: long });
    await h.service.receive(delivery());
    expect(h.messages.at(-1)!.subject).toBe(long);
    const h2 = setup({ subject: 'x'.repeat(1200) });
    await h2.service.receive(delivery());
    expect(h2.messages.at(-1)!.subject).toHaveLength(998);
  });

  it('r9 H14 · a reply still lands after the store turns the setting off: replies to emails already sent are never lost (D131)', async () => {
    const h = setup();
    const settings = { findFirst: jest.fn().mockResolvedValue({ settings: { crm: { email_replies_to_inbox: false } } }) };
    (h.prisma as Row).store_settings = settings;
    await expect(h.service.receive(delivery())).resolves.toEqual({
      status: 'accepted',
      message_id: expect.any(Number),
      conversation_id: 100,
    });
    // The setting only decides the Reply-To of new emails; the mailbox keeps receiving.
    expect(settings.findFirst).not.toHaveBeenCalled();
  });

  it('without a thread match: the conversation of the sender address', async () => {
    const h = setup({ thread_message_ids: [] });
    await expect(h.service.receive(delivery())).resolves.toMatchObject({ conversation_id: 100 });
    expect(h.prisma.crm_conversations.create).not.toHaveBeenCalled();
  });

  it('unknown sender: new open conversation by address, linked to the store customer with that email', async () => {
    const h = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
    const outcome = await h.service.receive(delivery());
    expect(h.prisma.crm_conversations.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ store_id: STORE_A, customer_id: 55, channel: 'email', contact_address: 'nuevo-cliente@correo.co', status: 'open' }),
      select: expect.any(Object),
    });
    const conversation = h.conversations.at(-1)!;
    expect(outcome).toMatchObject({ status: 'accepted', conversation_id: conversation.id });
    expect(conversation.unread_count).toBe(1);
  });

  it('a contact that is not a customer is grouped by its address (customer_id null)', async () => {
    const h = setup({ sender: 'invitado@correo.co', thread_message_ids: [] });
    await h.service.receive(delivery());
    expect(h.conversations.at(-1)).toMatchObject({ contact_address: 'invitado@correo.co', customer_id: null });
  });

  describe('QUI-1256: an existing conversation without a customer', () => {
    const waiting = (extra: Row = {}): Row => ({
      id: 300, store_id: STORE_A, channel: 'email', contact_address: 'nuevo-cliente@correo.co', customer_id: null, assigned_user_id: null, status: 'open', closed_at: null, unread_count: 0, last_message_at: null, last_inbound_at: null, ...extra,
    });

    it('is linked when its sender is a customer now', async () => {
      const h = setup({ sender: 'Nuevo-Cliente@Correo.co', thread_message_ids: [] });
      h.conversations.push(waiting());
      await h.service.receive(delivery());
      expect(h.conversations.at(-1)).toMatchObject({ id: 300, customer_id: 55, unread_count: 1 });
    });

    it('stays as it is when a person chose its customer', async () => {
      const h = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
      h.conversations.push(waiting({ customer_id: 99 }));
      await h.service.receive(delivery());
      expect(h.conversations.at(-1)).toMatchObject({ id: 300, customer_id: 99 });
    });

    it('is not linked by an unverified sender, nor when two customers share the email', async () => {
      const unverified = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
      unverified.conversations.push(waiting());
      await unverified.service.receive(
        delivery({ facts: { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'PASS', dmarc_status: 'GRAY' } }),
      );
      expect(unverified.conversations.at(-1)).toMatchObject({ id: 300, customer_id: null });

      const shared = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
      shared.conversations.push(waiting());
      shared.prisma.users.findMany.mockResolvedValue([{ id: 55 }, { id: 56 }]);
      await shared.service.receive(delivery());
      expect(shared.conversations.at(-1)).toMatchObject({ id: 300, customer_id: null });
    });

    it('keeps the reply when the lookup fails', async () => {
      const h = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
      h.conversations.push(waiting());
      h.prisma.users.findMany.mockRejectedValue(new Error('db down'));
      await expect(h.service.receive(delivery())).resolves.toMatchObject({ status: 'accepted', conversation_id: 300 });
    });
  });

  it('another store token never crosses: an id of store B email does not match from store A mailbox', async () => {
    const h = setup({ thread_message_ids: ['factura-b@vendix.online'] });
    await expect(h.service.receive(delivery())).resolves.toMatchObject({ conversation_id: 100 });
    expect(h.conversations.find((c) => c.id === 200)).toMatchObject({ status: 'closed', unread_count: 0 });
    expect(h.prisma.crm_messages.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ store_id: STORE_A, conversation: { store_id: STORE_A, channel: 'email' } }),
      }),
    );
    expect(h.messages.at(-1)).toMatchObject({ store_id: STORE_A });
  });

  it('the mailbox of store B files the reply in store B only', async () => {
    const h = setup({ thread_message_ids: ['factura-b@vendix.online'] });
    await expect(h.service.receive(delivery({ recipient: `${BOX_B}@${DOMAIN}` }))).resolves.toMatchObject({ conversation_id: 200 });
    expect(h.messages.at(-1)).toMatchObject({ store_id: STORE_B, conversation_id: 200 });
    expect(h.conversations[0]).toMatchObject({ status: 'closed', unread_count: 0 });
  });

  it('an unknown token owns no tenant: ignored, nothing read nor written', async () => {
    const h = setup();
    const d = delivery({ recipient: `bandeja-cccccccccccccccccccccccccccccccc@${DOMAIN}` });
    await expect(h.service.receive(d)).resolves.toEqual({ status: 'ignored' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
  });

  it('an address that is not a bandeja- mailbox is ignored', async () => {
    const h = setup();
    await expect(h.service.receive(delivery({ recipient: `flujos-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@${DOMAIN}` }))).resolves.toEqual({ status: 'ignored' });
    expect(h.prisma.crm_email_mailboxes.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['virus', { virus_status: 'FAIL', spam_status: 'PASS' }],
    ['spam', { virus_status: 'PASS', spam_status: 'FAIL' }],
    ['DMARC failed', { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'PASS', dkim_status: 'PASS', dmarc_status: 'FAIL' }],
    ['neither SPF nor DKIM passed', { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'FAIL', dkim_status: 'GRAY', dmarc_status: 'GRAY' }],
    ['no authentication verdicts', { virus_status: 'PASS', spam_status: 'PASS' }],
  ])('a mail flagged as %s is rejected without opening it', async (_name, facts) => {
    const h = setup();
    const d = delivery({ facts });
    await expect(h.service.receive(d)).resolves.toEqual({ status: 'rejected' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
  });

  it.each([
    ['DMARC without a policy (GRAY), SPF passed', { spf_status: 'PASS', dkim_status: 'GRAY', dmarc_status: 'GRAY', spam_status: 'PASS' }],
    ['DMARC passed but the spam verdict is GRAY', { spf_status: 'PASS', dkim_status: 'PASS', dmarc_status: 'PASS', spam_status: 'GRAY' }],
  ])('%s: kept in the conversation, flagged as an unverified sender (r2 H1)', async (_name, verdicts) => {
    const h = setup({ thread_message_ids: [] });
    const outcome = await h.service.receive(delivery({ facts: { virus_status: 'PASS', ...verdicts } }));
    expect(outcome).toMatchObject({ status: 'accepted', conversation_id: 100 });
    expect(h.messages.at(-1)).toMatchObject({ from_address: 'ana@correo.co', sender_verified: false });
  });

  it('a spoofed From of another customer without DMARC lands flagged, never as verified (r2 H1)', async () => {
    const h = setup({ sender: 'ana@correo.co', thread_message_ids: [] });
    await h.service.receive(delivery({ facts: { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'PASS', dkim_status: 'FAIL', dmarc_status: 'GRAY' } }));
    expect(h.messages.at(-1)).toMatchObject({ conversation_id: 100, sender_verified: false });
    // r7 H8: an unverified sender never moves the customer's last contact.
    expect(h.prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it('r7 H8: a verified reply moves the last contact of the conversation customer', async () => {
    const h = setup({ thread_message_ids: [] });
    await h.service.receive(delivery());
    expect(h.prisma.store_users.updateMany).toHaveBeenCalledWith({
      where: { store_id: STORE_A, user_id: CUSTOMER_A },
      data: { crm_last_contact_at: expect.any(Date) },
    });
  });

  it('r7 H8: an unverified new sender gets its conversation, but it is not linked to the customer with that address', async () => {
    const h = setup({ sender: 'nuevo-cliente@correo.co', thread_message_ids: [] });
    const outcome = await h.service.receive(
      delivery({ facts: { virus_status: 'PASS', spam_status: 'PASS', spf_status: 'PASS', dmarc_status: 'GRAY' } }),
    );
    expect(outcome).toMatchObject({ status: 'accepted' });
    expect(h.conversations.at(-1)).toMatchObject({ contact_address: 'nuevo-cliente@correo.co', customer_id: null, status: 'open' });
    expect(h.prisma.users.findMany).not.toHaveBeenCalled();
    expect(h.messages.at(-1)).toMatchObject({ sender_verified: false });
    expect(h.prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['a staff member of the store organization', 'Asesor@Tienda.co'],
    ['the organization mailbox', 'info@tienda.co'],
    ['a Vendix reception mailbox', 'flujos-0123456789abcdef0123456789abcdef@recepcion.vendix.online'],
  ])('r7 H1: a reply from %s is dropped: internal mail never lands in the customer inbox', async (_name, sender) => {
    const h = setup({ sender });
    await expect(h.service.receive(delivery())).resolves.toEqual({ status: 'rejected' });
    expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(h.prisma.crm_conversations.create).not.toHaveBeenCalled();
    expect(h.prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
    expect(h.events.publish).not.toHaveBeenCalled();
  });

  it('r7 H1: staff of another organization is a regular sender', async () => {
    const h = setup({ sender: 'asesor@tienda.co' });
    const outcome = await h.service.receive(delivery({ recipient: `${BOX_B}@${DOMAIN}` }));
    expect(outcome).toMatchObject({ status: 'accepted' });
  });

  describe('r7 H9: daily limit per mailbox', () => {
    function redis(messages: number, bytes: number) {
      const chain = {
        incr: jest.fn(() => chain),
        expire: jest.fn(() => chain),
        incrby: jest.fn(() => chain),
        exec: jest.fn(async () => [[null, messages], [null, 1], [null, bytes], [null, 1]]),
      };
      return { multi: jest.fn(() => chain), chain };
    }

    it('counts each reply and its attachment bytes under UTC-day keys of the mailbox, with a 48 h expiry', async () => {
      const r = redis(1, 3);
      const h = setup({ parts: [{ filename: 'a.pdf', content_type: 'application/pdf', bytes: Buffer.from('pdf') }] }, { redis: r });
      await expect(h.service.receive(delivery())).resolves.toMatchObject({ status: 'accepted' });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      expect(r.chain.incr).toHaveBeenCalledWith(`crm:inbox-replies:1:messages:${day}`);
      expect(r.chain.incrby).toHaveBeenCalledWith(`crm:inbox-replies:1:bytes:${day}`, 3);
      expect(r.chain.expire).toHaveBeenCalledWith(`crm:inbox-replies:1:messages:${day}`, 172_800);
      expect(h.s3.uploadFile).toHaveBeenCalledTimes(1);
    });

    it('above the replies of the day: rejected without creating a conversation nor a message', async () => {
      const h = setup({ sender: 'desconocido@spam.co', thread_message_ids: [] }, { redis: redis(REPLY_DAILY_MAX_MESSAGES + 1, 0) });
      await expect(h.service.receive(delivery())).resolves.toEqual({ status: 'rejected' });
      expect(h.prisma.crm_conversations.create).not.toHaveBeenCalled();
      expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
    });

    it('above the attachment bytes of the day: the reply is kept with its attachments as metadata only', async () => {
      const parts = [{ filename: 'a.pdf', content_type: 'application/pdf', bytes: Buffer.from('pdf') }];
      const h = setup({ parts }, { redis: redis(5, REPLY_DAILY_MAX_ATTACHMENT_BYTES + 1) });
      await expect(h.service.receive(delivery())).resolves.toMatchObject({ status: 'accepted' });
      expect(h.s3.uploadFile).not.toHaveBeenCalled();
      expect(h.attachments).toEqual([expect.objectContaining({ filename: 'a.pdf', size_bytes: 3, s3_key: null })]);
    });

    it('Redis down: the reply is kept as before (fails open)', async () => {
      const r = redis(0, 0);
      r.chain.exec.mockRejectedValue(new Error('redis down'));
      const h = setup({}, { redis: r });
      await expect(h.service.receive(delivery())).resolves.toMatchObject({ status: 'accepted' });
    });
  });

  it('the same SES mail delivered twice is stored once', async () => {
    const h = setup();
    await h.service.receive(delivery());
    const d = delivery();
    await expect(h.service.receive(d)).resolves.toEqual({ status: 'duplicate' });
    expect(d.openRaw).not.toHaveBeenCalled();
    expect(h.messages.filter((m) => m.provider === CRM_EMAIL_INBOUND_PROVIDER)).toHaveLength(1);
    expect(h.conversations[0].unread_count).toBe(1);
  });

  it('one SES mail addressed to the mailboxes of two stores: each store keeps its own copy', async () => {
    const h = setup({ thread_message_ids: [] });
    await expect(h.service.receive(delivery())).resolves.toMatchObject({ status: 'accepted', conversation_id: 100 });
    await expect(h.service.receive(delivery({ recipient: `${BOX_B}@${DOMAIN}` }))).resolves.toMatchObject({ status: 'accepted', conversation_id: 200 });
    expect(h.messages.filter((m) => m.provider === CRM_EMAIL_INBOUND_PROVIDER).map((m) => [m.store_id, m.provider_message_id])).toEqual([
      [STORE_A, 'ses-inbound-1:1'],
      [STORE_B, 'ses-inbound-1:2'],
    ]);
  });

  it('a malformed mail is rejected (final); a technical read error is thrown for a retry', async () => {
    const h = setup();
    h.mime.parse.mockRejectedValueOnce(new BadRequestException({ reason_code: 'CORRUPT_OR_ENCRYPTED_FILE', message: 'x' }));
    await expect(h.service.receive(delivery())).resolves.toEqual({ status: 'rejected' });
    h.mime.parse.mockRejectedValueOnce(new BadRequestException({ reason_code: 'TECHNICAL_PROCESSING_ERROR', message: 'x' }));
    await expect(h.service.receive(delivery())).rejects.toBeInstanceOf(BadRequestException);
    expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
  });

  it('a sender that is not a valid address is rejected', async () => {
    const h = setup({ sender: '' });
    await expect(h.service.receive(delivery())).resolves.toEqual({ status: 'rejected' });
    expect(h.prisma.crm_messages.create).not.toHaveBeenCalled();
  });

  it('database down before storing the message: thrown so the queue retries', async () => {
    const h = setup();
    h.prisma.crm_messages.create.mockRejectedValueOnce(new Error('db down'));
    await expect(h.service.receive(delivery())).rejects.toThrow('db down');
    expect(h.events.publish).not.toHaveBeenCalled();
  });

  it('stores the attachments in S3 under the store prefix; S3 down keeps the metadata without a key', async () => {
    const parts = [
      { filename: 'recibo pago.pdf', content_type: 'application/pdf', bytes: Buffer.from('pdf') },
      { filename: 'foto.jpg', content_type: 'image/jpeg', bytes: Buffer.from('jpg') },
    ];
    const h = setup({ parts });
    h.s3.uploadFile.mockImplementationOnce(async (_b: Buffer, key: string) => key).mockRejectedValueOnce(new Error('s3 down'));
    const outcome = await h.service.receive(delivery());
    expect(outcome.status).toBe('accepted');
    const id = (outcome as { message_id: number }).message_id;
    expect(h.s3.uploadFile.mock.calls[0][1]).toMatch(new RegExp(`^stores/${STORE_A}/inbound-email/\\d{4}/\\d{2}/${id}/att-1-recibo_pago\\.pdf$`));
    expect(h.attachments).toEqual([
      expect.objectContaining({ store_id: STORE_A, message_id: id, filename: 'recibo pago.pdf', size_bytes: 3, s3_key: expect.stringContaining('att-1-') }),
      expect.objectContaining({ store_id: STORE_A, message_id: id, filename: 'foto.jpg', s3_key: null }),
    ]);
  });
});

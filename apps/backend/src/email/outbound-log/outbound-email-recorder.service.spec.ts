import AdmZip = require('adm-zip');
import { gunzipSync } from 'zlib';
import { Prisma } from '@prisma/client';
import { Logger } from '@nestjs/common';
import {
  CAPTURE_FAILURE_LOG_TAG,
  CAPTURE_SLOT_HARD_LIMIT_MS,
  FLOW_RETRY_WINDOW_MS,
  SHUTDOWN_DRAIN_MS,
  MAX_CAPTURES_IN_FLIGHT,
  MAX_PROVIDER_ERROR_LENGTH,
  MAX_CAPTURES_QUEUED,
  MAX_QUEUED_ATTACHMENT_BYTES,
  MAX_STORED_ATTACHMENTS_BYTES,
  OutboundEmailRecorderService,
  OutboundEmailSnapshot,
  PROTECTED_CONTENT_BODY,
  outboundProviderColumn,
  summarize,
  stripTags,
} from './outbound-email-recorder.service';
import type { EmailResult } from '../interfaces/email.interface';

describe('OutboundEmailRecorderService (QUI-1198)', () => {
  const SENT: EmailResult = {
    success: true,
    messageId: '<rfc-1@vendix.online>',
    providerMessageId: 'ses-1',
  };

  function prismaMock() {
    const findFirst = jest.fn().mockResolvedValue(null);
    return {
      users: {
        findFirst,
        // QUI-1256: the customer lookup reads a list to refuse a shared email;
        // `findFirst` keeps saying who the only match is.
        findMany: jest.fn(async (args: unknown) => {
          const row = await findFirst(args);
          return row ? [row] : [];
        }),
        count: jest.fn().mockResolvedValue(0),
      },
      organizations: { count: jest.fn().mockResolvedValue(0) },
      crm_conversations: {
        upsert: jest.fn().mockResolvedValue({ id: 11, customer_id: null, status: 'closed' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      crm_messages: {
        create: jest.fn().mockResolvedValue({ id: 21 }),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      crm_message_events: { create: jest.fn().mockResolvedValue({}) },
      crm_message_attachments: { createMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
  }

  function s3Mock() {
    return { uploadFile: jest.fn((_buf: Buffer, key: string) => Promise.resolve(key)) };
  }

  function snapshot(overrides: Partial<OutboundEmailSnapshot> = {}): OutboundEmailSnapshot {
    return {
      context: { store_id: 7, origin: 'notification', origin_key: 'order_created' },
      provider: 'ses_email',
      to: 'Cliente@X.co',
      subject: 'Tu pedido',
      html: '<html><style>p{}</style><body><p>Hola &amp; gracias</p></body></html>',
      text: undefined,
      attachments: [],
      ...overrides,
    };
  }

  function build(prisma = prismaMock(), s3: any = s3Mock()) {
    return { recorder: new OutboundEmailRecorderService(prisma as any, s3), prisma, s3 };
  }

  it('runs at most MAX_CAPTURES_IN_FLIGHT captures at once, queues the rest and drops past the queue limit without rejecting', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const prisma = prismaMock();
    const releases: Array<() => void> = [];
    prisma.users.findFirst.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(null))),
    );
    // The customer lookup is the gate: a linked conversation needs no second one (r7 H12).
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 11, customer_id: 4, status: 'closed' });
    const { recorder } = build(prisma);
    const total = MAX_CAPTURES_IN_FLIGHT + MAX_CAPTURES_QUEUED + 1;
    const captures = Array.from({ length: total }, () => recorder.capture(snapshot(), SENT));
    await new Promise((resolve) => setImmediate(resolve));
    // Only the first batch reached the database.
    expect(prisma.users.findFirst).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT);
    // The one past the queue resolved at once, with an error log.
    await expect(captures[total - 1]).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('capture queue full'));
    // Each finished capture lets one queued capture in.
    releases.shift()!();
    await captures[0];
    await new Promise((resolve) => setImmediate(resolve));
    expect(prisma.users.findFirst).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + 1);
    // Draining everything: every capture resolves, none rejects.
    prisma.users.findFirst.mockResolvedValue(null);
    releases.splice(0).forEach((release) => release());
    await expect(Promise.all(captures)).resolves.toHaveLength(total);
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + MAX_CAPTURES_QUEUED);
    // r6 H4: the dropped capture is counted and tagged for the log alarm.
    expect(recorder.stats).toMatchObject({ dropped: 1, pending: 0 });
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${CAPTURE_FAILURE_LOG_TAG} step=capture`));
    error.mockRestore();
  });

  it('r6 H4: on shutdown it waits for the captures it holds, and counts and logs the ones it could not finish', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const prisma = prismaMock();
    const releases: Array<() => void> = [];
    prisma.users.findFirst.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(null))),
    );
    // The customer lookup is the gate: a linked conversation needs no second one (r7 H12).
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 11, customer_id: 4, status: 'closed' });
    const { recorder } = build(prisma);
    const captures = Array.from({ length: MAX_CAPTURES_IN_FLIGHT + 2 }, () => recorder.capture(snapshot(), SENT));
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorder.stats.pending).toBe(MAX_CAPTURES_IN_FLIGHT + 2);

    // A drain that ends while captures are still held reports them.
    await expect(recorder.drain(30)).resolves.toBe(false);
    expect(recorder.stats.lost_at_shutdown).toBe(MAX_CAPTURES_IN_FLIGHT + 2);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(`${CAPTURE_FAILURE_LOG_TAG} step=shutdown pending=${MAX_CAPTURES_IN_FLIGHT + 2}`),
    );

    // The shutdown hook waits until the database answers and every capture is recorded.
    prisma.users.findFirst.mockResolvedValue(null);
    const shutdown = recorder.onApplicationShutdown();
    releases.splice(0).forEach((release) => release());
    await shutdown;
    await Promise.all(captures);
    expect(recorder.stats.pending).toBe(0);
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + 2);
    expect(SHUTDOWN_DRAIN_MS).toBeLessThanOrEqual(8_000);
    error.mockRestore();
  });

  it('r6 H6: the store staff is never recorded by default; an explicit check replaces it and a resend skips it', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const prisma = prismaMock();
    prisma.users.count.mockImplementation(async (args: { where: { email: string } }) =>
      args.where.email === 'equipo@tienda.co' ? 1 : 0,
    );
    const { recorder } = build(prisma);

    await recorder.capture(snapshot({ to: 'equipo@tienda.co, cliente@x.co' }), SENT);
    expect(prisma.users.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        email: 'equipo@tienda.co',
        organizations: { stores: { some: { id: 7 } } },
      }),
    });
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    expect(prisma.crm_conversations.upsert.mock.calls[0][0].create.contact_address).toBe('cliente@x.co');

    prisma.users.count.mockClear();
    const exclude_recipient = jest.fn(async () => false);
    await recorder.capture(
      snapshot({ to: 'equipo@tienda.co', context: { store_id: 7, origin: 'flow', origin_key: 'workflow_email', exclude_recipient } }),
      SENT,
    );
    expect(exclude_recipient).toHaveBeenCalledWith('equipo@tienda.co');
    expect(prisma.users.count).not.toHaveBeenCalled();

    await recorder.capture(
      snapshot({ to: 'cliente@x.co', context: { store_id: 7, origin: 'resend', origin_key: 'crm_resend' } }),
      SENT,
    );
    expect(prisma.users.count).not.toHaveBeenCalled();

    // A failed lookup counts as internal, like an explicit check (r2 H3).
    prisma.crm_messages.create.mockClear();
    prisma.users.count.mockRejectedValue(new Error('db down'));
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('r3 H3: waiting captures hold at most MAX_QUEUED_ATTACHMENT_BYTES of attachments; past it they wait with metadata only', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const prisma = prismaMock();
    const releases: Array<() => void> = [];
    prisma.users.findFirst.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(null))),
    );
    const { recorder, s3 } = build(prisma);
    const busy = Array.from({ length: MAX_CAPTURES_IN_FLIGHT }, () => recorder.capture(snapshot(), SENT));
    await new Promise((resolve) => setImmediate(resolve));
    // One shared 10 MB buffer: each queued snapshot counts it as its own.
    const pdf = Buffer.alloc(MAX_STORED_ATTACHMENTS_BYTES);
    const fits = Math.floor(MAX_QUEUED_ATTACHMENT_BYTES / MAX_STORED_ATTACHMENTS_BYTES);
    const queued = Array.from({ length: fits + 1 }, () =>
      recorder.capture(
        snapshot({ attachments: [{ filename: 'f.zip', contentType: 'application/zip', content: pdf, size: pdf.length }] }),
        SENT,
      ),
    );
    // r9 H5: the HTML counts too; the last capture keeps only its HTML.
    const html = Buffer.byteLength(snapshot().html);
    expect(recorder.queuedBytes).toBe(fits * (MAX_STORED_ATTACHMENTS_BYTES + html) + html);
    expect(recorder.queuedBytes).toBeLessThanOrEqual(MAX_QUEUED_ATTACHMENT_BYTES);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('queue memory budget reached'));

    prisma.users.findFirst.mockResolvedValue(null);
    releases.splice(0).forEach((release) => release());
    await Promise.all([...busy, ...queued]);
    expect(recorder.queuedBytes).toBe(0);
    // Every capture is recorded; only the ones within the budget upload their bytes.
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + fits + 1);
    const attachmentUploads = s3.uploadFile.mock.calls.filter(([, key]: [Buffer, string]) => key.includes('/att-'));
    expect(attachmentUploads).toHaveLength(fits);
    const rows = prisma.crm_message_attachments.createMany.mock.calls.map(([arg]: any) => arg.data[0]);
    expect(rows.filter((r: any) => r.s3_key === null)).toEqual([
      expect.objectContaining({ filename: 'f.zip', size_bytes: MAX_STORED_ATTACHMENTS_BYTES }),
    ]);
    warn.mockRestore();
  });

  it('r9 H5: the HTML counts in the queue budget; past it the capture waits with a summary and is stored as failed', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const prisma = prismaMock();
    const releases: Array<() => void> = [];
    prisma.users.findFirst.mockImplementation(
      () => new Promise((resolve) => releases.push(() => resolve(null))),
    );
    const { recorder, s3 } = build(prisma);
    const busy = Array.from({ length: MAX_CAPTURES_IN_FLIGHT }, () => recorder.capture(snapshot(), SENT));
    await new Promise((resolve) => setImmediate(resolve));
    // Campaign HTML with inline base64 images: 20 MB each.
    const heavy = `<html><body><p>Oferta especial</p>${'a'.repeat(20 * 1024 * 1024)}</body></html>`;
    const size = Buffer.byteLength(heavy);
    const fits = Math.floor(MAX_QUEUED_ATTACHMENT_BYTES / size);
    const queued = Array.from({ length: fits + 1 }, () => recorder.capture(snapshot({ html: heavy }), SENT));
    expect(recorder.queuedBytes).toBe(fits * size);
    expect(recorder.queuedBytes).toBeLessThanOrEqual(MAX_QUEUED_ATTACHMENT_BYTES);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('queued without its HTML'));

    prisma.users.findFirst.mockResolvedValue(null);
    releases.splice(0).forEach((release) => release());
    await Promise.all([...busy, ...queued]);
    expect(recorder.queuedBytes).toBe(0);
    // Every capture is recorded; the one past the budget keeps its summary, no HTML.
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + fits + 1);
    const dropped = prisma.crm_messages.create.mock.calls
      .map(([arg]: any) => arg.data)
      .filter((data: any) => String(data.body).startsWith('Oferta especial'));
    expect(dropped).toHaveLength(fits + 1);
    const htmlUploads = s3.uploadFile.mock.calls.filter(([, key]: [Buffer, string]) => key.endsWith('body.html.gz'));
    expect(htmlUploads).toHaveLength(MAX_CAPTURES_IN_FLIGHT + fits);
    expect(prisma.crm_messages.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { html_s3_key: null, storage_status: 'failed' } }),
    );
    warn.mockRestore();
    error.mockRestore();
  });

  it('without store_id touches nothing and says so in the log (r9 H15)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { recorder, prisma, s3 } = build();
    await recorder.capture(snapshot({ context: { origin: 'notification', origin_key: 'x' } as any }), SENT);
    for (const model of Object.values(prisma)) {
      for (const fn of Object.values(model)) expect(fn).not.toHaveBeenCalled();
    }
    expect(s3.uploadFile).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('inbox context without a valid store_id (x)'));
    warn.mockRestore();
  });

  it('creates a closed conversation by normalized address and never reopens an existing one', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(snapshot(), SENT);
    const arg = prisma.crm_conversations.upsert.mock.calls[0][0];
    expect(arg.where.store_id_channel_contact_address).toEqual({
      store_id: 7,
      channel: 'email',
      contact_address: 'cliente@x.co',
    });
    expect(arg.create).toMatchObject({ status: 'closed', channel: 'email', customer_id: null });
    // r10 H1: like campaigns, a closed thread keeps its place in the inbox.
    expect(arg.create).not.toHaveProperty('last_message_at');
    expect(arg.update).toEqual({});
    expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();
  });

  it('r10 H1: an automatic email moves only an open conversation, guarded against a close in between', async () => {
    const prisma = prismaMock();
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 11, customer_id: 4, status: 'open' });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
      where: { id: 11, status: { not: 'closed' } },
      data: { last_message_at: expect.any(Date) },
    });
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
  });

  it('resolves the customer among THIS store customers only, by the exact normalized address (indexed, r2 H6)', async () => {
    const prisma = prismaMock();
    prisma.users.findFirst.mockResolvedValue({ id: 99 });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.users.findFirst.mock.calls[0][0].where).toEqual({
      // `users.email` is stored lower-cased: equality uses users_email_idx, and
      // `_` / `%` can never act as ILIKE wildcards.
      email: 'cliente@x.co',
      state: { not: 'archived' },
      store_users: { some: { store_id: 7 } },
      user_roles: { some: { roles: { name: 'customer' } } },
    });
    expect(prisma.crm_conversations.upsert.mock.calls[0][0].create.customer_id).toBe(99);
    // The conversation had no customer: it is linked, never reassigned.
    expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
      where: { id: 11, customer_id: null },
      data: { customer_id: 99 },
    });
  });

  it('r7 H12: a guest who registers while the email is recorded is linked by a second lookup after the upsert', async () => {
    const prisma = prismaMock();
    // First lookup (before the conversation exists): not a customer yet.
    // `customer.created` arrives here and finds no conversation to link.
    prisma.users.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 77 });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.users.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
      where: { id: 11, customer_id: null },
      data: { customer_id: 77 },
    });
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
  });

  it('r7 H12: a contact that is still not a customer stays grouped by address; a failed late lookup still records the email', async () => {
    const prisma = prismaMock();
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_conversations.updateMany).not.toHaveBeenCalled();

    prisma.users.findFirst.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('db down'));
    prisma.crm_messages.create.mockClear();
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
  });

  it('r7 H12: a conversation already linked needs no second lookup', async () => {
    const prisma = prismaMock();
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 11, customer_id: 4, status: 'closed' });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.users.findFirst).toHaveBeenCalledTimes(1);
  });

  describe('r7 H6: one row per email the customer could get', () => {
    const flowContext = {
      store_id: 7,
      origin: 'flow' as const,
      origin_key: 'workflow_email',
      business_ref: { type: 'workflow_instance' as const, id: 70 },
    };

    it('a template attempt with a fallback (record_failure: false) records nothing when it fails, and records when it goes out', async () => {
      const { recorder, prisma } = build();
      const context = { store_id: 7, origin: 'notification' as const, origin_key: 'service_reminder', record_failure: false };
      await recorder.capture(snapshot({ context }), { success: false, error: 'SES 500' });
      expect(prisma.crm_conversations.upsert).not.toHaveBeenCalled();
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      await recorder.capture(snapshot({ context }), SENT);
      expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    });

    it('the retry of a flow instance completes its failed row (same address and subject, last 24 h) instead of adding one', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValue({ id: 40, html_s3_key: 'k', storage_status: 'stored' });
      const { recorder, s3 } = build(prisma);
      await recorder.capture(snapshot({ context: flowContext }), SENT);

      const where = prisma.crm_messages.findFirst.mock.calls[0][0].where;
      expect(where).toMatchObject({
        store_id: 7,
        conversation_id: 11,
        status: 'failed',
        business_ref_type: 'workflow_instance',
        business_ref_id: 70,
        origin_key: 'workflow_email',
        subject: 'Tu pedido',
      });
      expect(Date.now() - where.created_at.gte.getTime()).toBeGreaterThanOrEqual(FLOW_RETRY_WINDOW_MS - 1_000);
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 40, status: 'failed' },
        data: expect.objectContaining({ status: 'sent', failed_at: null, error_code: null, status_reason_code: null, provider_message_id: 'ses-1' }),
      });
      expect(prisma.crm_message_events.create.mock.calls[0][0].data).toMatchObject({ message_id: 40, event_type: 'sent' });
      // Its content was stored with the first attempt.
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('a flow retry that fails again keeps one failed row with the new reason; without a failed row it records as usual', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValueOnce({ id: 40, html_s3_key: 'k', storage_status: 'stored' });
      const { recorder } = build(prisma);
      await recorder.capture(snapshot({ context: flowContext }), { success: false, error: 'SES 500' });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).toMatchObject({ error_code: 'provider_error', status_reason_code: 'provider_error' });
      expect(prisma.crm_messages.updateMany.mock.calls[0][0].data).not.toHaveProperty('status');

      await recorder.capture(snapshot({ context: flowContext }), SENT);
      expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    });

    it('QUI-1279: the reason the sender already knows is the one stored, except for an invalid address', async () => {
      const { recorder, prisma } = build();
      const failed: EmailResult = { success: false, error: 'x', failureReason: 'store_account_error' };
      await recorder.capture(snapshot({ context: flowContext, provider: 'smtp_email' }), failed);
      expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
        provider: 'smtp_email',
        status: 'failed',
        status_reason_code: 'store_account_error',
        error_message: expect.stringContaining('la cuenta de correo de la tienda'),
      });
      await recorder.capture(snapshot({ context: flowContext, to: 'sin-arroba' }), failed);
      expect(prisma.crm_messages.create.mock.calls[1][0].data).toMatchObject({ status_reason_code: 'invalid_address' });
    });

    it('a row taken by another capture meanwhile (0 updated) is recorded as usual; other senders never look for a failed row', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValueOnce({ id: 40, html_s3_key: 'k', storage_status: 'stored' });
      prisma.crm_messages.updateMany.mockResolvedValueOnce({ count: 0 });
      const { recorder } = build(prisma);
      await recorder.capture(snapshot({ context: flowContext }), SENT);
      expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);

      prisma.crm_messages.findFirst.mockClear();
      await recorder.capture(snapshot(), SENT);
      expect(prisma.crm_messages.findFirst).not.toHaveBeenCalled();
    });
  });

  it('customer_id null (a flow with several recipients): each copy resolves its own customer by address (r2 H2)', async () => {
    const prisma = prismaMock();
    prisma.users.findFirst.mockImplementation(async ({ where }: any) =>
      where.email === 'cliente@x.co' ? { id: 4 } : null,
    );
    const { recorder } = build(prisma);
    await recorder.capture(
      snapshot({
        to: 'cliente@x.co, contador@x.co',
        context: { store_id: 7, origin: 'flow', origin_key: 'workflow_email', customer_id: null },
      }),
      SENT,
    );
    const created = prisma.crm_conversations.upsert.mock.calls.map(([arg]: any) => arg.create);
    expect(created).toEqual([
      expect.objectContaining({ contact_address: 'cliente@x.co', customer_id: 4 }),
      expect.objectContaining({ contact_address: 'contador@x.co', customer_id: null }),
    ]);
  });

  it('exclude_recipient runs after the send: an internal address (or a failed check) is not recorded (r2 H3)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const prisma = prismaMock();
    const { recorder } = build(prisma);
    const exclude_recipient = jest.fn(async (address: string) => {
      if (address === 'roto@x.co') throw new Error('db down');
      return address === 'equipo@tienda.co';
    });
    await recorder.capture(
      snapshot({
        to: 'equipo@tienda.co, roto@x.co, cliente@x.co',
        context: { store_id: 7, origin: 'flow', origin_key: 'workflow_email', exclude_recipient },
      }),
      SENT,
    );
    expect(exclude_recipient).toHaveBeenCalledTimes(3);
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    // r10 H9: each row keeps only its own recipient.
    expect(prisma.crm_messages.create.mock.calls[0][0].data.to_address).toBe('cliente@x.co');
    expect(prisma.crm_conversations.upsert.mock.calls[0][0].create.contact_address).toBe('cliente@x.co');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('recipient check failed'));
    warn.mockRestore();
  });

  it('resolve_origin_name runs after the send; a failure keeps origin_name (r2 H3)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const base = { store_id: 7, origin: 'flow' as const, origin_key: 'workflow_email', origin_name: 'Solicitud 70' };
    const ok = build();
    await ok.recorder.capture(
      snapshot({ context: { ...base, resolve_origin_name: async () => 'Alta de clientes' } }),
      SENT,
    );
    expect(ok.prisma.crm_messages.create.mock.calls[0][0].data.origin_name).toBe('Alta de clientes');
    const failing = build();
    await failing.recorder.capture(
      snapshot({ context: { ...base, resolve_origin_name: async () => { throw new Error('db down'); } } }),
      SENT,
    );
    expect(failing.prisma.crm_messages.create.mock.calls[0][0].data.origin_name).toBe('Solicitud 70');
    warn.mockRestore();
  });

  it('uses the customer from the context without a lookup', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(
      snapshot({ context: { store_id: 7, origin: 'notification', origin_key: 'x', customer_id: 5 } }),
      SENT,
    );
    expect(prisma.users.findFirst).not.toHaveBeenCalled();
    expect(prisma.crm_conversations.upsert.mock.calls[0][0].create.customer_id).toBe(5);
  });

  it('records the message with origin, automatic badge, status, ids and a text summary', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(
      snapshot({
        context: {
          store_id: 7,
          origin: 'notification',
          origin_key: 'invoice_delivery',
          template_key: 'invoice',
          email_template_id: 3,
          business_ref: { type: 'invoice', id: 44 },
        },
      }),
      SENT,
    );
    const data = prisma.crm_messages.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      store_id: 7,
      conversation_id: 11,
      direction: 'outbound',
      channel: 'email',
      status: 'sent',
      subject: 'Tu pedido',
      body: 'Hola & gracias',
      provider: 'ses_email',
      provider_message_id: 'ses-1',
      provider_message_id_alt: '<rfc-1@vendix.online>',
      origin: 'notification',
      origin_key: 'invoice_delivery',
      template_key: 'invoice',
      email_template_id: 3,
      is_automatic: true,
      to_address: 'cliente@x.co',
      content_protected: false,
      business_ref_type: 'invoice',
      business_ref_id: 44,
      error_code: null,
    });
    expect(data.sent_at).toBeInstanceOf(Date);
    expect(prisma.crm_message_events.create.mock.calls[0][0].data).toMatchObject({
      store_id: 7,
      message_id: 21,
      event_type: 'sent',
      provider: 'ses_email',
    });
  });

  it('r3 H11: keeps a subject longer than 200 characters whole, so a resend sends the same one', async () => {
    const { recorder, prisma } = build();
    const subject = `Factura FE100 de Tienda ${'x'.repeat(300)}`;
    await recorder.capture(snapshot({ subject }), SENT);
    expect(prisma.crm_messages.create.mock.calls[0][0].data.subject).toBe(subject);
    await recorder.capture(snapshot({ subject: 'y'.repeat(1200) }), SENT);
    expect(prisma.crm_messages.create.mock.calls[1][0].data.subject).toHaveLength(998);
  });

  it('a direct message is not automatic', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(
      snapshot({ context: { store_id: 7, origin: 'direct', origin_key: 'quotation', sent_by_user_id: 4 } }),
      SENT,
    );
    expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
      is_automatic: false,
      sent_by_user_id: 4,
    });
  });

  it('a notification a staff member sent by hand (invoice «Enviar factura») is not automatic', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(
      snapshot({ context: { store_id: 7, origin: 'notification', origin_key: 'invoice_delivery', sent_by_user_id: 4 } }),
      SENT,
    );
    expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
      origin: 'notification',
      is_automatic: false,
      sent_by_user_id: 4,
    });
  });

  it('a failed send is recorded as failed with a plain-language reason', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(snapshot(), { success: false, error: 'smtp 554' });
    const data = prisma.crm_messages.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: 'failed',
      status_reason_code: 'provider_error',
      error_code: 'provider_error',
      error_message: 'No se pudo enviar: el proveedor de correo rechazó o no aceptó el envío.',
      sent_at: null,
    });
    expect(data.failed_at).toBeInstanceOf(Date);
    const event = prisma.crm_message_events.create.mock.calls[0][0].data;
    expect(event.event_type).toBe('failed');
    // r10 H4: support keeps the provider's own answer on the event.
    expect(event.raw).toEqual({ provider_error: 'smtp 554' });
  });

  it('r10 H4: a known provider refusal keeps its meaning; the raw error is bounded and masks addresses', async () => {
    const { recorder, prisma } = build();
    const error = `554 Message rejected: Address blacklisted. <cliente@x.co> ${'x'.repeat(600)}`;
    await recorder.capture(snapshot(), { success: false, error });
    expect(prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
      status_reason_code: 'bounce_suppressed',
      error_message: 'No se envió porque esta dirección rebotó antes y está bloqueada.',
    });
    const raw = prisma.crm_message_events.create.mock.calls[0][0].data.raw.provider_error;
    expect(raw).toHaveLength(MAX_PROVIDER_ERROR_LENGTH);
    expect(raw).not.toContain('cliente@x.co');
    expect(raw).toContain('Address blacklisted');
  });

  it('r10 H4: a successful send stores no raw provider error', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_message_events.create.mock.calls[0][0].data).not.toHaveProperty('raw');
  });

  it('an invalid address is reported as such', async () => {
    const { recorder, prisma } = build();
    await recorder.capture(snapshot({ to: 'no-es-correo' }), { success: false, error: 'bad' });
    expect(prisma.crm_messages.create.mock.calls[0][0].data.status_reason_code).toBe('invalid_address');
  });

  it('stores the HTML gzip under the store prefix and marks it stored', async () => {
    const { recorder, prisma, s3 } = build();
    await recorder.capture(snapshot(), SENT);
    const [buffer, key, type] = s3.uploadFile.mock.calls[0];
    expect(key).toMatch(/^stores\/7\/outbound-email\/\d{4}\/\d{2}\/21\/body\.html\.gz$/);
    expect(type).toBe('application/gzip');
    expect(gunzipSync(buffer).toString('utf8')).toBe(snapshot().html);
    expect(prisma.crm_messages.update).toHaveBeenCalledWith({
      where: { id: 21 },
      data: { html_s3_key: key, storage_status: 'stored' },
    });
  });

  it('copies attachments to S3 with their metadata', async () => {
    const { recorder, prisma, s3 } = build();
    await recorder.capture(
      snapshot({
        attachments: [
          { filename: 'factura FE-1.zip', contentType: 'application/zip', content: Buffer.from('zip') },
          { filename: 'logo.png', contentType: 'image/png', cid: 'logo', content: Buffer.from('png') },
        ],
      }),
      SENT,
    );
    expect(s3.uploadFile.mock.calls[1][1]).toMatch(/\/21\/att-1-factura_FE-1\.zip$/);
    const rows = prisma.crm_message_attachments.createMany.mock.calls[0][0].data;
    expect(rows).toEqual([
      expect.objectContaining({ store_id: 7, message_id: 21, filename: 'factura FE-1.zip', size_bytes: 3, content_id: null, s3_key: expect.stringMatching(/att-1-/) }),
      expect.objectContaining({ filename: 'logo.png', content_id: 'logo', s3_key: expect.stringMatching(/att-2-logo\.png$/) }),
    ]);
  });

  it('r10 H3: stores what the invoice ZIP really held, so the inbox never promises a missing PDF', async () => {
    const zip = (...names: string[]) => {
      const archive = new AdmZip();
      for (const name of names) archive.addFile(name, Buffer.from('x'));
      return archive.toBuffer();
    };
    const { recorder, prisma } = build();
    const invoice = { store_id: 7, origin: 'notification' as const, origin_key: 'invoice_delivery' };
    await recorder.capture(
      snapshot({
        context: invoice,
        attachments: [{ filename: 'z1.zip', contentType: 'application/zip', content: zip('Factura-1.xml') }],
      }),
      SENT,
    );
    await recorder.capture(
      snapshot({
        context: invoice,
        attachments: [{ filename: 'z2.zip', contentType: 'application/zip', content: zip('Factura-2.pdf', 'Factura-2.xml') }],
      }),
      SENT,
    );
    const descriptions = prisma.crm_message_attachments.createMany.mock.calls.map(([arg]: any) => arg.data[0].description);
    expect(descriptions).toEqual([
      'Factura electrónica (ZIP con el XML de la DIAN, sin el PDF)',
      'Factura electrónica (ZIP con el PDF y el XML de la DIAN)',
    ]);
  });

  it('attachments above the cap keep only their metadata', async () => {
    const { recorder, prisma, s3 } = build();
    await recorder.capture(
      snapshot({
        attachments: [
          { filename: 'big.zip', contentType: 'application/zip', content: Buffer.alloc(MAX_STORED_ATTACHMENTS_BYTES + 1) },
        ],
      }),
      SENT,
    );
    expect(s3.uploadFile).toHaveBeenCalledTimes(1); // only the HTML
    expect(prisma.crm_message_attachments.createMany.mock.calls[0][0].data[0].s3_key).toBeNull();
  });

  it('S3 down: the message stays recorded with storage_status failed', async () => {
    const s3 = { uploadFile: jest.fn().mockRejectedValue(new Error('s3 down')) };
    const { recorder, prisma } = build(prismaMock(), s3);
    await expect(recorder.capture(snapshot(), SENT)).resolves.toBeUndefined();
    expect(prisma.crm_messages.create).toHaveBeenCalledTimes(1);
    expect(prisma.crm_messages.update).toHaveBeenCalledWith({
      where: { id: 21 },
      data: { html_s3_key: null, storage_status: 'failed' },
    });
  });

  it('protected content: no HTML nor attachment bytes stored, body replaced', async () => {
    const { recorder, prisma, s3 } = build();
    await recorder.capture(
      snapshot({
        context: { store_id: 7, origin: 'notification', origin_key: 'signature_otp', protected_content: true },
        html: '<p>Tu código es 123456</p>',
        attachments: [{ filename: 'qr.png', contentType: 'image/png', content: Buffer.from('qr') }],
      }),
      SENT,
    );
    expect(s3.uploadFile).not.toHaveBeenCalled();
    const data = prisma.crm_messages.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ body: PROTECTED_CONTENT_BODY, content_protected: true, storage_status: 'protected' });
    expect(JSON.stringify(data)).not.toContain('123456');
    expect(prisma.crm_message_attachments.createMany.mock.calls[0][0].data[0].s3_key).toBeNull();
    expect(prisma.crm_messages.update).not.toHaveBeenCalled();
  });

  it('database down: capture resolves and nothing is thrown', async () => {
    const prisma = prismaMock();
    prisma.crm_conversations.upsert.mockRejectedValue(new Error('db down'));
    const { recorder, s3 } = build(prisma);
    await expect(recorder.capture(snapshot(), SENT)).resolves.toBeUndefined();
    expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(s3.uploadFile).not.toHaveBeenCalled();
  });

  it('retries the conversation once after an insert race (P2002)', async () => {
    const prisma = prismaMock();
    prisma.crm_conversations.upsert
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }),
      )
      .mockResolvedValueOnce({ id: 12, customer_id: null });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot(), SENT);
    expect(prisma.crm_conversations.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.crm_messages.create.mock.calls[0][0].data.conversation_id).toBe(12);
  });

  it('several recipients: one message each, the unique SES id on the first and in provider_message_id_alt on the rest (r5 H4)', async () => {
    const prisma = prismaMock();
    prisma.crm_messages.create
      .mockResolvedValueOnce({ id: 21 })
      .mockResolvedValueOnce({ id: 22 })
      .mockResolvedValueOnce({ id: 23 });
    const { recorder } = build(prisma);
    await recorder.capture(snapshot({ to: 'a@x.co, B <b@x.co>, c@x.co' }), SENT);
    const calls = prisma.crm_messages.create.mock.calls.map((c) => c[0].data);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ provider_message_id: 'ses-1', provider_message_id_alt: '<rfc-1@vendix.online>' });
    expect(calls[1]).toMatchObject({ provider_message_id: null, provider_message_id_alt: 'ses-1' });
    expect(calls[2]).toMatchObject({ provider_message_id: null, provider_message_id_alt: 'ses-1' });
    expect(prisma.crm_conversations.upsert.mock.calls[1][0].create.contact_address).toBe('b@x.co');
  });

  it('an excluded first recipient (staff) does not take the SES id: the first recorded row does (r5 H4)', async () => {
    const prisma = prismaMock();
    prisma.crm_messages.create.mockResolvedValueOnce({ id: 21 }).mockResolvedValueOnce({ id: 22 });
    const { recorder } = build(prisma);
    const exclude_recipient = jest.fn(async (address: string) => address === 'staff@x.co');
    await recorder.capture(
      snapshot({ to: 'staff@x.co, a@x.co, b@x.co', context: { ...snapshot().context, exclude_recipient } }),
      SENT,
    );
    const calls = prisma.crm_messages.create.mock.calls.map((c) => c[0].data);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ provider_message_id: 'ses-1' });
    expect(calls[1]).toMatchObject({ provider_message_id: null, provider_message_id_alt: 'ses-1' });
  });

  describe('CRM messages (direct and campaigns) are linked, never duplicated', () => {
    const crmSnapshot = () =>
      snapshot({
        context: { store_id: 7, origin: 'campaign', origin_key: 'crm_campaign', origin_name: 'Black Friday', crm_message_id: 50 },
      });

    it('completes the existing row of the store and stores its HTML', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValue({ id: 50, html_s3_key: null, _count: { attachments: 0 } });
      const { recorder, s3 } = build(prisma);
      await recorder.capture(crmSnapshot(), SENT);
      expect(prisma.crm_messages.findFirst.mock.calls[0][0].where).toEqual({
        id: 50,
        store_id: 7,
        channel: 'email',
        direction: 'outbound',
      });
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(prisma.crm_conversations.upsert).not.toHaveBeenCalled();
      const update = prisma.crm_messages.update.mock.calls[0][0];
      expect(update.where).toEqual({ id: 50 });
      expect(update.data).toMatchObject({
        origin: 'campaign',
        origin_name: 'Black Friday',
        is_automatic: false,
        provider_message_id_alt: '<rfc-1@vendix.online>',
      });
      expect(update.data).not.toHaveProperty('status');
      // r4 H10: the template the campaign row already names is never cleared.
      expect(update.data).not.toHaveProperty('template_key');
      expect(update.data).not.toHaveProperty('email_template_id');
      expect(s3.uploadFile.mock.calls[0][1]).toMatch(/\/50\/body\.html\.gz$/);
    });

    it('r7 H3: a failed attempt writes its reason only while the row is not sent (a late capture never marks a sent email)', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValue({ id: 50, html_s3_key: null, _count: { attachments: 0 } });
      const { recorder } = build(prisma);
      await recorder.capture(crmSnapshot(), { success: false, error: 'SES 500' });
      expect(prisma.crm_messages.update.mock.calls[0][0].data).not.toHaveProperty('status_reason_code');
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: 50, status: { in: ['queued', 'sending', 'failed'] } },
        data: { status_reason_code: 'provider_error' },
      });

      prisma.crm_messages.updateMany.mockClear();
      await recorder.capture(crmSnapshot(), SENT);
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('a message of another store is not touched', async () => {
      const { recorder, prisma, s3 } = build();
      await recorder.capture(crmSnapshot(), SENT);
      expect(prisma.crm_messages.update).not.toHaveBeenCalled();
      expect(prisma.crm_message_events.create).not.toHaveBeenCalled();
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });

    it('a worker retry does not upload the content twice', async () => {
      const prisma = prismaMock();
      prisma.crm_messages.findFirst.mockResolvedValue({ id: 50, html_s3_key: 'k', _count: { attachments: 0 } });
      const { recorder, s3 } = build(prisma);
      await recorder.capture(crmSnapshot(), SENT);
      expect(s3.uploadFile).not.toHaveBeenCalled();
    });
  });

  it('a resend links the original only if it belongs to the store', async () => {
    const prisma = prismaMock();
    prisma.crm_messages.findFirst.mockResolvedValue({ id: 8 });
    const { recorder } = build(prisma);
    await recorder.capture(
      snapshot({
        context: { store_id: 7, origin: 'resend', origin_key: 'invoice_delivery', resent_from_message_id: 8, sent_by_user_id: 3 },
      }),
      SENT,
    );
    expect(prisma.crm_messages.create.mock.calls[0][0].data.resent_from_message_id).toBe(8);
    expect(prisma.crm_messages.findFirst.mock.calls[0][0].where).toEqual({ id: 8, store_id: 7 });
    expect(prisma.crm_message_events.create.mock.calls[1][0].data).toMatchObject({
      message_id: 8,
      event_type: 'resent',
    });
  });

  it('r7 N7: a resend whose original is of another store (or gone) is recorded without the link nor the resent event', async () => {
    const prisma = prismaMock();
    prisma.crm_messages.findFirst.mockResolvedValue(null);
    const { recorder } = build(prisma);
    await recorder.capture(
      snapshot({
        context: { store_id: 7, origin: 'resend', origin_key: 'invoice_delivery', resent_from_message_id: 99, sent_by_user_id: 3 },
      }),
      SENT,
    );
    expect(prisma.crm_messages.findFirst.mock.calls[0][0].where).toEqual({ id: 99, store_id: 7 });
    expect(prisma.crm_messages.create.mock.calls[0][0].data.resent_from_message_id).toBeNull();
    expect(prisma.crm_message_events.create.mock.calls.map((call) => call[0].data.event_type)).not.toContain('resent');
  });

  it('gives up after the timeout without rejecting; a query that never settles frees its slot at the hard limit', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const prisma = prismaMock();
      prisma.users.findFirst.mockReturnValue(new Promise(() => undefined));
      const { recorder } = build(prisma);
      let settled = false;
      const pending = recorder.capture(snapshot(), SENT).then(() => (settled = true));
      // The limit starts once the capture holds its slot (next microtask).
      await jest.advanceTimersByTimeAsync(10_001);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      expect(settled).toBe(false); // still holds its slot (r2 H4)
      await jest.advanceTimersByTimeAsync(CAPTURE_SLOT_HARD_LIMIT_MS - 10_000);
      await expect(pending).resolves.toBe(true);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('slot released'));
    } finally {
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  it('a timed-out capture keeps its slot until its query ends: never a ninth one on the database (r2 H4)', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const prisma = prismaMock();
      const releases: Array<() => void> = [];
      prisma.users.findFirst.mockImplementation(
        () => new Promise((resolve) => releases.push(() => resolve(null))),
      );
      const { recorder } = build(prisma);
      const hung = Array.from({ length: MAX_CAPTURES_IN_FLIGHT }, () => recorder.capture(snapshot(), SENT));
      const ninth = recorder.capture(snapshot(), SENT);
      await jest.advanceTimersByTimeAsync(10_001);
      // The eight hung captures timed out (logged), but their queries still run.
      expect(error).toHaveBeenCalledWith(expect.stringContaining('timed out'));
      expect(prisma.users.findFirst).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT);
      // One query ends: its slot goes to the ninth capture.
      releases.shift()!();
      await jest.advanceTimersByTimeAsync(0);
      await hung[0];
      expect(prisma.users.findFirst).toHaveBeenCalledTimes(MAX_CAPTURES_IN_FLIGHT + 1);
      // A late capture stops before writing anything.
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
      prisma.users.findFirst.mockResolvedValue(null);
      releases.splice(0).forEach((release) => release());
      await jest.advanceTimersByTimeAsync(0);
      await expect(Promise.all([...hung, ninth])).resolves.toHaveLength(MAX_CAPTURES_IN_FLIGHT + 1);
    } finally {
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  it('attachment metadata without bytes (snapshot above the limit) is stored with its size, nothing uploaded (r2 H8)', async () => {
    const { recorder, prisma, s3 } = build();
    await recorder.capture(
      snapshot({ attachments: [{ filename: 'big.pdf', contentType: 'application/pdf', size: MAX_STORED_ATTACHMENTS_BYTES + 1 }] }),
      SENT,
    );
    expect(s3.uploadFile).toHaveBeenCalledTimes(1); // only the HTML
    expect(prisma.crm_message_attachments.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ filename: 'big.pdf', size_bytes: MAX_STORED_ATTACHMENTS_BYTES + 1, s3_key: null }),
    ]);
  });

  it('helpers: provider column and summary', () => {
    expect(outboundProviderColumn('ses')).toBe('ses_email');
    expect(outboundProviderColumn('smtp')).toBe('ses_email');
    expect(outboundProviderColumn('console')).toBe('console_email');
    expect(summarize('  texto   plano ', '<p>x</p>')).toBe('texto plano');
    expect(summarize(undefined, `<p>${'a'.repeat(600)}</p>`)).toHaveLength(500);
  });

  describe('stripTags (r5 H13)', () => {
    it('drops tags and the style, script and head blocks with their content', () => {
      expect(
        stripTags('<html><HEAD><title>t</title></HEAD><style>p{}</style><body><p>Hola</p><script>x()</script>chau</body></html>')
          .replace(/\s+/g, ' ')
          .trim(),
      ).toBe('Hola chau');
      // <header> is not <head>: its text stays.
      expect(stripTags('<header>Arriba</header><p>x</p>').replace(/\s+/g, ' ').trim()).toBe('Arriba x');
      // An unclosed block keeps its text, like the former regex.
      expect(stripTags('<style>p{}<p>Hola').replace(/\s+/g, ' ').trim()).toBe('p{} Hola');
      expect(stripTags('a < b')).toBe('a < b');
    });

    it('keeps its cuts aligned after letters whose lowercase is longer (İ)', () => {
      expect(
        stripTags('<p>İİİİ</p><STYLE>p{}</STYLE>fin').replace(/\s+/g, ' ').trim(),
      ).toBe('İİİİ fin');
    });

    it('is linear on hostile HTML: unclosed blocks and stray < over 2 MB take well under a second', () => {
      const hostile = `${'<style>'.repeat(150_000)}${'<script x'.repeat(50_000)}${'<'.repeat(400_000)}`;
      const started = Date.now();
      const summary = summarize(undefined, hostile);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(summary).not.toBeNull();
    });
  });
});

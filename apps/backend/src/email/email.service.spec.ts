// Not `virtual`: nodemailer is installed, and a virtual mock is skipped when an
// earlier spec of the same Jest worker already resolved the real package.
jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

import { createTransport } from 'nodemailer';
import { EmailService } from './email.service';
import type {
  EmailProvider,
  EmailResult,
  OutboundEmailLogContext,
} from './interfaces/email.interface';
import { OutboundEmailContext } from './outbound-log/outbound-email-context';
import { OutboundEmailReplyToService } from './outbound-log/outbound-email-reply-to.service';
import {
  MAX_STORED_ATTACHMENTS_BYTES,
  OutboundEmailRecorderService,
  OutboundEmailSnapshot,
  outboundProviderColumn,
} from './outbound-log/outbound-email-recorder.service';

/**
 * QUI-1198 golden rule: recording an email in the store inbox never stops,
 * delays nor changes the send. Every case checks the provider got the same
 * arguments as without recording and the caller got the same result.
 */
describe('EmailService — outbound email log (QUI-1198)', () => {
  const SENT: EmailResult = {
    success: true,
    messageId: '<abc@vendix.online>',
    providerMessageId: 'ses-1',
  };
  const ctx: OutboundEmailLogContext = {
    store_id: 7,
    origin: 'notification',
    origin_key: 'order_created',
  };
  const from = { name: 'Tienda', email: 'tienda@x.co' };
  const attachments = [
    { filename: 'f.zip', content: Buffer.from('zip'), contentType: 'application/zip' },
  ];

  function providerMock(): jest.Mocked<EmailProvider> {
    return {
      sendEmail: jest.fn().mockResolvedValue({ ...SENT }),
      sendEmailWithAttachments: jest.fn().mockResolvedValue({ ...SENT }),
      sendVerificationEmail: jest.fn().mockResolvedValue({ ...SENT }),
      sendPasswordResetEmail: jest.fn().mockResolvedValue({ ...SENT }),
      sendWelcomeEmail: jest.fn().mockResolvedValue({ ...SENT }),
      sendInvitationEmail: jest.fn().mockResolvedValue({ ...SENT }),
    };
  }

  function build(recorder?: Partial<OutboundEmailRecorderService>) {
    const config = { get: jest.fn().mockReturnValue(undefined) } as any;
    const service = new EmailService(
      config,
      recorder as OutboundEmailRecorderService | undefined,
    );
    const provider = providerMock();
    (service as any).provider = provider;
    return { service, provider };
  }

  /** A recorder backed by a real OutboundEmailRecorderService over failing deps. */
  function realRecorder(prisma: any, s3?: any) {
    return new OutboundEmailRecorderService(prisma, s3);
  }

  const failingRecorders: Array<[string, () => Partial<OutboundEmailRecorderService>]> = [
    [
      'throws synchronously',
      () => ({
        capture: jest.fn(() => {
          throw new Error('boom');
        }) as any,
      }),
    ],
    ['rejects', () => ({ capture: jest.fn().mockRejectedValue(new Error('down')) })],
    ['never resolves', () => ({ capture: jest.fn(() => new Promise<void>(() => undefined)) })],
    [
      'has its database down',
      () =>
        realRecorder({
          users: { findFirst: jest.fn().mockRejectedValue(new Error('db down')) },
          crm_conversations: { upsert: jest.fn().mockRejectedValue(new Error('db down')) },
          crm_messages: { create: jest.fn().mockRejectedValue(new Error('db down')) },
        }),
    ],
    [
      'has S3 down',
      () =>
        realRecorder(
          {
            users: { findFirst: jest.fn().mockResolvedValue(null) },
            crm_conversations: {
              upsert: jest.fn().mockResolvedValue({ id: 1, customer_id: null }),
              updateMany: jest.fn(),
            },
            crm_messages: {
              create: jest.fn().mockResolvedValue({ id: 2 }),
              update: jest.fn().mockResolvedValue({}),
            },
            crm_message_events: { create: jest.fn().mockResolvedValue({}) },
            crm_message_attachments: { createMany: jest.fn().mockResolvedValue({}) },
          },
          { uploadFile: jest.fn().mockRejectedValue(new Error('s3 down')) },
        ),
    ],
  ];

  describe.each(failingRecorders)('when the recorder %s', (_label, makeRecorder) => {
    it('sendEmail calls the provider once with the same arguments and returns its result', async () => {
      const { service, provider } = build(makeRecorder());
      const result = await service.sendEmail('c@x.co', 'Asunto', '<p>Hola</p>', 'Hola', from, {
        outbound_log: ctx,
      });
      expect(provider.sendEmail).toHaveBeenCalledTimes(1);
      expect(provider.sendEmail).toHaveBeenCalledWith('c@x.co', 'Asunto', '<p>Hola</p>', 'Hola', from);
      expect(result).toEqual(SENT);
    });

    it('sendEmailWithAttachments calls the provider once with the same arguments and returns its result', async () => {
      const { service, provider } = build(makeRecorder());
      const result = await service.sendEmailWithAttachments(
        'c@x.co',
        'Factura',
        '<p>F</p>',
        attachments,
        'F',
        from,
        { outbound_log: ctx },
      );
      expect(provider.sendEmailWithAttachments).toHaveBeenCalledTimes(1);
      expect(provider.sendEmailWithAttachments).toHaveBeenCalledWith(
        'c@x.co',
        'Factura',
        '<p>F</p>',
        attachments,
        'F',
        from,
      );
      expect(result).toEqual(SENT);
    });
  });

  it('does not wait for a recorder that hangs', async () => {
    const { service } = build({ capture: jest.fn(() => new Promise<void>(() => undefined)) });
    const started = Date.now();
    await service.sendEmail('c@x.co', 's', '<p/>', undefined, undefined, { outbound_log: ctx });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('survives a context that cannot be serialized (circular)', async () => {
    const circular: any = { ...ctx };
    circular.self = circular;
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service, provider } = build({ capture });
    const result = await service.sendEmail('c@x.co', 's', '<p/>', undefined, undefined, {
      outbound_log: circular,
    });
    expect(provider.sendEmail).toHaveBeenCalledWith('c@x.co', 's', '<p/>', undefined, undefined);
    expect(result).toEqual(SENT);
  });

  it('sends exactly the same provider arguments with and without outbound_log (differential)', async () => {
    const a = build({ capture: jest.fn().mockResolvedValue(undefined) });
    const b = build({ capture: jest.fn().mockResolvedValue(undefined) });
    await a.service.sendEmail('c@x.co', 's', '<p/>', 't', from);
    await b.service.sendEmail('c@x.co', 's', '<p/>', 't', from, { outbound_log: ctx });
    expect(b.provider.sendEmail.mock.calls).toEqual(a.provider.sendEmail.mock.calls);

    await a.service.sendEmailWithAttachments('c@x.co', 's', '<p/>', attachments, 't', from);
    await b.service.sendEmailWithAttachments('c@x.co', 's', '<p/>', attachments, 't', from, {
      outbound_log: ctx,
    });
    expect(b.provider.sendEmailWithAttachments.mock.calls).toEqual(
      a.provider.sendEmailWithAttachments.mock.calls,
    );
  });

  it('without context does not call the recorder (internal emails stay out)', async () => {
    const capture = jest.fn();
    const { service } = build({ capture });
    await service.sendEmail('staff@x.co', 's', '<p/>');
    await service.sendEmailWithAttachments('staff@x.co', 's', '<p/>', attachments);
    expect(capture).not.toHaveBeenCalled();
  });

  it('captures a snapshot with the sent content and the provider result', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service } = build({ capture });
    await service.sendEmailWithAttachments('c@x.co', 'Factura', '<p>F</p>', attachments, 'F', from, {
      outbound_log: ctx,
    });
    const [snapshot, result] = capture.mock.calls[0] as [OutboundEmailSnapshot, EmailResult];
    expect(snapshot).toMatchObject({
      context: ctx,
      provider: outboundProviderColumn(service.getProviderName()),
      to: 'c@x.co',
      subject: 'Factura',
      html: '<p>F</p>',
      text: 'F',
    });
    expect(snapshot.attachments).toEqual([
      { filename: 'f.zip', contentType: 'application/zip', cid: undefined, size: 3, content: attachments[0].content },
    ]);
    expect(result).toEqual(SENT);
  });

  it('a snapshot above the stored-attachments limit keeps only metadata, the provider still gets the bytes (r2 H8)', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service, provider } = build({ capture });
    const big = [{ filename: 'big.pdf', content: Buffer.alloc(MAX_STORED_ATTACHMENTS_BYTES + 1), contentType: 'application/pdf' }];
    await service.sendEmailWithAttachments('c@x.co', 'Factura', '<p>F</p>', big, 'F', from, { outbound_log: ctx });
    const [snapshot] = capture.mock.calls[0] as [OutboundEmailSnapshot];
    expect(snapshot.attachments).toEqual([
      { filename: 'big.pdf', contentType: 'application/pdf', cid: undefined, size: MAX_STORED_ATTACHMENTS_BYTES + 1 },
    ]);
    expect(provider.sendEmailWithAttachments.mock.calls[0][3]).toBe(big);
  });

  it('records a failed send too (provider throws), returning the same failure as before', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service, provider } = build({ capture });
    provider.sendEmail.mockRejectedValue(new Error('smtp down'));
    const result = await service.sendEmail('c@x.co', 's', '<p/>', undefined, undefined, {
      outbound_log: ctx,
    });
    expect(result).toEqual({ success: false, error: 'smtp down' });
    expect(capture.mock.calls[0][1]).toEqual({ success: false, error: 'smtp down' });
  });

  it('r4 H2: an implicit OutboundEmailContext alone never records (internal sends inside a run stay out); the explicit one does', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service, provider } = build({ capture });
    const result = await OutboundEmailContext.run(ctx, async () => {
      // e.g. a staff notice or a staff password reset fired inside a customer `run`.
      const plain = await service.sendEmail('equipo@x.co', 's', '<p/>');
      await service.sendEmailWithAttachments('equipo@x.co', 's', '<p/>', []);
      return plain;
    });
    expect(capture).not.toHaveBeenCalled();
    expect(provider.sendEmail).toHaveBeenCalledWith('equipo@x.co', 's', '<p/>', undefined, undefined);
    expect(result).toEqual(SENT);

    const explicit: OutboundEmailLogContext = { ...ctx, origin: 'flow', origin_key: 'workflow_email' };
    await OutboundEmailContext.run(ctx, () =>
      service.sendEmail('c@x.co', 's', '<p/>', undefined, undefined, { outbound_log: explicit }),
    );
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0].context).toEqual(explicit);
  });

  it('outbound_log: null marks an internal email: never recorded, even inside an implicit context', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service, provider } = build({ capture });
    const result = await OutboundEmailContext.run(ctx, () =>
      service.sendEmail('equipo@x.co', 's', '<p/>', undefined, undefined, { outbound_log: null }),
    );
    expect(capture).not.toHaveBeenCalled();
    expect(provider.sendEmail).toHaveBeenCalledWith('equipo@x.co', 's', '<p/>', undefined, undefined);
    expect(result).toEqual(SENT);
  });

  it('a sender transaction that rolls back does not affect the record (the recorder gets no client)', async () => {
    const capture = jest.fn().mockResolvedValue(undefined);
    const { service } = build({ capture });
    const tx = { crm_messages: { create: jest.fn() } };
    await expect(
      (async () => {
        await service.sendEmail('c@x.co', 's', '<p/>', undefined, undefined, { outbound_log: ctx });
        throw new Error('rollback');
      })(),
    ).rejects.toThrow('rollback');
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0]).toHaveLength(2);
    expect(tx.crm_messages.create).not.toHaveBeenCalled();
  });

  describe('helpers rendered inside the provider', () => {
    it('welcome: the provider never sees outbound_log; the rendered HTML is recorded', async () => {
      const capture = jest.fn().mockResolvedValue(undefined);
      const { service, provider } = build({ capture });
      const options = { userType: 'customer' as const, storeName: 'Tienda', outbound_log: { ...ctx, origin_key: 'account_welcome' } };
      await service.sendWelcomeEmail('c@x.co', 'Ana', options);
      expect(provider.sendWelcomeEmail).toHaveBeenCalledWith('c@x.co', 'Ana', {
        userType: 'customer',
        storeName: 'Tienda',
      });
      const snapshot = capture.mock.calls[0][0] as OutboundEmailSnapshot;
      expect(snapshot.context.origin_key).toBe('account_welcome');
      expect(snapshot.html.length).toBeGreaterThan(0);
    });

    it('welcome without outbound_log passes the very same options object', async () => {
      const capture = jest.fn();
      const { service, provider } = build({ capture });
      const options = { userType: 'staff' as const };
      await service.sendWelcomeEmail('s@x.co', 'Ana', options);
      expect(provider.sendWelcomeEmail.mock.calls[0][2]).toBe(options);
      expect(capture).not.toHaveBeenCalled();
    });

    it('password reset is recorded as protected content, without its HTML', async () => {
      const capture = jest.fn().mockResolvedValue(undefined);
      const { service, provider } = build({ capture });
      await service.sendPasswordResetEmail('c@x.co', 'secret-token', 'Ana', {
        storeName: 'Tienda',
        outbound_log: { ...ctx, origin_key: 'account_password_reset' },
      });
      expect(provider.sendPasswordResetEmail).toHaveBeenCalledWith('c@x.co', 'secret-token', 'Ana', {
        storeName: 'Tienda',
      });
      const snapshot = capture.mock.calls[0][0] as OutboundEmailSnapshot;
      expect(snapshot.context.protected_content).toBe(true);
      expect(snapshot.html).toBe('');
      expect(snapshot.text).toBeUndefined();
      expect(JSON.stringify(snapshot)).not.toContain('secret-token');
    });

    it('r8 H6: a provider that throws still throws to the caller, and the failed attempt is recorded', async () => {
      const capture = jest.fn().mockResolvedValue(undefined);
      const { service, provider } = build({ capture });
      const boom = new Error('SES down');
      provider.sendPasswordResetEmail.mockRejectedValueOnce(boom);
      provider.sendWelcomeEmail.mockRejectedValueOnce(boom);

      await expect(
        service.sendPasswordResetEmail('c@x.co', 'secret-token', 'Ana', {
          outbound_log: { ...ctx, origin_key: 'account_password_reset' },
        }),
      ).rejects.toBe(boom);
      await expect(
        service.sendWelcomeEmail('c@x.co', 'Ana', {
          userType: 'customer',
          outbound_log: { ...ctx, origin_key: 'account_welcome' },
        }),
      ).rejects.toBe(boom);

      expect(capture).toHaveBeenCalledTimes(2);
      const [resetSnapshot, resetResult] = capture.mock.calls[0];
      expect((resetSnapshot as OutboundEmailSnapshot).context.protected_content).toBe(true);
      expect((resetSnapshot as OutboundEmailSnapshot).html).toBe('');
      expect(resetResult).toEqual({ success: false, error: 'SES down' });
      const [welcomeSnapshot, welcomeResult] = capture.mock.calls[1];
      expect((welcomeSnapshot as OutboundEmailSnapshot).context.origin_key).toBe('account_welcome');
      expect(welcomeResult).toEqual({ success: false, error: 'SES down' });
    });

    it('r8 H6: a throwing provider without outbound_log records nothing and still throws', async () => {
      const capture = jest.fn();
      const { service, provider } = build({ capture });
      provider.sendPasswordResetEmail.mockRejectedValueOnce(new Error('down'));
      await expect(service.sendPasswordResetEmail('s@x.co', 't', 'Ana')).rejects.toThrow('down');
      expect(capture).not.toHaveBeenCalled();
    });
  });

  describe('inbox Reply-To (QUI-1198 P6)', () => {
    const MAILBOX = 'bandeja-00112233445566778899aabbccddeeff@recepcion.vendix.online';

    function buildWithReplyTo(resolve: jest.Mock) {
      const config = { get: jest.fn().mockReturnValue(undefined) } as any;
      const service = new EmailService(
        config,
        { capture: jest.fn().mockResolvedValue(undefined) } as any,
        { resolve } as any,
      );
      const provider = providerMock();
      (service as any).provider = provider;
      return { service, provider };
    }

    it('setting off (resolver answers null): the provider gets the very same from object (differential)', async () => {
      const resolve = jest.fn().mockReturnValue(null);
      const { service, provider } = buildWithReplyTo(resolve);
      const plain = build({ capture: jest.fn().mockResolvedValue(undefined) });
      await service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: ctx });
      await plain.service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from);
      expect(resolve).toHaveBeenCalledWith(7, 'a@x.co');
      expect(provider.sendEmail.mock.calls[0]).toEqual(plain.provider.sendEmail.mock.calls[0]);
      expect(provider.sendEmail.mock.calls[0][4]).toBe(from);
    });

    it('setting on: same visible name, Reply-To to the store inbox mailbox (also with attachments)', async () => {
      const { service, provider } = buildWithReplyTo(jest.fn().mockReturnValue(MAILBOX));
      await service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: ctx });
      await service.sendEmailWithAttachments('a@x.co', 'S', '<p>h</p>', attachments, 't', from, {
        outbound_log: ctx,
      });
      expect(provider.sendEmail).toHaveBeenCalledWith('a@x.co', 'S', '<p>h</p>', 't', {
        name: 'Tienda',
        email: MAILBOX,
      });
      expect(provider.sendEmailWithAttachments.mock.calls[0][5]).toEqual({
        name: 'Tienda',
        email: MAILBOX,
      });
    });

    it('setting on without a caller from: keeps the platform name', async () => {
      const { service, provider } = buildWithReplyTo(jest.fn().mockReturnValue(MAILBOX));
      await service.sendEmail('a@x.co', 'S', '<p>h</p>', undefined, undefined, { outbound_log: ctx });
      expect(provider.sendEmail.mock.calls[0][4]).toEqual({
        name: (service as any).config.fromName,
        email: MAILBOX,
      });
    });

    it('a resolver that throws never stops the send: same from, same result', async () => {
      const { service, provider } = buildWithReplyTo(
        jest.fn(() => {
          throw new Error('boom');
        }),
      );
      const result = await service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, {
        outbound_log: ctx,
      });
      expect(provider.sendEmail).toHaveBeenCalledTimes(1);
      expect(provider.sendEmail.mock.calls[0][4]).toBe(from);
      expect(result).toEqual(SENT);
    });

    it('golden rule: a store whose Reply-To lookup hangs (cold cache, slow database) is sent at once with its current from', async () => {
      const prisma = {
        store_settings: { findUnique: jest.fn(() => new Promise(() => undefined)) },
        crm_email_mailboxes: { findUnique: jest.fn(), create: jest.fn() },
      };
      const env: Record<string, string> = {
        EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
        EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
        EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
        EMAIL_RECEPTION_ENVIRONMENT: 'production',
        EMAIL_RECEPTION_DOMAIN: 'recepcion.vendix.online',
      };
      const replyTo = new OutboundEmailReplyToService(
        prisma as any,
        { get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback) } as any,
      );
      const { service, provider } = buildWithReplyTo(
        jest.fn((id: number, to: string) => replyTo.resolve(id, to)),
      );
      const sending = service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: ctx });
      // The provider is called in the same tick: nothing was awaited before it.
      expect(provider.sendEmail).toHaveBeenCalledTimes(1);
      expect(provider.sendEmail.mock.calls[0][4]).toBe(from);
      await expect(sending).resolves.toEqual(SENT);
      expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
    });

    it('r7 H1: with the setting on, a copy to the store staff keeps its current from; the customer gets the inbox mailbox', async () => {
      const env: Record<string, string> = {
        EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
        EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
        EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
        EMAIL_RECEPTION_ENVIRONMENT: 'production',
        EMAIL_RECEPTION_DOMAIN: 'recepcion.vendix.online',
      };
      const prisma = {
        store_settings: {
          findUnique: jest.fn().mockResolvedValue({ settings: { crm: { email_replies_to_inbox: true } } }),
        },
        users: { findMany: jest.fn().mockResolvedValue([{ email: 'asesor@tienda.co' }]) },
        organizations: { findFirst: jest.fn().mockResolvedValue({ email: 'info@tienda.co' }) },
        crm_email_mailboxes: {
          findUnique: jest.fn().mockResolvedValue({
            local_part: 'bandeja-00112233445566778899aabbccddeeff',
            domain: 'recepcion.vendix.online',
          }),
          create: jest.fn(),
        },
      };
      const replyTo = new OutboundEmailReplyToService(
        prisma as any,
        { get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback) } as any,
      );
      replyTo.resolve(7, 'cliente@x.co');
      await new Promise<void>((resolve) => setImmediate(resolve));
      const { service, provider } = buildWithReplyTo(
        jest.fn((id: number, to: string) => replyTo.resolve(id, to)),
      );
      await service.sendEmailWithAttachments('Asesor@Tienda.co', 'S', '<p>h</p>', attachments, 't', from, {
        outbound_log: ctx,
      });
      await service.sendEmail('info@tienda.co', 'S', '<p>h</p>', 't', from, { outbound_log: ctx });
      await service.sendEmail('cliente@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: ctx });
      expect(provider.sendEmailWithAttachments.mock.calls[0][5]).toBe(from);
      expect(provider.sendEmail.mock.calls[0][4]).toBe(from);
      expect(provider.sendEmail.mock.calls[1][4]).toEqual({ name: 'Tienda', email: MAILBOX });
    });

    it('emails that are not registered (no context or outbound_log: null) never ask for a Reply-To', async () => {
      const resolve = jest.fn().mockReturnValue(MAILBOX);
      const { service, provider } = buildWithReplyTo(resolve);
      await service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from);
      await service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: null });
      await OutboundEmailContext.run(ctx, () =>
        service.sendEmail('a@x.co', 'S', '<p>h</p>', 't', from, { outbound_log: null }),
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(provider.sendEmail.mock.calls.every((call) => call[4] === from)).toBe(true);
    });
  });
});

describe('EmailService — configuración del proveedor', () => {
  const env = process.env;

  beforeEach(() => {
    process.env = { NODE_ENV: 'test' };
    jest.mocked(createTransport).mockClear();
  });
  afterEach(() => {
    process.env = env;
  });

  it('el correo sale por el proveedor configurado, con su configuración completa', async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: 'm1' });
    jest.mocked(createTransport).mockReturnValueOnce({ sendMail } as never);
    const fixed: Record<string, string> = {
      EMAIL_PROVIDER: 'ses',
      SMTP_PORT: '2587',
      SMTP_SECURE: 'true',
    };
    const config = { get: (key: string) => fixed[key] ?? `valor-${key}` };
    const service = new EmailService(config as never);

    const [transport] = jest.mocked(createTransport).mock.calls[0] as unknown as [
      { host: string; port: number; secure: boolean; auth: Record<string, string> },
    ];
    expect(transport).toMatchObject({ host: 'valor-SMTP_HOST', port: 2587, secure: true });
    expect(Object.values(transport.auth)).toEqual([
      expect.stringMatching(/^valor-/),
      expect.stringMatching(/^valor-/),
    ]);

    const result = await service.sendVerificationEmail('a@x.co', 'token-1', 'Ana');
    expect(result.success).toBe(true);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0][0]).toMatchObject({
      to: 'a@x.co',
      html: expect.stringContaining('token-1'),
    });
  });
});

import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  OutboundEmailReplyToService,
  REPLY_TO_CACHE_TTL_MS,
} from './outbound-email-reply-to.service';

/** Lets the background lookup started by `resolve` finish. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** First send starts the lookup (cold cache, answers null); the next one reads it. */
async function warm(
  service: OutboundEmailReplyToService,
  storeId = 7,
  to = CUSTOMER,
): Promise<string | null> {
  expect(service.resolve(storeId, to)).toBeNull();
  await settle();
  return service.resolve(storeId, to);
}

const DOMAIN = 'recepcion.vendix.online';
const CUSTOMER = 'cliente@correo.co';
const STAFF = 'asesor@tienda.co';
const ORGANIZATION_MAILBOX = 'info@tienda.co';
const ON = { crm: { email_replies_to_inbox: true } };

function setup(
  options: {
    env?: Record<string, string>;
    settings?: unknown;
    mailbox?: unknown;
    staff?: Array<{ email: string | null }>;
  } = {},
) {
  const env: Record<string, string> = {
    EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
    EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
    EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
    EMAIL_RECEPTION_ENVIRONMENT: 'production',
    EMAIL_RECEPTION_DOMAIN: DOMAIN,
    ...options.env,
  };
  const config = { get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback) };
  const prisma = {
    store_settings: {
      findUnique: jest.fn().mockResolvedValue(
        'settings' in options ? { settings: options.settings } : { settings: ON },
      ),
    },
    users: {
      findMany: jest.fn().mockResolvedValue(options.staff ?? [{ email: 'Asesor@Tienda.co' }, { email: null }]),
    },
    organizations: {
      findFirst: jest.fn().mockResolvedValue({ email: 'INFO@tienda.co' }),
    },
    crm_email_mailboxes: {
      findUnique: jest.fn().mockResolvedValue(options.mailbox ?? null),
      create: jest.fn(async ({ data }: { data: { local_part: string; domain: string } }) => ({
        local_part: data.local_part,
        domain: data.domain,
      })),
    },
  };
  const service = new OutboundEmailReplyToService(prisma as never, config as never);
  return { service, prisma, config };
}

describe('OutboundEmailReplyToService (QUI-1198 P6)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('without email reception in the environment answers null without touching the database', async () => {
    const { service, prisma } = setup({ env: { EMAIL_RECEPTION_SQS_QUEUE_URL: '' } });
    expect(service.resolve(7, CUSTOMER)).toBeNull();
    await settle();
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
    expect(prisma.crm_email_mailboxes.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['no settings row', null],
    ['no crm block', { general: {} }],
    ['the setting off', { crm: { email_replies_to_inbox: false } }],
    ['a truthy value that is not true', { crm: { email_replies_to_inbox: 'true' } }],
  ])('with %s keeps the Reply-To and creates no mailbox', async (_name, settings) => {
    const { service, prisma } = setup({ settings });
    expect(await warm(service)).toBeNull();
    expect(prisma.crm_email_mailboxes.create).not.toHaveBeenCalled();
  });

  it('setting on: creates the store mailbox once with a random token and caches the address', async () => {
    const { service, prisma } = setup();
    const first = await warm(service);
    expect(first).toMatch(/^bandeja-[0-9a-f]{32}@recepcion\.vendix\.online$/);
    expect(prisma.crm_email_mailboxes.create).toHaveBeenCalledWith({
      data: { store_id: 7, local_part: first!.split('@')[0], domain: DOMAIN },
      select: { local_part: true, domain: true },
    });
    expect(service.resolve(7, CUSTOMER)).toBe(first);
    await settle();
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it('reuses the existing mailbox of the store', async () => {
    const mailbox = { local_part: 'bandeja-ffeeddccbbaa99887766554433221100', domain: DOMAIN };
    const { service, prisma } = setup({ mailbox });
    expect(await warm(service)).toBe(`${mailbox.local_part}@${DOMAIN}`);
    expect(prisma.crm_email_mailboxes.findUnique).toHaveBeenCalledWith({
      where: { store_id: 7 },
      select: { local_part: true, domain: true },
    });
    expect(prisma.crm_email_mailboxes.create).not.toHaveBeenCalled();
  });

  it('two sends racing to create the mailbox: the loser reads the winner row', async () => {
    const winner = { local_part: 'bandeja-0123456789abcdef0123456789abcdef', domain: DOMAIN };
    const { service, prisma } = setup();
    prisma.crm_email_mailboxes.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    prisma.crm_email_mailboxes.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' }),
    );
    expect(await warm(service)).toBe(`${winner.local_part}@${DOMAIN}`);
  });

  it('a mailbox of another reception domain is not used', async () => {
    const { service } = setup({
      mailbox: { local_part: 'bandeja-ffeeddccbbaa99887766554433221100', domain: 'recepcion-stg.vendix.online' },
    });
    expect(await warm(service)).toBeNull();
  });

  it('a reception domain that is not approved keeps the Reply-To', async () => {
    const { service, prisma } = setup({ env: { EMAIL_RECEPTION_DOMAIN: 'evil.example' } });
    expect(await warm(service)).toBeNull();
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
  });

  it('database down: answers null (never throws) and does not query again during a short pause', async () => {
    const { service, prisma } = setup();
    prisma.store_settings.findUnique.mockRejectedValue(new Error('db down'));
    expect(await warm(service)).toBeNull();
    await settle();
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it('golden rule: resolve never waits for the database; a hanging lookup is started once and fills the cache later', async () => {
    const { service, prisma } = setup();
    let release!: (value: unknown) => void;
    prisma.store_settings.findUnique.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    // Synchronous answer: there is nothing to await on the send path.
    expect(service.resolve(7, CUSTOMER)).toBeNull();
    expect(service.resolve(7, CUSTOMER)).toBeNull();
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
    release({ settings: ON });
    await settle();
    expect(service.resolve(7, CUSTOMER)).toMatch(/^bandeja-/);
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it('an expired answer is served while it refreshes in the background; the setting off is honored right after', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const { service, prisma } = setup();
    const address = await warm(service);
    expect(address).toMatch(/^bandeja-/);
    prisma.store_settings.findUnique.mockResolvedValue({ settings: { crm: { email_replies_to_inbox: false } } });
    jest.advanceTimersByTime(REPLY_TO_CACHE_TTL_MS + 1);
    expect(service.resolve(7, CUSTOMER)).toBe(address);
    await settle();
    expect(service.resolve(7, CUSTOMER)).toBeNull();
  });

  describe('r7 H1: an internal recipient never gets the inbox Reply-To', () => {
    it('loads the staff of the store organization and the organization mailbox in the same background lookup', async () => {
      const { service, prisma } = setup();
      await warm(service);
      expect(prisma.users.findMany).toHaveBeenCalledWith({
        where: {
          organizations: { stores: { some: { id: 7 } } },
          user_roles: { some: { roles: { name: { notIn: ['customer', 'super_admin'] } } } },
        },
        select: { email: true },
        take: 5_001,
      });
      expect(prisma.organizations.findFirst).toHaveBeenCalledWith({
        where: { stores: { some: { id: 7 } } },
        select: { email: true },
      });
    });

    it.each([
      ['a staff member (any case)', ' ASESOR@tienda.co '],
      ['the organization mailbox', ORGANIZATION_MAILBOX],
      ['a Vendix reception mailbox', 'flujos-0123456789abcdef0123456789abcdef@recepcion.vendix.online'],
      ['a customer copied with a staff member', `${CUSTOMER}, Asesor <${STAFF}>`],
    ])('%s keeps the current Reply-To', async (_name, to) => {
      const { service } = setup();
      expect(await warm(service)).toMatch(/^bandeja-/);
      expect(service.resolve(7, to)).toBeNull();
    });

    it('a customer, alone or with another customer, gets the inbox mailbox', async () => {
      const { service } = setup();
      const address = await warm(service);
      expect(address).toMatch(/^bandeja-/);
      expect(service.resolve(7, `Cliente <${CUSTOMER}>; otro@correo.co`)).toBe(address);
    });

    it('a send without a readable recipient keeps the Reply-To', async () => {
      const { service } = setup();
      await warm(service);
      expect(service.resolve(7, '   ')).toBeNull();
    });

    it('more staff than it can hold: every email of the store keeps its Reply-To and no mailbox is created', async () => {
      const staff = Array.from({ length: 5_001 }, (_v, i) => ({ email: `p${i}@tienda.co` }));
      const { service, prisma } = setup({ staff });
      expect(await warm(service)).toBeNull();
      expect(prisma.crm_email_mailboxes.create).not.toHaveBeenCalled();
    });

    it('a staff lookup failure keeps the Reply-To (never throws)', async () => {
      const { service, prisma } = setup();
      prisma.users.findMany.mockRejectedValue(new Error('db down'));
      expect(await warm(service)).toBeNull();
    });

    it('with the setting off no staff list is loaded', async () => {
      const { service, prisma } = setup({ settings: { crm: { email_replies_to_inbox: false } } });
      await warm(service);
      expect(prisma.users.findMany).not.toHaveBeenCalled();
    });
  });

  it('an invalid store id answers null without I/O', async () => {
    const { service, prisma } = setup();
    expect(service.resolve(0, CUSTOMER)).toBeNull();
    expect(service.resolve(Number.NaN, CUSTOMER)).toBeNull();
    await settle();
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
  });
});

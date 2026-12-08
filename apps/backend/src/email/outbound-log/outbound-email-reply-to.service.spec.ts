import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  OutboundEmailReplyToService,
  REPLY_TO_CACHE_TTL_MS,
  REPLY_TO_RESOLVE_TIMEOUT_MS,
} from './outbound-email-reply-to.service';

const DOMAIN = 'recepcion.vendix.online';
const ON = { crm: { email_replies_to_inbox: true } };

function setup(options: { env?: Record<string, string>; settings?: unknown; mailbox?: unknown } = {}) {
  const env: Record<string, string> = {
    EMAIL_RECEPTION_ENABLED: 'true',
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

  it('with email reception off in the environment answers null without touching the database', async () => {
    const { service, prisma } = setup({ env: { EMAIL_RECEPTION_ENABLED: 'false' } });
    await expect(service.resolve(7)).resolves.toBeNull();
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
    await expect(service.resolve(7)).resolves.toBeNull();
    expect(prisma.crm_email_mailboxes.create).not.toHaveBeenCalled();
  });

  it('setting on: creates the store mailbox once with a random token and caches the address', async () => {
    const { service, prisma } = setup();
    const first = await service.resolve(7);
    expect(first).toMatch(/^bandeja-[0-9a-f]{32}@recepcion\.vendix\.online$/);
    expect(prisma.crm_email_mailboxes.create).toHaveBeenCalledWith({
      data: { store_id: 7, local_part: first!.split('@')[0], domain: DOMAIN },
      select: { local_part: true, domain: true },
    });
    await expect(service.resolve(7)).resolves.toBe(first);
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it('reuses the existing mailbox of the store', async () => {
    const mailbox = { local_part: 'bandeja-ffeeddccbbaa99887766554433221100', domain: DOMAIN };
    const { service, prisma } = setup({ mailbox });
    await expect(service.resolve(7)).resolves.toBe(`${mailbox.local_part}@${DOMAIN}`);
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
    await expect(service.resolve(7)).resolves.toBe(`${winner.local_part}@${DOMAIN}`);
  });

  it('a mailbox of another reception domain is not used', async () => {
    const { service } = setup({
      mailbox: { local_part: 'bandeja-ffeeddccbbaa99887766554433221100', domain: 'recepcion-stg.vendix.online' },
    });
    await expect(service.resolve(7)).resolves.toBeNull();
  });

  it('a reception domain that is not approved keeps the Reply-To', async () => {
    const { service, prisma } = setup({ env: { EMAIL_RECEPTION_DOMAIN: 'evil.example' } });
    await expect(service.resolve(7)).resolves.toBeNull();
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
  });

  it('database down: answers null (never rejects) and does not query again during a short pause', async () => {
    const { service, prisma } = setup();
    prisma.store_settings.findUnique.mockRejectedValue(new Error('db down'));
    await expect(service.resolve(7)).resolves.toBeNull();
    await expect(service.resolve(7)).resolves.toBeNull();
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it(`a slow lookup never makes the send wait more than ${REPLY_TO_RESOLVE_TIMEOUT_MS} ms; it fills the cache for the next one`, async () => {
    jest.useFakeTimers();
    const { service, prisma } = setup();
    let release!: (value: unknown) => void;
    prisma.store_settings.findUnique.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const pending = service.resolve(7);
    await jest.advanceTimersByTimeAsync(REPLY_TO_RESOLVE_TIMEOUT_MS);
    await expect(pending).resolves.toBeNull();
    release({ settings: ON });
    await jest.advanceTimersByTimeAsync(0);
    await expect(service.resolve(7)).resolves.toMatch(/^bandeja-/);
    expect(prisma.store_settings.findUnique).toHaveBeenCalledTimes(1);
  });

  it('the cached answer expires: turning the setting off is honored after the TTL', async () => {
    jest.useFakeTimers();
    const { service, prisma } = setup();
    await expect(service.resolve(7)).resolves.toMatch(/^bandeja-/);
    prisma.store_settings.findUnique.mockResolvedValue({ settings: { crm: { email_replies_to_inbox: false } } });
    await jest.advanceTimersByTimeAsync(REPLY_TO_CACHE_TTL_MS + 1);
    await expect(service.resolve(7)).resolves.toBeNull();
  });

  it('an invalid store id answers null without I/O', async () => {
    const { service, prisma } = setup();
    await expect(service.resolve(0)).resolves.toBeNull();
    await expect(service.resolve(Number.NaN)).resolves.toBeNull();
    expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
  });
});

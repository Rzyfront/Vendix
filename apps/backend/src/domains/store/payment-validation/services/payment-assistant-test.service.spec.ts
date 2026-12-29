import { mockRequestContext } from 'src/testing/prisma-mock';
import { signerPending, supportedBank } from '../payment-validation.types';
import { PaymentAssistantTestService } from './payment-assistant-test.service';

describe('PaymentAssistantTestService.result (QUI-1197 F3 «Probar»)', () => {
  const NOW = new Date('2026-12-08T15:00:00.000Z');
  const SINCE = '2026-12-08T14:55:00.000Z';

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    mockRequestContext({ store_id: 100 });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function build(opts: { settings?: any; notice?: any; sources?: any[]; held?: any } = {}) {
    const settings =
      opts.settings === undefined
        ? { enabled: true, notices_email_enabled: true, gmail_code_received_at: null }
        : opts.settings;
    const prisma: any = {
      payment_assistant_settings: { findFirst: jest.fn(async () => settings) },
      bank_payment_notices: { findFirst: jest.fn(async () => opts.notice ?? null) },
      payment_notice_source_stores: { findMany: jest.fn(async () => (opts.sources ?? []).map((source) => ({ source }))) },
    };
    prisma.withoutScope = () => ({ ...prisma, payment_notice_holds: { findFirst: jest.fn(async () => opts.held ?? null) } });
    return { service: new PaymentAssistantTestService(prisma), prisma };
  }

  it('returns disabled when the assistant or its mailbox is off, without reading notices', async () => {
    const { service, prisma } = build({
      settings: { enabled: true, notices_email_enabled: false, gmail_code_received_at: null },
    });

    await expect(service.result(SINCE)).resolves.toEqual({ state: 'disabled', since: SINCE });
    expect(prisma.bank_payment_notices.findFirst).not.toHaveBeenCalled();
  });

  it('returns disabled when the store has no settings row', async () => {
    const { service } = build({ settings: null });
    await expect(service.result(SINCE)).resolves.toEqual({ state: 'disabled', since: SINCE });
  });

  it('waits while nothing arrived after `since`, scoping the lookup to the store', async () => {
    const { service, prisma } = build();

    await expect(service.result(SINCE)).resolves.toEqual({ state: 'waiting', since: SINCE });
    const args = prisma.bank_payment_notices.findFirst.mock.calls[0][0];
    expect(args.where).toEqual({ store_id: 100, received_at: { gte: new Date(SINCE) } });
    expect(args.orderBy).toEqual([{ received_at: 'desc' }, { id: 'desc' }]);
    expect(prisma.payment_assistant_settings.findFirst.mock.calls[0][0].where).toEqual({ store_id: 100 });
  });

  it('reports a read Bancolombia notice with its bank name and trust', async () => {
    const { service } = build({
      notice: {
        id: 7,
        status: 'unassigned',
        bank: 'bancolombia',
        parse_status: 'template',
        status_reason: null,
        received_at: new Date('2026-12-08T14:58:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toEqual({
      state: 'notice',
      notice_id: 7,
      bank: 'bancolombia',
      bank_name: 'Bancolombia',
      readable: true,
      trusted: true,
      untrusted_reason: null,
      received_at: '2026-12-08T14:58:00.000Z',
      since: SINCE,
    });
  });

  it('reports an unrecognized, untrusted notice as not readable', async () => {
    const { service } = build({
      notice: {
        id: 8,
        status: 'untrusted',
        bank: 'bancolombia',
        parse_status: 'unrecognized',
        status_reason: 'unsigned',
        received_at: new Date('2026-12-08T14:58:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toMatchObject({
      state: 'notice',
      readable: false,
      trusted: false,
      untrusted_reason: 'unsigned',
    });
  });

  it('an untrusted notice linked by hand during the test still reads as untrusted', async () => {
    const { service } = build({
      notice: {
        id: 10,
        status: 'assigned',
        bank: 'bancolombia',
        parse_status: 'template',
        status_reason: 'forwarder_not_authorized',
        received_at: new Date('2026-12-08T14:58:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toMatchObject({
      state: 'notice',
      trusted: false,
      untrusted_reason: 'forwarder_not_authorized',
    });
  });

  // Nequi today: its signature cannot be checked, the mail that forwarded it can.
  const itPendingSigner = signerPending(supportedBank('nequi')) ? it : it.skip;
  itPendingSigner.each([
    [true, 'signer_pending'],
    [false, 'forwarder_not_authorized'],
  ])('a Nequi notice with authorized forwarder %s reads as %s', async (forwarder_authorized, untrusted_reason) => {
    const { service } = build({
      notice: {
        id: 11,
        status: 'untrusted',
        bank: 'nequi',
        parse_status: 'template',
        status_reason: 'unsigned',
        forwarder_authorized,
        received_at: new Date('2026-12-08T14:58:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toMatchObject({ state: 'notice', trusted: false, untrusted_reason });
  });

  it('reports a discarded mail with its reason only (no content)', async () => {
    const { service } = build({
      notice: {
        id: 9,
        status: 'discarded',
        bank: null,
        parse_status: 'none',
        status_reason: 'not_bank_sender',
        received_at: new Date('2026-12-08T14:59:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toEqual({
      state: 'discarded',
      reason: 'not_bank_sender',
      received_at: '2026-12-08T14:59:00.000Z',
      since: SINCE,
    });
  });

  it('reports the Gmail confirmation code when it is the latest arrival', async () => {
    const { service } = build({
      settings: {
        enabled: true,
        notices_email_enabled: true,
        gmail_code_received_at: new Date('2026-12-08T14:59:30.000Z'),
      },
      notice: {
        id: 9,
        status: 'discarded',
        bank: null,
        parse_status: 'none',
        status_reason: 'not_payment_notice',
        received_at: new Date('2026-12-08T14:57:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toEqual({
      state: 'gmail_code',
      received_at: '2026-12-08T14:59:30.000Z',
      since: SINCE,
    });
  });

  it('ignores a Gmail code received before `since`', async () => {
    const { service } = build({
      settings: {
        enabled: true,
        notices_email_enabled: true,
        gmail_code_received_at: new Date('2026-12-08T10:00:00.000Z'),
      },
    });

    await expect(service.result(SINCE)).resolves.toEqual({ state: 'waiting', since: SINCE });
  });

  it('first poll without `since` starts from the server clock (30 s of grace) and returns it for the next polls', async () => {
    const { service, prisma } = build();

    const first = await service.result();

    expect(first).toEqual({ state: 'waiting', since: '2026-12-08T14:59:30.000Z' });
    expect(prisma.bank_payment_notices.findFirst.mock.calls[0][0].where.received_at.gte).toEqual(
      new Date('2026-12-08T14:59:30.000Z'),
    );
  });

  it('clamps `since` to the last 24 hours and to now', async () => {
    const { service, prisma } = build();

    await service.result('2020-01-01T00:00:00.000Z');
    await service.result('2030-01-01T00:00:00.000Z');

    expect(prisma.bank_payment_notices.findFirst.mock.calls[0][0].where.received_at.gte).toEqual(
      new Date('2026-12-07T15:00:00.000Z'),
    );
    expect(prisma.bank_payment_notices.findFirst.mock.calls[1][0].where.received_at.gte).toEqual(NOW);
  });

  describe('varios correos (QUI-1467)', () => {
    const mail = (over: Record<string, unknown> = {}) => ({
      id: 21, scope: 'store', status: 'active', is_primary: false, email: 'dos@example.com', gmail_code_received_at: null,
      stores: [{ store_id: 100 }], accounts: [], ...over,
    });
    const copy = {
      id: 12, status: 'discarded', bank: 'bancolombia', parse_status: 'template', status_reason: 'duplicate_source',
      signature_verified: true, forwarder_authorized: true, received_at: new Date('2026-12-08T14:58:00.000Z'),
    };

    it('looks only at what arrived through that mail', async () => {
      const { service, prisma } = build({ sources: [mail()] });
      await service.result(SINCE, 21);
      expect(prisma.bank_payment_notices.findFirst.mock.calls[0][0].where).toMatchObject({ store_id: 100, source_id: 21 });
    });

    it('a payment already received through another mail still proves this one', async () => {
      const { service } = build({ sources: [mail()], notice: copy });
      await expect(service.result(SINCE, 21)).resolves.toMatchObject({ state: 'notice', trusted: true, untrusted_reason: null });
      const other = build({ sources: [mail()], notice: { ...copy, forwarder_authorized: false } });
      await expect(other.service.result(SINCE, 21)).resolves.toMatchObject({ trusted: false, untrusted_reason: 'forwarder_not_authorized' });
    });

    it('a copy of a payment that still waits for its store also proves the mail', async () => {
      const { received_at, id: _id, ...notice } = { ...copy, status: 'unassigned', status_reason: null };
      const { service } = build({ sources: [mail()], held: { notice, received_at } });
      await expect(service.result(SINCE, 21)).resolves.toMatchObject({ state: 'notice', notice_id: null, trusted: true });
    });

    it('refuses a mail that is not of the store or was removed', async () => {
      const { service } = build({ sources: [mail({ status: 'removed' })] });
      await expect(service.result(SINCE, 21)).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
      await expect(service.result(SINCE, 99)).rejects.toMatchObject({ errorCode: 'PAYVAL_SOURCE_NOT_FOUND' });
    });
  });

  it('fails without store context', async () => {
    mockRequestContext({ store_id: undefined });
    const { service, prisma } = build();

    await expect(service.result(SINCE)).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
    expect(prisma.payment_assistant_settings.findFirst).not.toHaveBeenCalled();
  });
});

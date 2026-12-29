import { mockRequestContext } from 'src/testing/prisma-mock';
import { signerPending, supportedBank } from '../payment-validation.types';
import { BANK_GUIDE_IMAGES_PREFIX, PaymentBankGuideService } from './payment-bank-guide.service';

describe('PaymentBankGuideService (QUI-1447)', () => {
  afterEach(() => jest.restoreAllMocks());

  type Notice = {
    bank: string;
    status_reason: string | null;
    received_at: Date;
    id?: number;
    source_id?: number;
    status?: string;
    signature_verified?: boolean;
    forwarder_authorized?: boolean;
  };

  /** Applies the Prisma filters the service uses, over the notices of the store (newest first). */
  const matches = (notice: any, where: any): boolean =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      if (key === 'store_id') return true;
      if (key === 'AND') return want.every((option: any) => matches(notice, option));
      if (key === 'OR') return want.some((option: any) => matches(notice, option));
      if (want === null || typeof want !== 'object') return notice[key] === want;
      if ('not' in want) return notice[key] !== want.not;
      if ('in' in want) return want.in.includes(notice[key]);
      if ('gt' in want) return notice[key] > want.gt;
      throw new Error(`unknown filter ${key}`);
    });

  function build(initial: Record<string, unknown> | null = null, notices: Notice[] = [], sources: any[] = []) {
    mockRequestContext({ store_id: 7, organization_id: 1 });
    const state: { row: any } = { row: initial };
    const upsert = jest.fn(async ({ create, update }: any) => {
      state.row = state.row ? { ...state.row, ...update } : create;
    });
    const updateSource = jest.fn(async ({ where, data }: any) => {
      Object.assign(sources.find((source) => source.id === where.id), data);
    });
    const prisma: any = {
      payment_assistant_settings: { findFirst: jest.fn(async () => state.row) },
      bank_payment_notices: {
        findFirst: jest.fn(async ({ where }: any) => {
          expect(where.store_id).toBe(7);
          const rows = notices.map((notice) => ({
            id: 1, status: 'untrusted', signature_verified: false, forwarder_authorized: false, ...notice,
          }));
          return rows.find((notice) => matches(notice, where)) ?? null;
        }),
      },
      payment_notice_source_stores: { findMany: jest.fn(async () => sources.map((source) => ({ source }))) },
      $transaction: jest.fn(async (fn: any) =>
        fn({ payment_assistant_settings: { upsert }, payment_notice_sources: { update: updateSource } }),
      ),
    };
    const s3: any = { listObjectsPage: jest.fn(), signUrl: jest.fn(async (key: string) => `https://signed.example/${key}`) };
    return { service: new PaymentBankGuideService(prisma, s3), state, upsert, s3, updateSource };
  }

  const connected = () => ({ mailbox_local_part: 'pagos-a', authorized_forwarder_email: 'owner@gmail.com', connection_guide: null });

  it('a store that never opened the guide starts empty and saves only its progress', async () => {
    const { service, upsert } = build();
    expect(await service.get()).toEqual({
      bank: null, step: null, mail_provider: null, alerts_ready: false, forwarding_confirmed: false, requested_banks: [],
      changed_at: null, accepted_at: null, bank_accepted_at: null, bank_accepted_id: null, refused: null,
    });
    await service.update({ bank: 'bancolombia', step: 2 });
    expect(upsert).toHaveBeenCalledWith({
      where: { store_id: 7 },
      create: { store_id: 7, connection_guide: { bank: 'bancolombia', step: 2 } },
      update: { connection_guide: { bank: 'bancolombia', step: 2 } },
    });
    expect(await service.get()).toMatchObject({ bank: 'bancolombia', step: 2 });
  });

  it('the forwarding confirmation is dropped when the address or the mail changes', async () => {
    const { service, state } = build(connected());
    await service.update({ forwarding_confirmed: true });
    expect((await service.get()).forwarding_confirmed).toBe(true);
    state.row.mailbox_local_part = 'pagos-b';
    expect((await service.get()).forwarding_confirmed).toBe(false);
    state.row.mailbox_local_part = 'pagos-a';
    state.row.authorized_forwarder_email = 'other@gmail.com';
    expect((await service.get()).forwarding_confirmed).toBe(false);
  });

  it('cannot confirm the forwarding before there is an address and a mail', async () => {
    const { service } = build();
    expect((await service.update({ forwarding_confirmed: true })).forwarding_confirmed).toBe(false);
  });

  it('another bank needs its own alerts and filter', async () => {
    const { service } = build(connected());
    await service.update({ bank: 'bancolombia', alerts_ready: true, forwarding_confirmed: true });
    expect(await service.update({ bank: 'bancolombia' })).toMatchObject({ alerts_ready: true, forwarding_confirmed: true });
    expect(await service.update({ bank: 'nequi' })).toMatchObject({ alerts_ready: false, forwarding_confirmed: false });
  });

  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);

  it('a refused notice is not a working connection, even if a discarded mail arrives later', async () => {
    const notices: Notice[] = [
      { bank: 'bancolombia', status_reason: 'not_bank_sender', status: 'discarded', received_at: at(1) },
      { bank: 'bancolombia', status_reason: 'forwarder_not_authorized', received_at: at(5) },
    ];
    const { service } = build(connected(), notices);
    expect(await service.get()).toMatchObject({
      accepted_at: null,
      refused: { reason: 'forwarder_not_authorized', received_at: notices[1].received_at.toISOString() },
    });
    // Corrected: what arrived before no longer counts, until a new notice proves it.
    expect(await service.update({ forwarding_confirmed: true })).toMatchObject({ accepted_at: null, refused: null });
    notices.unshift({ bank: 'bancolombia', status_reason: null, received_at: at(-1) });
    expect((await service.get()).accepted_at).toBe(notices[0].received_at.toISOString());
  });

  it('confirming again a connection that works keeps it working; changing the mail does not', async () => {
    const { service } = build(connected(), [{ bank: 'bancolombia', status_reason: null, received_at: at(5) }]);
    expect(await service.update({ forwarding_confirmed: true })).toMatchObject({ changed_at: null, accepted_at: expect.any(String) });
    expect(await service.update({ forwarding_confirmed: false })).toMatchObject({ accepted_at: null });
  });

  it('a notice of the first bank does not prove the second one', async () => {
    const { service } = build(connected(), [{ bank: 'bancolombia', status_reason: null, received_at: at(5) }]);
    expect(await service.update({ bank: 'nequi' })).toMatchObject({ accepted_at: expect.any(String), bank_accepted_at: null });
    expect((await service.update({ bank: 'bancolombia' })).bank_accepted_at).not.toBeNull();
  });

  it('the test notice discarded by a person still proves the connection; one that never was accepted does not', async () => {
    const byHand: Notice = { id: 5, bank: 'bancolombia', status: 'discarded', status_reason: 'manual', received_at: at(5) };
    const good = build(connected(), [{ ...byHand, signature_verified: true, forwarder_authorized: true }]);
    expect(await good.service.update({ bank: 'bancolombia' })).toMatchObject({
      accepted_at: byHand.received_at.toISOString(), bank_accepted_at: byHand.received_at.toISOString(), bank_accepted_id: 5, refused: null,
    });
    for (const proof of [{ signature_verified: true }, { forwarder_authorized: true }]) {
      const { service } = build(connected(), [{ ...byHand, ...proof }]);
      expect(await service.get()).toMatchObject({ accepted_at: null, bank_accepted_id: null, refused: null });
    }
  });

  // Nequi today: its signature cannot be checked, the mail that forwarded it can.
  const itPendingSigner = signerPending(supportedBank('nequi')) ? it : it.skip;
  itPendingSigner('a bank without a checkable signature still needs the authorized mail', async () => {
    const notice: Notice = { id: 6, bank: 'nequi', status_reason: 'unsigned', received_at: at(5) };
    expect(await build(connected(), [notice]).service.get()).toMatchObject({
      accepted_at: null, refused: { reason: 'forwarder_not_authorized' },
    });
    expect(await build(connected(), [{ ...notice, forwarder_authorized: true }]).service.get()).toMatchObject({
      accepted_at: expect.any(String), bank_accepted_id: 6, refused: null,
    });
  });

  it('each mail keeps its own progress and looks only at its own notices (QUI-1467)', async () => {
    const mail = (id: number, over: Record<string, unknown> = {}) => ({
      id, scope: 'store', status: 'active', is_primary: id === 1, email: `correo${id}@example.com`, mailbox_local_part: `pagos-${id}`,
      connection_guide: { bank: 'bancolombia' }, stores: [{ store_id: 7 }], accounts: [], ...over,
    });
    const notices: Notice[] = [
      { id: 8, bank: 'bancolombia', status_reason: null, source_id: 1, received_at: at(5) },
    ];
    const { service, upsert, updateSource } = build(connected(), notices, [mail(1), mail(2)]);
    expect((await service.get()).bank_accepted_id).toBe(8);
    expect(await service.get(2)).toMatchObject({ accepted_at: null, bank_accepted_id: null });
    await service.update({ step: 3 }, 2);
    expect(updateSource).toHaveBeenCalledWith({ where: { id: 2 }, data: { connection_guide: { bank: 'bancolombia', step: 3 } } });
    expect(upsert).not.toHaveBeenCalled();
    expect((await service.get(1)).step).toBeNull();
    await service.update({ step: 4 }, 1);
    // El primero se copia en la configuración, para poder volver a la versión anterior.
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('ignores an empty list of requested banks sent as null', async () => {
    const { service } = build(connected());
    expect((await service.update({ requested_banks: null as any })).requested_banks).toEqual([]);
  });

  it('replaces illustrations with the uploaded images, by name, and ignores other files', async () => {
    const { service, s3 } = build();
    s3.listObjectsPage.mockResolvedValue({
      objects: ['gmail-filter.webp', 'notas.txt', 'sub/x.png', ''].map((n) => ({ key: BANK_GUIDE_IMAGES_PREFIX + n })),
      next_token: null,
    });
    const expected = { 'gmail-filter': `https://signed.example/${BANK_GUIDE_IMAGES_PREFIX}gmail-filter.webp` };
    expect(await service.images()).toEqual(expected);
    expect(await service.images()).toEqual(expected);
    expect(s3.listObjectsPage).toHaveBeenCalledTimes(1);
  });

  it('without storage the guide keeps its own illustrations', async () => {
    const { service, s3 } = build();
    s3.listObjectsPage.mockRejectedValue(new Error('no storage'));
    expect(await service.images()).toEqual({});
  });
});

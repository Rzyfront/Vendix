import { mockRequestContext } from 'src/testing/prisma-mock';
import { BANK_GUIDE_IMAGES_PREFIX, PaymentBankGuideService } from './payment-bank-guide.service';

describe('PaymentBankGuideService (QUI-1447)', () => {
  afterEach(() => jest.restoreAllMocks());

  function build(initial: Record<string, unknown> | null = null) {
    mockRequestContext({ store_id: 7, organization_id: 1 });
    const state: { row: any } = { row: initial };
    const upsert = jest.fn(async ({ create, update }: any) => {
      state.row = state.row ? { ...state.row, ...update } : create;
    });
    const prisma: any = {
      payment_assistant_settings: { findFirst: jest.fn(async () => state.row) },
      $transaction: jest.fn(async (fn: any) => fn({ payment_assistant_settings: { upsert } })),
    };
    const s3: any = { listObjectsPage: jest.fn(), signUrl: jest.fn(async (key: string) => `https://signed.example/${key}`) };
    return { service: new PaymentBankGuideService(prisma, s3), state, upsert, s3 };
  }

  const connected = () => ({ mailbox_local_part: 'pagos-a', authorized_forwarder_email: 'owner@gmail.com', connection_guide: null });

  it('a store that never opened the guide starts empty and saves only its progress', async () => {
    const { service, upsert } = build();
    expect(await service.get()).toEqual({
      bank: null, step: null, mail_provider: null, alerts_ready: false, forwarding_confirmed: false, requested_banks: [],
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

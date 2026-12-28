import { BadRequestException, ConflictException } from '@nestjs/common';
import { PaymentLinksService } from './payment-links.service';
import { CreatePaymentLinkDto } from './dto/create-payment-link.dto';

/**
 * Review r1 H3 (QUI-1225): a payment link may only be tied to a sale of the
 * same store. `orders` is store scoped in StorePrismaService, so the mock's
 * `findFirst` returning null stands for a foreign or unknown sale.
 */
describe('PaymentLinksService.create · sale of the store', () => {
  function build(order: { id: number } | null) {
    const client = {
      createPaymentLink: jest.fn(async (data: Record<string, unknown>) => ({
        data: { id: 'w_1', ...data },
      })),
    };
    const prisma = {
      orders: { findFirst: jest.fn(async () => order) },
      store_payment_methods: {
        findMany: jest.fn(async () => [{ custom_config: { public_key: 'pub', private_key: 'prv' } }]),
      },
      payment_links: { create: jest.fn(async ({ data }: { data: unknown }) => ({ id: 5, ...(data as object) })) },
    };
    const response = { success: jest.fn((data: unknown) => ({ data })) };
    const factory = { getClient: jest.fn(() => client) };
    const encryption = { decryptConfig: jest.fn((c: unknown) => c) };
    const service = new PaymentLinksService(
      prisma as never,
      response as never,
      factory as never,
      encryption as never,
      { emit: jest.fn() } as never,
    );
    return { service, prisma, client };
  }

  const dto = (order_id?: number): CreatePaymentLinkDto =>
    ({
      name: 'Pago',
      description: 'Pago',
      single_use: true,
      collect_shipping: false,
      amount_in_cents: 1000,
      ...(order_id !== undefined && { order_id }),
    }) as CreatePaymentLinkDto;

  it('rejects a sale that is not of the store and never calls Wompi nor saves the link', async () => {
    const k = build(null);
    await expect(k.service.create(dto(999))).rejects.toBeInstanceOf(BadRequestException);
    expect(k.prisma.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 999 } }),
    );
    expect(k.client.createPaymentLink).not.toHaveBeenCalled();
    expect(k.prisma.payment_links.create).not.toHaveBeenCalled();
  });

  it('ties the link to a sale of the store', async () => {
    const k = build({ id: 40 });
    await k.service.create(dto(40));
    expect(k.prisma.payment_links.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ order_id: 40 }),
    );
  });

  it('a link created in Wompi but not saved fails as a permanent conflict naming the Wompi id', async () => {
    const k = build(null);
    k.prisma.payment_links.create.mockRejectedValueOnce(new Error('db down'));
    const failure = k.service.create(dto());
    await expect(failure).rejects.toBeInstanceOf(ConflictException);
    await expect(failure).rejects.toThrow(/Wompi \(w_1\)/);
    expect(k.client.createPaymentLink).toHaveBeenCalledTimes(1);
  });

  it('a link without sale does not look up orders (previous behaviour)', async () => {
    const k = build(null);
    await k.service.create(dto());
    expect(k.prisma.orders.findFirst).not.toHaveBeenCalled();
    expect(k.prisma.payment_links.create).toHaveBeenCalledTimes(1);
  });
});

/**
 * QUI-1225 (F6): «Consultar pago de Wompi» and the Wompi connector test. A
 * transaction is only answered for this store (Wompi ids are not secrets).
 */
describe('PaymentLinksService · Wompi status and connection check', () => {
  const { RequestContextService } = jest.requireActual('@common/context/request-context.service');
  const inStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { store_id: 3, organization_id: 1, user_id: 7, is_super_admin: false, is_owner: false, permissions: [] },
      fn,
    );

  function build(opts: {
    link?: Record<string, unknown> | null;
    paymentOfStore?: boolean;
    linkOfStoreByTx?: boolean;
    linkOfStoreByWompiId?: boolean;
    tx?: Record<string, unknown>;
  }) {
    const client = {
      getTransaction: jest.fn(async () => ({
        data: opts.tx ?? { id: 'tx-1', status: 'APPROVED', amount_in_cents: 5000000, payment_link_id: 'wl_9' },
      })),
      getAcceptanceTokens: jest.fn(async () => ({ acceptance_token: 'a', personal_auth_token: 'b' })),
      getTransactionsByReference: jest.fn(async () => ({ data: [] })),
    };
    const global = {
      payments: { findFirst: jest.fn(async () => (opts.paymentOfStore ? { id: 1 } : null)) },
      payment_links: {
        findFirst: jest.fn(async (args: { where: Record<string, unknown> }) => {
          if (args.where.transaction_id) return opts.linkOfStoreByTx ? { id: 2 } : null;
          return opts.linkOfStoreByWompiId ? { id: 3 } : null;
        }),
      },
    };
    const prisma = {
      payment_links: { findFirst: jest.fn(async () => opts.link ?? null) },
      store_payment_methods: {
        findMany: jest.fn(async () => [
          { custom_config: { public_key: 'pub', private_key: 'prv', environment: 'production' } },
        ]),
      },
      withoutScope: () => global,
    };
    const service = new PaymentLinksService(
      prisma as never,
      { success: jest.fn() } as never,
      { getClient: jest.fn(() => client) } as never,
      { decryptConfig: jest.fn((c: unknown) => c) } as never,
      { emit: jest.fn() } as never,
    );
    return { service, client, global };
  }

  it('reads the status of a link of the store (scoped lookup)', async () => {
    const k = build({ link: { status: 'paid', amount_in_cents: 120000, transaction_id: 'tx-7' } });
    expect(await k.service.linkStatus(9)).toEqual({ status: 'paid', paid: true, amount: 1200, transaction_id: 'tx-7' });
    await expect(build({ link: null }).service.linkStatus(9)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('reads a transaction recorded on a sale of the store, or one that paid a link of the store', async () => {
    const own = build({ paymentOfStore: true });
    expect(await inStore(() => own.service.transactionStatus('tx-1'))).toEqual({
      status: 'approved',
      paid: true,
      amount: 50000,
      transaction_id: 'tx-1',
    });
    expect(own.global.payments.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { transaction_id: 'tx-1', orders: { store_id: 3 } } }),
    );
    const viaLink = build({ linkOfStoreByWompiId: true });
    expect(await inStore(() => viaLink.service.transactionStatus('tx-1'))).toMatchObject({ paid: true });
  });

  it('a transaction of another merchant or store is "not found"', async () => {
    const k = build({});
    await expect(inStore(() => k.service.transactionStatus('tx-1'))).rejects.toThrow('Transacción de Wompi no encontrada');
  });

  it('checks both keys without charging anything', async () => {
    const k = build({});
    const report = await k.service.checkConnection();
    expect(report.environment).toBe('production');
    expect(report.checks.every((c) => c.ok)).toBe(true);
    k.client.getTransactionsByReference.mockRejectedValueOnce(new Error('401'));
    const bad = await k.service.checkConnection();
    expect(bad.checks.find((c) => c.key === 'private_key')).toMatchObject({ ok: false });
  });
});

describe('PaymentLinksService.handlePaymentCompleted', () => {
  function build(link: Record<string, unknown> = {}) {
    const row = {
      id: 9,
      store_id: 3,
      wompi_link_id: 'wl_9',
      amount_in_cents: 5000000,
      currency: 'COP',
      status: 'active',
      ...link,
    };
    const payment_links = {
      findFirst: jest.fn(async ({ where }: any) =>
        where.wompi_link_id === row.wompi_link_id && where.store_id === row.store_id ? row : null,
      ),
      update: jest.fn(),
    };
    const emitter = { emit: jest.fn() };
    const service = new PaymentLinksService(
      { withoutScope: () => ({ payment_links }) } as never,
      {} as never,
      {} as never,
      {} as never,
      emitter as never,
    );
    return { service, payment_links, emitter };
  }
  const txn = { id: 'tx-1', amount_in_cents: 5000000, currency: 'COP' };

  it.each([
    ['its own amount', {}, txn],
    ['whatever amount when the link is open', { amount_in_cents: null }, { ...txn, amount_in_cents: 1200 }],
    ['a repeated notice, emitted again', { status: 'paid' }, txn],
  ])('the store of the link marks it as paid: %s', async (_name, link, data) => {
    const k = build(link);
    await k.service.handlePaymentCompleted('wl_9', data, 3);
    expect(k.payment_links.update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: expect.objectContaining({ status: 'paid', transaction_id: 'tx-1' }),
    });
    expect(k.emitter.emit).toHaveBeenCalledWith('payment_link.paid', {
      payment_link_id: 9,
      store_id: 3,
      transaction_id: 'tx-1',
    });
  });

  it.each([
    ['another store', txn, 4],
    ['no store', txn, undefined as unknown as number],
    ['another amount', { ...txn, amount_in_cents: 100000 }, 3],
    ['no amount', { id: 'tx-1', currency: 'COP' }, 3],
    ['another currency', { ...txn, currency: 'USD' }, 3],
  ])('leaves the link as it was: %s', async (_name, data, store_id) => {
    const k = build();
    await k.service.handlePaymentCompleted('wl_9', data, store_id);
    expect(k.payment_links.update).not.toHaveBeenCalled();
    expect(k.emitter.emit).not.toHaveBeenCalled();
  });
});

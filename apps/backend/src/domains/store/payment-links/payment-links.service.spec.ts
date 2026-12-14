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

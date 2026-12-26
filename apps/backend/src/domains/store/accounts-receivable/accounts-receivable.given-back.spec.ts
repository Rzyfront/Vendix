import { AccountsReceivableService } from './accounts-receivable.service';

/**
 * QUI-1397 — Como dueño, en Cartera quiero ver cuánto se devolvió de un abono, para que
 * la lista de abonos explique lo pagado de la cuenta.
 */
describe('Cartera · parte devuelta de un abono (QUI-1397)', () => {
  const build = (payments: unknown[], ar_payments: unknown[]) => {
    const row = { id: 1, customer: null, ar_payments };
    const prisma = {
      accounts_receivable: {
        findMany: jest.fn(async () => [row]),
        findFirst: jest.fn(async () => row),
        count: jest.fn(async () => 1),
      },
      payments: { findMany: jest.fn(async () => payments) },
    };
    return { prisma, service: new AccountsReceivableService(prisma as any, {} as any, {} as any, {} as any) };
  };

  it('la lista y el detalle dicen cuánto se devolvió de cada abono', async () => {
    const { service, prisma } = build(
      [{ id: 7, gateway_response: { given_back_amount: 20000 } }, { id: 8, gateway_response: null }],
      [
        { id: 1, payment_id: 7, amount: 50000 },
        { id: 2, payment_id: 8, amount: 10000 },
        { id: 3, payment_id: null, amount: 5000 },
      ],
    );
    const expected = [
      { id: 1, payment_id: 7, amount: 50000, given_back_amount: 20000 },
      { id: 2, payment_id: 8, amount: 10000 },
      { id: 3, payment_id: null, amount: 5000 },
    ];
    expect((await service.findOne(1)).ar_payments).toEqual(expected);
    expect((await service.findAll({} as any)).data[0].ar_payments).toEqual(expected);
    expect(prisma.payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [7, 8] } } }),
    );
  });

  it('nunca dice más de lo que entró, aunque el pago esté en dos abonos', async () => {
    const { service } = build(
      [{ id: 7, gateway_response: { given_back_amount: 60000 } }],
      [{ id: 1, payment_id: 7, amount: 50000 }, { id: 2, payment_id: 7, amount: 30000 }],
    );
    expect((await service.findOne(1)).ar_payments).toEqual([
      { id: 1, payment_id: 7, amount: 50000, given_back_amount: 50000 },
      { id: 2, payment_id: 7, amount: 30000, given_back_amount: 10000 },
    ]);
  });

  it('sin pagos ligados no hace otra consulta', async () => {
    const { service, prisma } = build([], [{ id: 3, payment_id: null, amount: 5000 }]);
    await service.findOne(1);
    expect(prisma.payments.findMany).not.toHaveBeenCalled();
  });
});

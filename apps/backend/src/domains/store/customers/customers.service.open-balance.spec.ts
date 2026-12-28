import { CustomersService } from './customers.service';

/** QUI-1371 — «¿cuánto debe Marta?» responde el saldo del detalle de cada orden. */
describe('CustomersService.getOpenBalanceForAgent', () => {
  const settled = (amount: number) => [
    { state: 'succeeded', amount, withheld_amount: 0 },
  ];
  const order = (over: object) => ({
    state: 'processing',
    payment_form: '1',
    grand_total: 45000,
    remaining_balance: 0,
    payments: [],
    refunds: [],
    ...over,
  });

  it('suma lo que nadie ha cobrado aunque la columna esté en 0, los abonos y el crédito', async () => {
    const prisma = {
      orders: {
        findMany: jest.fn().mockResolvedValue([
          order({}),
          order({ remaining_balance: 25000, payments: settled(20000) }),
          order({ payment_form: '2', remaining_balance: 10000 }),
          // Ya cubierta: la columna quedó vieja y no debe nada.
          order({ remaining_balance: 45000, payments: settled(45000) }),
          // QUI-1398: devolvió todo y se decidió que siga debiendo los intereses.
          order({
            state: 'refunded', payment_form: '2', remaining_balance: 6000,
            refunds: [{ state: 'completed', amount: 45000, interest_kept_owed: 6000 }],
          }),
        ]),
      },
    };
    const service = new CustomersService(prisma as never, {} as never);

    await expect(service.getOpenBalanceForAgent(10)).resolves.toEqual({
      orders: 4,
      amount: 86000,
    });
    const { where } = prisma.orders.findMany.mock.calls[0][0];
    expect(where.AND).toContainEqual({
      customer_id: 10,
      state: { not: 'draft' },
    });
  });
});

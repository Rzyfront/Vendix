import { RequestContextService } from '@common/context/request-context.service';
import { TaxFiscalType } from '../taxes/dto';
import { buildPlanCharge } from '../membership-plans/utils/plan-charge.util';
import { MembershipsService } from './memberships.service';

jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

const row = {
  tax_rate_id: 5,
  name: 'IVA 19%',
  rate: 0.19,
  tax_type: TaxFiscalType.IVA,
  is_inclusive: false,
};

/** Redis de mentira: `set NX` y soltar solo si es el dueño. */
function fakeRedis() {
  const keys = new Map<string, string>();
  return {
    keys,
    set: jest.fn(async (key: string, owner: string) =>
      keys.has(key) ? null : (keys.set(key, owner), 'OK'),
    ),
    eval: jest.fn(async (_script: string, _n: number, key: string, owner: string) =>
      keys.get(key) === owner && keys.delete(key) ? 1 : 0,
    ),
  };
}

function setup(plan: Record<string, unknown>, status = 'succeeded') {
  const membership = {
    id: 7,
    store_id: 1,
    customer_id: 10,
    plan_id: 3,
    period_end: null as Date | null,
  };
  const redis = fakeRedis();
  const prisma = {
    users: { findFirst: jest.fn(async () => ({ first_name: 'Ana' })), findMany: jest.fn(async () => []) },
    withoutScope: () => ({
      memberships: {
        findFirst: jest.fn(async () => ({ ...membership })),
        updateMany: jest.fn(async ({ data }) => Object.assign(membership, data)),
      },
      membership_plans: { findMany: jest.fn(async () => []) },
      payments: { findFirst: jest.fn(async () => ({ id: 50, order_id: 60 })) },
    }),
  };
  const plans = {
    findOne: jest.fn(async () => ({
      id: 3,
      name: 'Mensual',
      price: '100000',
      currency: 'COP',
      product_id: null,
      duration_days: 30,
      ...plan,
    })),
    chargeFor: jest.fn(async (p, amount) => buildPlanCharge(Number(p.price), row, amount)),
  };
  const payments = {
    processPaymentWithOrder: jest.fn(async (..._args: any[]) => ({
      data: { status, transactionId: 'tx' },
    })),
    announceCounterPayment: jest.fn(),
  };
  const service = new MembershipsService(
    prisma as never,
    plans as never,
    payments as never,
    { finishOrder: jest.fn() } as never,
    { assertStoreCustomer: jest.fn() } as never,
    redis as never,
  );
  return { service, plans, payments, membership, redis };
}

const renew = (t: ReturnType<typeof setup>, amount?: number) =>
  t.service.renew(7, { store_payment_method_id: 1, amount }, { id: 2 });

describe('renovar un plan', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    [undefined, 100000],
    [80000, 80000],
  ])('sin impuesto y monto %s cobra lo mismo de siempre', async (amount, charged) => {
    const t = setup({});
    await renew(t, amount);
    const args = t.payments.processPaymentWithOrder.mock.calls[0];
    expect(args[2]).toEqual({ announcedByCaller: true });
    expect(args[0]).toMatchObject({ amount: charged });
    expect(args[0].items).toEqual([
      {
        productName: 'Membresía: Mensual',
        quantity: 1,
        unitPrice: charged,
        totalPrice: charged,
      },
    ]);
    expect(t.plans.chargeFor).not.toHaveBeenCalled();
    expect(t.payments.announceCounterPayment.mock.calls).toEqual([[50, 2]]);
  });

  it.each([undefined, 119000])('con impuesto (monto %s) cobra precio + impuesto', async (amount) => {
    const t = setup({ tax_category_id: 7, product_id: 4 });
    await renew(t, amount);
    const [payload, , options] = t.payments.processPaymentWithOrder.mock.calls[0];
    expect(payload.amount).toBe(119000);
    expect(payload.items).toEqual([
      {
        productId: 4,
        productName: 'Mensual',
        quantity: 1,
        unitPrice: 100000,
        totalPrice: 100000,
        taxRate: 0.19,
        taxAmountItem: 19000,
      },
    ]);
    expect(options.lineTaxes).toEqual([
      {
        final_unit_price: 119000,
        order_item_taxes: [
          expect.objectContaining({ tax_name: 'IVA 19%', tax_type: 'iva', tax_amount: 19000 }),
        ],
      },
    ]);
    expect(t.payments.announceCounterPayment).toHaveBeenCalledWith(50, 2);
  });

  it('con impuesto, un monto escrito a mano sigue siendo el total cobrado', async () => {
    const t = setup({ tax_category_id: 7 });
    await renew(t, 95200);
    const [payload] = t.payments.processPaymentWithOrder.mock.calls[0];
    expect(payload.amount).toBe(95200);
    expect(payload.items[0]).toMatchObject({ totalPrice: 80000, taxAmountItem: 15200 });
  });

  it.each([{}, { tax_category_id: 7 }])('si el pago queda pendiente no se anuncia (%j)', async (plan) => {
    const t = setup(plan, 'pending');
    expect(await renew(t)).toMatchObject({ renewed: false });
    expect(t.payments.announceCounterPayment).not.toHaveBeenCalled();
  });

  describe('desde dos equipos', () => {
    const conflict = { status: 409 };
    const from = (t: ReturnType<typeof setup>, expected_period_end?: string | null) =>
      t.service.renew(7, { store_payment_method_id: 1, expected_period_end }, { id: 2 });

    it('a la vez: cobra una sola vez y el otro recibe el aviso', async () => {
      const t = setup({});
      let finish!: () => void;
      const charging = new Promise<void>((resolve) => (finish = resolve));
      t.payments.processPaymentWithOrder.mockImplementation(async () => {
        await charging;
        return { data: { status: 'succeeded', transactionId: 'tx' } };
      });
      const first = from(t);
      const second = from(t).then(
        () => 'cobró',
        (error) => error.getStatus(),
      );
      setTimeout(finish, 20);
      expect(await second).toBe(409);
      expect(await first).toMatchObject({ renewed: true });
      expect(t.payments.processPaymentWithOrder).toHaveBeenCalledTimes(1);
    });

    it('un momento después, con la pantalla vieja: no vuelve a cobrar', async () => {
      const t = setup({});
      await from(t, null);
      await expect(from(t, null)).rejects.toMatchObject(conflict);
      expect(t.payments.processPaymentWithOrder).toHaveBeenCalledTimes(1);
    });

    it('con la vigencia al día sí se puede pagar otro período', async () => {
      const t = setup({});
      await from(t, null);
      const first_end = t.membership.period_end as Date;
      await from(t, first_end.toISOString());
      expect(t.payments.processPaymentWithOrder).toHaveBeenCalledTimes(2);
      expect(Number(t.membership.period_end) - Number(first_end)).toBe(30 * 86_400_000);
    });

    it('si el cobro falla se puede reintentar enseguida', async () => {
      const t = setup({});
      t.payments.processPaymentWithOrder.mockRejectedValueOnce(new Error('sin caja'));
      await expect(from(t, null)).rejects.toThrow('sin caja');
      expect(t.redis.keys.size).toBe(0);
      expect(await from(t, null)).toMatchObject({ renewed: true });
    });

    it('sin Redis no cobra y lo dice en español', async () => {
      const t = setup({});
      t.redis.set.mockRejectedValue(new Error('Connection is closed.'));
      await expect(from(t)).rejects.toMatchObject({
        status: 503,
        message: expect.stringContaining('No se cobró'),
      });
      expect(t.payments.processPaymentWithOrder).not.toHaveBeenCalled();
    });

    it('si no se puede soltar el turno, el cobro hecho no se responde como error', async () => {
      const t = setup({});
      t.redis.eval.mockRejectedValue(new Error('redis caído'));
      expect(await from(t)).toMatchObject({ renewed: true });
    });
  });
});

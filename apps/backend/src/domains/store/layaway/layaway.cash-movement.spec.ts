import { LayawayService } from './layaway.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * B04 — el abono de un separado en efectivo deja un cash_in con su origen
 * dentro de la tx del pago; sin sesión (caja habilitada) el abono se rechaza.
 */
describe('LayawayService.makePayment — movimiento de caja (B04)', () => {
  const PLAN = {
    id: 12,
    plan_number: 'LAY-0012',
    store_id: 10,
    customer_id: 3,
    state: 'active',
    currency: 'COP',
    paid_amount: 0,
    remaining_amount: 100000,
    layaway_installments: [],
  };

  const makeTx = (methodType: string | null, state = 'enabled') => ({
    $queryRaw: jest.fn().mockResolvedValue([{ id: 12 }]),
    layaway_plans: {
      findUnique: jest.fn().mockResolvedValue(PLAN),
      update: jest.fn().mockResolvedValue({}),
    },
    layaway_payments: {
      create: jest.fn().mockResolvedValue({ id: 77 }),
    },
    store_payment_methods: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          methodType
            ? { state, system_payment_method: { type: methodType } }
            : null,
        ),
    },
  });

  const build = (
    tx: any,
    recordModuleCashMovement: jest.Mock,
    assertSessionForSales: jest.Mock = jest.fn().mockResolvedValue(undefined),
  ) => {
    const prisma = { $transaction: jest.fn((fn: any) => fn(tx)) };
    const service = new LayawayService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      { recordModuleCashMovement } as any,
      { assertSessionForSales } as any,
      {} as any,
    );
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      user_id: 9,
      organization_id: 1,
    } as never);
    return service;
  };

  afterEach(() => jest.restoreAllMocks());

  it('abono en efectivo registra cash_in con origen layaway_payment', async () => {
    const tx = makeTx('cash');
    const record = jest.fn().mockResolvedValue({ id: 1 });
    await build(tx, record).makePayment(12, {
      amount: 50000,
      store_payment_method_id: 4,
    } as any);
    expect(record).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        store_id: 10,
        user_id: 9,
        direction: 'in',
        amount: 50000,
        payment_method: 'cash',
        source_type: 'layaway_payment',
        source_id: 77,
        reference: 'Abono separado LAY-0012',
      }),
    );
  });

  it.each([['bank_transfer'], ['cash']])('el aviso a contabilidad dice el medio (%s): Caja o Bancos', async (type) => {
    const service = build(makeTx(type), jest.fn());
    await service.makePayment(12, { amount: 50000, store_payment_method_id: 4 } as any);
    expect((service as any).eventEmitter.emit).toHaveBeenCalledWith(
      'layaway.payment_received',
      expect.objectContaining({ payment_id: 77, payment_method: type }),
    );
  });

  it('sin sesión abierta el helper rechaza y el abono no se confirma', async () => {
    const tx = makeTx('cash');
    const record = jest
      .fn()
      .mockRejectedValue(new Error('CASH_SESSION_REQUIRED_001'));
    await expect(
      build(tx, record).makePayment(12, {
        amount: 50000,
        store_payment_method_id: 4,
      } as any),
    ).rejects.toThrow('CASH_SESSION_REQUIRED_001');
    // El rechazo ocurre antes de actualizar el plan.
    expect(tx.layaway_plans.update).not.toHaveBeenCalled();
  });

  describe('QUI-1498 — el medio de pago es obligatorio', () => {
    const missing = { errorCode: 'LAY_PAYMENT_METHOD_REQUIRED_001' };

    it('un abono sin medio se rechaza antes de abrir la tx', async () => {
      const service = build(makeTx(null), jest.fn());
      await expect(
        service.makePayment(12, { amount: 50000 } as any),
      ).rejects.toMatchObject(missing);
      expect((service as any).prisma.$transaction).not.toHaveBeenCalled();
    });

    it('una cuota inicial sin medio se rechaza antes de abrir la tx', async () => {
      const service = build(makeTx(null), jest.fn());
      await expect(
        service.create({ customer_id: 3, items: [], down_payment_amount: 20000 } as any),
      ).rejects.toMatchObject(missing);
      expect((service as any).prisma.$transaction).not.toHaveBeenCalled();
    });

    it('un medio que no es de la tienda se rechaza y no avisa a nadie', async () => {
      const tx = makeTx(null);
      const service = build(tx, jest.fn());
      await expect(
        service.makePayment(12, { amount: 50000, store_payment_method_id: 99 } as any),
      ).rejects.toMatchObject(missing);
      expect(tx.store_payment_methods.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 99, store_id: 10 } }),
      );
      expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
    });

    it.each([
      ['wallet', 'enabled'],
      ['wompi', 'enabled'],
      ['addi', 'enabled'],
      ['cash_on_delivery', 'enabled'],
      ['cash', 'disabled'],
      ['card', 'archived'],
    ])('no recibe dinero con %s (%s)', async (type, state) => {
      const record = jest.fn();
      const service = build(makeTx(type, state), record);
      await expect(
        service.makePayment(12, { amount: 50000, store_payment_method_id: 4 } as any),
      ).rejects.toMatchObject({ errorCode: 'LAY_PAYMENT_METHOD_NOT_ALLOWED_001' });
      expect(record).not.toHaveBeenCalled();
      expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('si la transacción no se guarda, contabilidad no recibe el aviso', async () => {
      const tx = makeTx('cash');
      const service = build(tx, jest.fn());
      (service as any).prisma.$transaction.mockImplementation(async (fn: any) => {
        await fn(tx);
        throw new Error('no se guardó');
      });
      await expect(
        service.makePayment(12, { amount: 50000, store_payment_method_id: 4 } as any),
      ).rejects.toThrow('no se guardó');
      expect((service as any).eventEmitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('QUI-893 — gate de caja antes de la tx', () => {
    const blockedGate = () =>
      jest.fn().mockRejectedValue(new Error('CASH_SESSION_REQUIRED_001'));

    it('abono sin caja abierta (cualquier método) se bloquea sin abrir la tx', async () => {
      const tx = makeTx('credit_card');
      const gate = blockedGate();
      const service = build(tx, jest.fn(), gate);
      await expect(
        service.makePayment(12, {
          amount: 50000,
          store_payment_method_id: 4,
        } as any),
      ).rejects.toThrow('CASH_SESSION_REQUIRED_001');
      expect(gate).toHaveBeenCalledWith(9);
      expect((service as any).prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.layaway_payments.create).not.toHaveBeenCalled();
    });

    it('separado con cuota inicial sin caja abierta se bloquea antes de crear nada', async () => {
      const tx = makeTx('cash');
      const gate = blockedGate();
      const service = build(tx, jest.fn(), gate);
      await expect(
        service.create({
          customer_id: 3,
          items: [],
          down_payment_amount: 20000,
          down_payment_method_id: 4,
        } as any),
      ).rejects.toThrow('CASH_SESSION_REQUIRED_001');
      expect(gate).toHaveBeenCalledWith(9);
      expect((service as any).prisma.$transaction).not.toHaveBeenCalled();
    });

    it('separado sin cuota inicial no exige caja', async () => {
      const gate = blockedGate();
      const service = build(makeTx(null), jest.fn(), gate);
      // Falla después por datos incompletos del mock; lo que importa es que
      // el gate no se consultó.
      await service
        .create({ customer_id: 3, items: [] } as any)
        .catch(() => undefined);
      expect(gate).not.toHaveBeenCalled();
    });
  });
});

import { ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ApiCatalogService } from '../../../../ai-engine/tools/bridge/api-catalog.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { AdvancesController } from './advances.controller';
import { AdvancesService } from './advances.service';
import { ApproveAdvanceDto } from './dto/approve-advance.dto';

/** El servicio con caja, banco y avisos simulados (QUI-1399). */
const buildService = (prisma: any) => {
  const emitter = { emitAsync: jest.fn().mockResolvedValue([]) };
  const flow = {
    paymentSources: jest.fn(),
    resolveBankAccount: jest.fn(async (id?: number) => id ?? null),
    resolveCashSession: jest.fn(
      async (chosen?: number, preferred?: number) => chosen ?? preferred ?? 1,
    ),
  };
  const movements = { recordModuleCashMovement: jest.fn() };
  const accounting = {
    employeeAdvanceBlock: jest.fn().mockResolvedValue(null),
    employeeAdvanceBooks: jest.fn().mockResolvedValue({ store_id: 2 }),
    reserveEmployeeAdvance: jest.fn(),
  };
  const service = new AdvancesService(
    prisma,
    emitter as any,
    flow as any,
    movements as any,
    { get: () => accounting } as any,
  );
  return { service, emitter, flow, movements, accounting };
};

describe('AdvancesService.revertDeductionsForRun (N-08)', () => {
  const build = (payments: any[], advance: any) => {
    const tx = {
      $executeRaw: jest.fn(),
      employee_advances: {
        findFirst: jest.fn().mockResolvedValue(advance),
        update: jest.fn().mockResolvedValue({}),
      },
      employee_advance_installments: {
        updateMany: jest.fn().mockResolvedValue({}),
      },
      employee_advance_payments: { delete: jest.fn().mockResolvedValue({}) },
    };
    const prisma: any = {
      employee_advance_payments: {
        findMany: jest.fn().mockResolvedValue(payments),
      },
      $transaction: jest.fn().mockImplementation(async (cb: any) => cb(tx)),
    };
    return { service: buildService(prisma).service, prisma, tx };
  };

  it('restores the balance, reopens the installment and removes the payment', async () => {
    const { service, prisma, tx } = build(
      [{ id: 5, advance_id: 3, amount: new Prisma.Decimal(200_000) }],
      {
        id: 3,
        amount_paid: new Prisma.Decimal(200_000),
        amount_pending: new Prisma.Decimal(800_000),
      },
    );

    await service.revertDeductionsForRun(55);

    expect(prisma.employee_advance_payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          payment_type: 'payroll_deduction',
          payroll_item: { payroll_run_id: 55 },
        },
      }),
    );
    expect(tx.employee_advance_installments.updateMany).toHaveBeenCalledWith({
      where: { payment_id: 5 },
      data: expect.objectContaining({
        status: 'pending',
        paid_at: null,
        payment_id: null,
        payroll_item_id: null,
      }),
    });
    const update = tx.employee_advances.update.mock.calls[0][0];
    expect(Number(update.data.amount_paid)).toBe(0);
    expect(Number(update.data.amount_pending)).toBe(1_000_000);
    expect(update.data.status).toBe('approved');
    expect(update.data.completed_at).toBeNull();
    expect(tx.employee_advance_payments.delete).toHaveBeenCalledWith({
      where: { id: 5 },
    });
  });

  it('keeps the advance repaying when earlier installments remain paid', async () => {
    const { service, tx } = build(
      [{ id: 6, advance_id: 3, amount: new Prisma.Decimal(200_000) }],
      {
        id: 3,
        amount_paid: new Prisma.Decimal(400_000),
        amount_pending: new Prisma.Decimal(600_000),
      },
    );

    await service.revertDeductionsForRun(56);

    expect(tx.employee_advances.update.mock.calls[0][0].data.status).toBe(
      'repaying',
    );
  });

  it('is a no-op for a run without advance deductions', async () => {
    const { service, prisma } = build([], null);

    await service.revertDeductionsForRun(57);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/** F1 · T1.4 (F1-R6, F1-R10) — adelantos por empleado asignado a la tienda. */
describe('AdvancesService — filtro por empleados de la tienda', () => {
  const build = () => {
    const prisma: any = {
      employee_advances: {
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
      },
      employee_advance_installments: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      employee_advance_payments: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return { prisma, service: buildService(prisma).service };
  };
  const run = <T>(app_type: string, fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 1, store_id: 2, user_id: 9, app_type } as any,
      fn,
    );
  const storeFilter = {
    employee: { employee_stores: { some: { store_id: 2, status: 'active' } } },
  };

  it('la lista de la tienda filtra por empleados asignados a la tienda', async () => {
    const { service, prisma } = build();
    await run('STORE_ADMIN', () => service.findAll({} as any));
    expect(
      prisma.employee_advances.findMany.mock.calls[0][0].where,
    ).toMatchObject(storeFilter);
    expect(prisma.employee_advances.count.mock.calls[0][0].where).toMatchObject(
      storeFilter,
    );
  });

  it('el adelanto de un empleado no asignado a la tienda → no encontrado, y por id va filtrado', async () => {
    const { service, prisma } = build();
    await expect(
      run('STORE_ADMIN', () => service.findOne(77)),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(
      prisma.employee_advances.findFirst.mock.calls[0][0].where,
    ).toMatchObject({
      id: 77,
      ...storeFilter,
    });
  });

  it('las acciones (aprobar) sobre un adelanto fuera de la tienda → no encontrado', async () => {
    const { service } = build();
    await expect(
      run('STORE_ADMIN', () => service.approve(77, {} as any)),
    ).rejects.toBeInstanceOf(VendixHttpException);
  });

  it('la petición de organización no agrega filtro (igual que la base)', async () => {
    const { service, prisma } = build();
    await run('ORG_ADMIN', () => service.findAll({} as any));
    expect(
      prisma.employee_advances.findMany.mock.calls[0][0].where,
    ).not.toHaveProperty('employee');
  });
});

/**
 * QUI-1399 — Como dueño, quiero que al entregar un anticipo quede registrado que
 * salió el dinero y que el empleado me lo debe.
 */
describe('AdvancesService · el dinero de un anticipo (QUI-1399)', () => {
  const build = (
    over: Record<string, unknown> = {},
    opts: {
      changed?: boolean;
      cash_out?: { session_id: number; store_id: number; store?: { name: string } };
    } = {},
  ) => {
    const advance = {
      id: 3,
      advance_number: 'ADV-2026-00003',
      employee_id: 4,
      status: 'approved',
      amount_requested: new Prisma.Decimal(300_000),
      amount_approved: new Prisma.Decimal(300_000),
      amount_paid: new Prisma.Decimal(0),
      amount_pending: new Prisma.Decimal(300_000),
      installments: 2,
      frequency: 'monthly',
      advance_date: new Date('2026-12-01T00:00:00.000Z'),
      notes: null,
      advance_installments: [{ id: 8, status: 'pending' }],
      ...over,
    };
    const updateMany = jest
      .fn()
      .mockResolvedValue({ count: opts.changed ? 0 : 1 });
    const prisma: any = {
      $executeRaw: jest.fn(),
      employee_advances: {
        findFirst: jest.fn().mockResolvedValue(advance),
        findMany: jest.fn().mockResolvedValue([advance]),
        update: jest.fn(),
        updateMany,
      },
      employee_advance_installments: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        createMany: jest.fn(),
        findFirst: jest
          .fn()
          .mockResolvedValue({ id: 8, status: 'pending', amount: 150_000 }),
        update: jest.fn(),
      },
      employee_advance_payments: {
        create: jest.fn().mockResolvedValue({ id: 71 }),
      },
      cash_register_movements: {
        findFirst: jest.fn().mockResolvedValue(opts.cash_out ?? null),
      },
      employees: {
        findFirst: jest.fn().mockResolvedValue({
          first_name: 'Ana',
          last_name: 'Ruiz',
          document_number: '123',
        }),
      },
    };
    prisma.$transaction = jest.fn((cb: any) => cb(prisma));
    prisma.withoutScope = () => prisma;
    return { prisma, updateMany, ...buildService(prisma) };
  };
  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        app_type: 'STORE_ADMIN',
      } as any,
      fn,
    );

  it('aprobar saca el dinero de la caja elegida y avisa a la contabilidad', async () => {
    const { service, emitter, movements } = build({ status: 'pending' });
    await run(() =>
      service.approve(3, { payment_source: 'cash', cash_session_id: 6 }),
    );
    expect(movements.recordModuleCashMovement).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        direction: 'out',
        amount: 300_000,
        session_id: 6,
        source_type: 'employee_advance',
        source_id: 3,
      }),
    );
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'employee_advance.delivered',
      expect.objectContaining({
        advance_id: 3,
        store_id: 2,
        amount: 300_000,
        payment_source: 'cash',
        employee: { id: 4, name: 'Ana Ruiz', tax_id: '123' },
      }),
    );
  });

  it('por banco no toca la caja y lleva la cuenta', async () => {
    const { service, emitter, movements } = build({ status: 'pending' });
    await run(() =>
      service.approve(3, { payment_source: 'bank', bank_account_id: 5 }),
    );
    expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
    expect(emitter.emitAsync.mock.calls[0][1]).toMatchObject({
      payment_source: 'bank',
      bank_account_id: 5,
    });
  });

  it.each([
    ['aprobar', 'pending', (s: AdvancesService) => s.approve(3, {})],
    [
      'pagar',
      'approved',
      (s: AdvancesService) =>
        s.registerManualPayment(3, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' }),
    ],
    [
      'pagar cuota',
      'approved',
      (s: AdvancesService) =>
        s.payInstallment(3, 8, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' }),
    ],
    ['cancelar', 'approved', (s: AdvancesService) => s.cancel(3)],
    ['rechazar lo que otro aprobó', 'pending', (s: AdvancesService) => s.reject(3)],
  ])(
    '%s dos veces a la vez: la segunda no mueve dinero ni avisa',
    async (_name, status, action) => {
      const { service, emitter, movements, prisma } = build(
        { status },
        { changed: true },
      );
      await expect(run(() => action(service) as any)).rejects.toMatchObject({
        errorCode: 'ADV_CHANGED_001',
      });
      expect(prisma.employee_advance_payments.create).not.toHaveBeenCalled();
      expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    },
  );

  it('el pago manual entra a la caja y se avisa con su propio id', async () => {
    const { service, emitter, movements } = build();
    await run(() =>
      service.registerManualPayment(3, {
        amount: 100_000,
        payment_date: '2026-12-20',
        payment_source: 'cash',
        cash_session_id: 6,
      }),
    );
    expect(movements.recordModuleCashMovement.mock.calls[0][1]).toMatchObject({
      direction: 'in',
      amount: 100_000,
      source_type: 'employee_advance_payment',
      source_id: 71,
    });
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'employee_advance.payment',
      expect.objectContaining({ amount: 100_000, payment_id: 71 }),
    );
  });

  it('cancelar devuelve solo lo pendiente a la caja de donde salió', async () => {
    const { service, emitter, movements, updateMany } = build(
      {
        status: 'repaying',
        amount_paid: new Prisma.Decimal(100_000),
        amount_pending: new Prisma.Decimal(200_000),
      },
      { cash_out: { session_id: 6, store_id: 2 } },
    );
    await run(() => service.cancel(3));
    const { data } = updateMany.mock.calls.at(-1)[0];
    expect(data.status).toBe('cancelled');
    expect(Number(data.amount_pending)).toBe(0);
    expect(movements.recordModuleCashMovement.mock.calls[0][1]).toMatchObject({
      direction: 'in',
      amount: 200_000,
      session_id: 6,
    });
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'employee_advance.cancelled',
      expect.objectContaining({ amount: 200_000 }),
    );
  });

  it.each([
    // $300.000: pagó $50.000, se canceló sin cuotas pendientes y la nómina
    // anulada revivió $150.000. Ninguna cuota quedó cancelada.
    ['sin cuotas canceladas', 50_000, 150_000, [{ id: 8, status: 'paid' }, { id: 9, status: 'pending' }]],
    ['con una cuota cancelada', 150_000, 150_000, [{ id: 8, status: 'cancelled' }]],
  ])(
    'una segunda cancelación (%s) no borra la deuda: se recibe como pago',
    async (_name, paid, owed, advance_installments) => {
      const { service, emitter, movements, updateMany } = build(
        {
          status: 'repaying',
          amount_paid: new Prisma.Decimal(paid),
          amount_pending: new Prisma.Decimal(owed),
          advance_installments,
        },
        { cash_out: { session_id: 6, store_id: 2 } },
      );
      await expect(run(() => service.cancel(3))).rejects.toMatchObject({
        errorCode: 'ADV_ALREADY_CANCELLED_001',
      });
      expect(updateMany).not.toHaveBeenCalled();
      expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    },
  );

  it('si la caja ya cerró, cancelar devuelve el dinero a la caja elegida', async () => {
    const { service, movements } = build({}, { cash_out: { session_id: 6, store_id: 2 } });
    await run(() => service.cancel(3, { cash_session_id: 12 }));
    expect(movements.recordModuleCashMovement.mock.calls[0][1]).toMatchObject({
      direction: 'in',
      amount: 300_000,
      session_id: 12,
    });
  });

  it('el detalle dice si el dinero salió de una caja', async () => {
    const cash = build({}, { cash_out: { session_id: 6, store_id: 2 } });
    await expect(run(() => cash.service.findOne(3))).resolves.toMatchObject({
      delivered_from_cash: true,
    });
    await expect(run(() => build().service.findOne(3))).resolves.toMatchObject({
      delivered_from_cash: false,
    });
  });

  it('si el dinero salió de la caja de otra tienda, no se cancela desde aquí', async () => {
    const { service, emitter, updateMany } = build(
      {},
      { cash_out: { session_id: 6, store_id: 5, store: { name: 'Centro' } } },
    );
    await expect(run(() => service.cancel(3))).rejects.toMatchObject({
      errorCode: 'ADV_CANCEL_OTHER_STORE_001',
      message: expect.stringContaining('Centro'),
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });

  it.each([
    [
      'pago manual',
      (s: AdvancesService) =>
        s.registerManualPayment(3, { amount: 1, payment_source: 'cash', payment_date: '2026-10-20' }),
    ],
    [
      'pago de cuota',
      (s: AdvancesService) =>
        s.payInstallment(3, 8, { amount: 1, payment_source: 'cash', payment_date: '2026-10-20' }),
    ],
  ])('%s con fecha de un mes cerrado: avisa y no recibe el dinero', async (_n, pay) => {
    const { service, accounting, updateMany } = build();
    accounting.employeeAdvanceBlock.mockResolvedValue('closed_period');
    await expect(run(() => pay(service) as any)).rejects.toMatchObject({
      errorCode: 'FISCAL_PERIOD_CLOSED',
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['aprobar', 'pending', (s: AdvancesService) => s.approve(3, { payment_source: 'other' })],
    ['cancelar', 'approved', (s: AdvancesService) => s.cancel(3)],
  ])('%s con el mes actual cerrado: avisa y no mueve dinero', async (name, status, act) => {
    const { service, accounting, updateMany, emitter } = build({ status });
    accounting.employeeAdvanceBlock.mockResolvedValue('closed_period');
    await expect(run(() => act(service) as any)).rejects.toMatchObject({
      errorCode: 'FISCAL_PERIOD_CLOSED',
      message: expect.stringContaining(name),
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('no recibe efectivo de un adelanto que entregó una tienda con otros libros', async () => {
    const { service, accounting, updateMany, movements } = build();
    accounting.employeeAdvanceBlock.mockResolvedValue('other_store');
    await expect(
      run(() =>
        service.registerManualPayment(3, {
          amount: 1,
          payment_date: '2026-12-20',
          payment_source: 'cash',
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'ADV_PAYMENT_OTHER_STORE_001' });
    expect(accounting.employeeAdvanceBlock).toHaveBeenCalledWith(
      'payment',
      expect.objectContaining({ store_id: 2, payment_source: 'cash' }),
    );
    expect(updateMany).not.toHaveBeenCalled();
    expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
  });

  it('aprobar aparta el asiento en la misma transacción, con el momento de la entrega', async () => {
    const { service, accounting, emitter, prisma, updateMany } = build({ status: 'pending' });
    await run(() => service.approve(3, { payment_source: 'other' }));
    const [, event, , tx] = accounting.reserveEmployeeAdvance.mock.calls[0];
    expect(tx).toBe(prisma);
    expect(event.occurred_at).toEqual(updateMany.mock.calls.at(-1)[0].data.approved_at);
    expect(emitter.emitAsync).toHaveBeenCalledWith('employee_advance.delivered', event);
    expect(
      accounting.reserveEmployeeAdvance.mock.invocationCallOrder[0],
    ).toBeLessThan(emitter.emitAsync.mock.invocationCallOrder[0]);
  });

  it.each([
    [
      'payment',
      71,
      (s: AdvancesService) =>
        s.registerManualPayment(3, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' }),
    ],
    [
      'payment',
      71,
      (s: AdvancesService) =>
        s.payInstallment(3, 8, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' }),
    ],
    ['cancelled', undefined, (s: AdvancesService) => s.cancel(3)],
  ])('%s aparta su asiento antes de confirmar y avisa lo mismo', async (step, payment_id, act) => {
    const { service, accounting, emitter, prisma } = build();
    let in_transaction = false;
    prisma.$transaction = jest.fn(async (cb: any) => {
      in_transaction = true;
      const result = await cb(prisma);
      in_transaction = false;
      return result;
    });
    accounting.reserveEmployeeAdvance.mockImplementation(async () =>
      expect(in_transaction).toBe(true),
    );
    await run(() => act(service) as any);
    expect(accounting.reserveEmployeeAdvance).toHaveBeenCalledTimes(1);
    const [reserved, event, books, tx] = accounting.reserveEmployeeAdvance.mock.calls[0];
    expect([reserved, event.payment_id, books, tx]).toEqual([
      step,
      payment_id,
      { store_id: 2 },
      prisma,
    ]);
    expect(emitter.emitAsync).toHaveBeenCalledWith(`employee_advance.${step}`, event);
  });

  it.each([
    ['pago manual', (s: AdvancesService, dto: any) => s.registerManualPayment(3, dto)],
    ['pago de cuota', (s: AdvancesService, dto: any) => s.payInstallment(3, 8, dto)],
  ])('%s repetido tras un error: el saldo ya no es el que se veía y no entra', async (_n, pay) => {
    const { service, emitter, movements, updateMany } = build({
      status: 'repaying',
      amount_paid: new Prisma.Decimal(100_000),
      amount_pending: new Prisma.Decimal(200_000),
    });
    const dto = { amount: 100_000, payment_source: 'cash', payment_date: '2026-12-20', expected_pending: 300_000 };
    await expect(run(() => pay(service, dto) as any)).rejects.toMatchObject({
      errorCode: 'ADV_CHANGED_001',
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();

    // Con el saldo actual sí se cobra.
    await run(() => pay(service, { ...dto, expected_pending: 200_000 }) as any);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('sin contabilidad automática no se aparta ninguna fila', async () => {
    const { service, accounting } = build({ status: 'pending' });
    accounting.employeeAdvanceBooks.mockResolvedValue(null);
    await run(() => service.approve(3, { payment_source: 'other' }));
    expect(accounting.reserveEmployeeAdvance).not.toHaveBeenCalled();
  });

  it('una cuota cancelada no se puede pagar', async () => {
    const { service, prisma, updateMany, emitter } = build({ status: 'repaying' });
    prisma.employee_advance_installments.findFirst.mockResolvedValue({
      id: 8,
      status: 'cancelled',
      amount: 150_000,
    });
    await expect(
      run(() => service.payInstallment(3, 8, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' })),
    ).rejects.toMatchObject({ errorCode: 'ADV_INSTALLMENT_003' });
    expect(updateMany).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('si no se puede consultar el periodo, el pago sigue', async () => {
    const { service, accounting, emitter } = build();
    accounting.employeeAdvanceBlock.mockRejectedValue(new Error('x'));
    await run(() =>
      service.registerManualPayment(3, { amount: 1, payment_source: 'cash', payment_date: '2026-12-20' }),
    );
    expect(emitter.emitAsync).toHaveBeenCalled();
  });

  it('la nómina bloquea el anticipo antes de leerlo y dice cuánto descontó de verdad', async () => {
    const { service, prisma } = build({ amount_pending: new Prisma.Decimal(50_000) });
    const next = prisma.employee_advance_installments.findFirst;
    next.mockResolvedValueOnce({ id: 8, amount: 150_000 });
    await expect(service.applyPayrollDeduction(4, 90, 150_000)).resolves.toBe(50_000);
    expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.employee_advances.findMany.mock.invocationCallOrder[0],
    );
    const { data } = prisma.employee_advances.update.mock.calls[0][0];
    expect(Number(data.amount_pending)).toBe(0);
  });

  it('sin poder leer el nombre del empleado, la contabilidad igual recibe el aviso', async () => {
    const { service, prisma, emitter } = build({ status: 'pending' });
    prisma.employees.findFirst.mockRejectedValue(new Error('x'));
    await run(() => service.approve(3, { payment_source: 'other' }));
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'employee_advance.delivered',
      expect.objectContaining({ employee: { id: 4 } }),
    );
  });

  it('cancelar una solicitud sin aprobar no mueve dinero', async () => {
    const { service, emitter, movements } = build({ status: 'pending' });
    await run(() => service.cancel(3));
    expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('un fallo al avisar a la contabilidad no deshace la entrega', async () => {
    const { service, emitter } = build({ status: 'pending' });
    emitter.emitAsync.mockRejectedValue(new Error('x'));
    await expect(
      run(() => service.approve(3, { payment_source: 'other' })),
    ).resolves.toMatchObject({ id: 3 });
  });
});

describe('AdvancesController · a dónde entró el dinero de un abono', () => {
  // Igual que en main.ts: el cuerpo pasa por aquí antes de llegar al servicio.
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const receive = async (metatype: any, body: object) =>
    pipe.transform(body, { type: 'body', metatype });
  const service = { registerManualPayment: jest.fn(), payInstallment: jest.fn() };
  const controller = new AdvancesController(
    service as any,
    { success: jest.fn() } as any,
  );
  const body = { amount: 50_000, payment_date: '2026-12-20' };
  const routes = [
    ['por monto', 'registerManualPayment', (dto: any) => controller.registerManualPayment('3', dto)],
    ['por cuota', 'payInstallment', (dto: any) => controller.payInstallment('3', '8', dto)],
  ] as const;

  beforeEach(() => jest.clearAllMocks());

  it.each(routes)('%s: sin decirlo se rechaza, con las opciones, y no se registra nada', async (_n, method, pay) => {
    const [dto] = Reflect.getMetadata('design:paramtypes', AdvancesController.prototype, method).slice(-1);
    const error = await receive(dto, body).then(pay, (e) => e);
    expect(error.getResponse().message).toEqual([
      'Elige a dónde entró el dinero del abono: caja (cash), banco (bank) u otro medio (other).',
    ]);
    expect(service[method]).not.toHaveBeenCalled();
  });

  it.each(routes)('%s: con el origen entra, con su caja o su banco', async (_n, method, pay) => {
    const [dto] = Reflect.getMetadata('design:paramtypes', AdvancesController.prototype, method).slice(-1);
    await pay(await receive(dto, { ...body, payment_source: 'cash', cash_session_id: '6' }));
    await pay(await receive(dto, { ...body, payment_source: 'bank', bank_account_id: 5 }));
    expect(service[method].mock.calls.map((call) => call.at(-1))).toEqual([
      expect.objectContaining({ payment_source: 'cash', cash_session_id: 6 }),
      expect.objectContaining({ payment_source: 'bank', bank_account_id: 5 }),
    ]);
  });

  it('aprobar también lo exige: sin decir de dónde sale se rechaza, con las opciones', async () => {
    const [dto] = Reflect.getMetadata('design:paramtypes', AdvancesController.prototype, 'approve').slice(-1);
    expect(dto).toBe(ApproveAdvanceDto);
    const error = await receive(dto, { amount_approved: 500_000 }).catch((e) => e);
    expect(error.getResponse().message).toEqual([
      'Elige de dónde sale el dinero del anticipo: caja (cash), banco (bank) u otro medio (other).',
    ]);
    await expect(receive(dto, { payment_source: 'bank', bank_account_id: '5' })).resolves.toMatchObject({
      payment_source: 'bank',
      bank_account_id: 5,
    });
  });

  it.each(routes)('%s: el esquema que lee Vex lo trae obligatorio y explicado', (_n, method) => {
    const fields = (ApiCatalogService.prototype as any).bodySchemaOf.call(
      ApiCatalogService.prototype,
      AdvancesController.prototype,
      method,
      AdvancesController,
    );
    expect(fields.find((f: any) => f.name === 'payment_source')).toEqual({
      name: 'payment_source',
      type: 'enum',
      required: true,
      enumValues: ['cash', 'bank', 'other'],
      description: expect.stringContaining('A dónde entró el dinero'),
    });
  });
});

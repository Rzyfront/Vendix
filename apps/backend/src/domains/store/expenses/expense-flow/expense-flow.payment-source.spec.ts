import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { MovementsService } from '../../cash-registers/movements/movements.service';
import { PayExpenseDto } from '../dto/pay-expense.dto';
import { ExpenseFlowService } from './expense-flow.service';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(true),
}));

/**
 * QUI-1423 — Como administrador quiero decir de dónde salió el dinero de un
 * gasto, para que la caja y la contabilidad coincidan.
 */
describe('ExpenseFlowService · de dónde salió el dinero (QUI-1423)', () => {
  const ADMIN = 7;
  const session = (id: number, opened_by: number) => ({
    id,
    opened_by,
    register: { name: `Caja ${id}` },
    opened_by_user: { first_name: 'Ana', last_name: 'Ruiz' },
  });

  const build = (opts: {
    state?: string;
    payment_source?: string | null;
    enabled?: boolean;
    sessions?: ReturnType<typeof session>[];
    bank?: { id: number } | null;
    /** Session of the `cash_out` the payment left. */
    paid_from_session?: number;
    lost_race?: boolean;
  }) => {
    const expense = {
      id: 9,
      state: opts.state ?? 'approved',
      amount: new Prisma.Decimal(350000),
      description: 'Arriendo',
      category_id: 4,
      payment_source: opts.payment_source ?? null,
      bank_account_id: null,
    };
    const sessions = opts.sessions ?? [];
    const db = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue(expense),
        update: jest.fn(async ({ data }: any) => {
          if (opts.lost_race) throw Object.assign(new Error(), { code: 'P2025' });
          return { ...expense, ...data };
        }),
      },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue({
          settings: { pos: { cash_register: { enabled: opts.enabled ?? true } } },
        }),
      },
      cash_register_sessions: {
        findMany: jest.fn(async ({ where }: any) =>
          sessions.filter((s) => !where.opened_by || s.opened_by === where.opened_by),
        ),
        findFirst: jest.fn(
          async ({ where }: any) => sessions.find((s) => s.id === where.id) ?? null,
        ),
      },
      cash_register_movements: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.type === 'cash_out' && opts.paid_from_session
            ? { session_id: opts.paid_from_session }
            : null,
        ),
        create: jest.fn(async ({ data }: any) => data),
      },
      bank_accounts: { findFirst: jest.fn().mockResolvedValue(opts.bank ?? null) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
    };
    const prisma = Object.assign(db, {
      $transaction: jest.fn((work: any) => work(db)),
    });
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new ExpenseFlowService(
      prisma as any,
      emitter as any,
      new MovementsService(prisma as any, emitter as any),
      { cutoffToConfirm: jest.fn().mockResolvedValue(null) } as any,
    );
    const as = <T>(work: () => Promise<T>, roles = ['admin']) =>
      RequestContextService.run(
        { user_id: ADMIN, store_id: 11, organization_id: 3, roles } as any,
        work,
      );
    return {
      db,
      emitter,
      pay: (payment?: PayExpenseDto, roles?: string[]) =>
        as(() => service.pay(9, payment), roles),
      cancel: () => as(() => service.cancel(9)),
      refund: (session_id?: number) =>
        as(() => service.refund(9, 'Devuelto', session_id)),
      moves: () => db.cash_register_movements.create.mock.calls.map(([c]) => c.data),
      event: (name: string) =>
        [...emitter.emitAsync.mock.calls, ...emitter.emit.mock.calls].find(
          ([event]) => event === name,
        )?.[1],
    };
  };

  it('caja: queda como salida en la caja abierta y no genera un segundo asiento', async () => {
    const kit = build({ sessions: [session(20, ADMIN)] });
    await kit.pay({ payment_source: 'cash' });
    expect(kit.moves()).toEqual([
      expect.objectContaining({
        session_id: 20,
        type: 'cash_out',
        amount: 350000,
        payment_method: 'cash',
        source_type: 'expense',
        source_id: 9,
        notes: 'Pago de gasto: Arriendo',
      }),
    ]);
    expect(kit.event('expense.paid')).toMatchObject({ payment_source: 'cash' });
    expect(kit.event('cash_register.movement')).toBeUndefined();
  });

  it('caja: sin una abierta no paga', async () => {
    const kit = build({ sessions: [] });
    await expect(kit.pay({ payment_source: 'cash' })).rejects.toMatchObject({
      errorCode: 'EXPENSE_CASH_SESSION_REQUIRED',
    });
    expect(kit.db.expenses.update).not.toHaveBeenCalled();
  });

  it('caja: con varias ajenas pide elegir, y usa la elegida', async () => {
    const kit = build({ sessions: [session(20, 1), session(21, 2)] });
    await expect(kit.pay({ payment_source: 'cash' })).rejects.toMatchObject({
      errorCode: 'EXPENSE_CASH_SESSION_CHOICE_REQUIRED',
    });
    await kit.pay({ payment_source: 'cash', cash_session_id: 21 });
    expect(kit.moves()).toEqual([expect.objectContaining({ session_id: 21 })]);
  });

  it('caja: quien no administra no saca dinero de una caja ajena', async () => {
    const kit = build({ sessions: [session(20, 1)] });
    await expect(
      kit.pay({ payment_source: 'cash', cash_session_id: 20 }, ['employee']),
    ).rejects.toMatchObject({ errorCode: 'CASH_MOVEMENT_FOREIGN_SESSION_001' });
    expect(kit.moves()).toEqual([]);
    expect(kit.event('expense.paid')).toBeUndefined();
  });

  it('caja: la tienda que no usa cajas paga sin movimiento', async () => {
    const kit = build({ enabled: false });
    await kit.pay({ payment_source: 'cash' });
    expect(kit.moves()).toEqual([]);
    expect(kit.event('expense.paid')).toMatchObject({ payment_source: 'cash' });
  });

  it('banco: guarda la cuenta y no toca la caja', async () => {
    const kit = build({ sessions: [session(20, ADMIN)], bank: { id: 5 } });
    await expect(kit.pay({ payment_source: 'bank' })).rejects.toMatchObject({
      errorCode: 'EXPENSE_PAY_BANK_ACCOUNT_REQUIRED',
    });
    await kit.pay({ payment_source: 'bank', bank_account_id: 5 });
    expect(kit.moves()).toEqual([]);
    expect(kit.db.expenses.update.mock.calls[0][0].data).toMatchObject({
      payment_source: 'bank',
      bank_account_id: 5,
    });
    expect(kit.event('expense.paid')).toMatchObject({
      payment_source: 'bank',
      bank_account_id: 5,
    });
  });

  it('banco: rechaza una cuenta que no es de la tienda', async () => {
    const kit = build({ bank: null });
    await expect(
      kit.pay({ payment_source: 'bank', bank_account_id: 99 }),
    ).rejects.toMatchObject({ errorCode: 'EXPENSE_PAY_BANK_ACCOUNT_INVALID' });
  });

  it('un flujo automático en una tienda con cajas: no descuenta Caja, queda por legalizar', async () => {
    const kit = build({ sessions: [session(20, ADMIN)] });
    await kit.pay();
    expect(kit.moves()).toEqual([]);
    expect(kit.db.expenses.update.mock.calls[0][0].data).toMatchObject({
      payment_source: 'other',
      bank_account_id: null,
    });
    expect(kit.event('expense.paid')).toMatchObject({ payment_source: 'other' });
  });

  it('un flujo automático en una tienda sin cajas sigue como antes', async () => {
    const kit = build({ enabled: false });
    await kit.pay();
    expect(kit.event('expense.paid')).not.toHaveProperty('payment_source');
  });

  it('cancelar mientras otra persona paga: gana el pago y no se cancela', async () => {
    const kit = build({ lost_race: true });
    await expect(kit.cancel()).rejects.toMatchObject({ status: 409 });
    expect(kit.db.expenses.update.mock.calls[0][0].where).toEqual({
      id: 9,
      state: 'approved',
    });
    expect(kit.event('expense.cancelled')).toBeUndefined();
  });

  it('dos pagos a la vez: el segundo no saca dinero otra vez', async () => {
    const kit = build({ sessions: [session(20, ADMIN)], lost_race: true });
    await expect(kit.pay({ payment_source: 'cash' })).rejects.toMatchObject({
      status: 409,
    });
    expect(kit.moves()).toEqual([]);
  });

  it('reembolso: el dinero vuelve a la caja de la que salió si sigue abierta', async () => {
    const kit = build({
      state: 'paid',
      payment_source: 'cash',
      sessions: [session(20, ADMIN), session(21, 2)],
      paid_from_session: 21,
    });
    await kit.refund();
    expect(kit.moves()).toEqual([
      expect.objectContaining({ session_id: 21, type: 'cash_in', amount: 350000 }),
    ]);
    expect(kit.event('expense.refunded')).toMatchObject({ payment_source: 'cash' });
  });

  it('reembolso: si la caja original cerró y hay varias ajenas, entra a la elegida', async () => {
    const kit = build({
      state: 'paid',
      payment_source: 'cash',
      sessions: [session(21, 1), session(22, 2)],
      paid_from_session: 20,
    });
    await expect(kit.refund()).rejects.toMatchObject({
      errorCode: 'EXPENSE_CASH_SESSION_CHOICE_REQUIRED',
    });
    await kit.refund(22);
    expect(kit.moves()).toEqual([
      expect.objectContaining({ session_id: 22, type: 'cash_in' }),
    ]);
  });

  it('reembolso de un gasto pagado antes de preguntar: como siempre', async () => {
    const kit = build({ state: 'paid', sessions: [session(20, ADMIN)] });
    await kit.refund();
    expect(kit.moves()).toEqual([]);
    expect(kit.event('expense.refunded')).not.toHaveProperty('payment_source');
  });
});

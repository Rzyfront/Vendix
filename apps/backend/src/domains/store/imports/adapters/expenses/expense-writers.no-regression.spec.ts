import { ConflictException, NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import { ExpensesService, transactionGateRoot } from '../../../expenses/expenses.service';
import * as expenseGate from '../../../expenses/expense-approval-gate';
import * as approvalGate from '../../../workflows/gates/approval-gate';

/**
 * u3-15 · no regression of the shared expense writers (§5.3.3 «Cambios
 * aditivos», Risk item 3): `ExpensesService.create(dto, { tx? })` and
 * `ExpenseFlowService.cancel(id, { tx? })`.
 *
 * Como persona que registra gastos en la pantalla Gastos (a mano o con
 * «Escanear Factura»), quiero que crear y cancelar un gasto se comporten
 * igual que hoy, también en una tienda que gobierna gastos con un flujo.
 *
 * Without `tx` (every caller of today): the expense is written in the
 * writer's own `$transaction`, the approval is asked AFTER it with the scoped
 * client, and cancel keeps its events. With `tx`: nothing of its own opens,
 * and cancel only takes `pending`, without events.
 */

const CONTEXT = { store_id: 1, organization_id: 12, user_id: 5, is_super_admin: false, is_owner: false };

const dto = { amount: 1000, expense_date: '2026-12-01', description: 'Arriendo', items: [{ description: 'L', quantity: 1, unit_price: 1000, amount: 1000 }] };

function txDouble() {
  return {
    expenses: {
      create: jest.fn(async ({ data }) => ({ id: 77, store_id: data.store_id, amount: data.amount, category_id: data.category_id ?? null, description: data.description })),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      findFirstOrThrow: jest.fn(),
    },
    expense_categories: { findFirst: jest.fn() },
    workflow_definitions: { findFirst: jest.fn(async () => null) },
    workflow_outbox: { create: jest.fn() },
    $executeRawUnsafe: jest.fn(),
  };
}

describe('ExpensesService.create · no regression without tx', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('writes in its own $transaction and asks the approval AFTER it with the scoped client (governed store)', async () => {
    const tx = txDouble();
    const order: string[] = [];
    const prisma = {
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => {
        order.push('tx:start');
        const out = await fn(tx);
        order.push('tx:commit');
        return out;
      }),
      expense_categories: { findFirst: jest.fn() },
      organizationWhere: { organization_id: 12 },
    };
    const gateInput = { operation: 'expense.approve', entity_id: 77, amount: 1000, context: {} } as never;
    jest.spyOn(expenseGate, 'expenseApprovalGateInput').mockImplementation(async (...args: unknown[]) => {
      order.push(`gateInput:${args.length > 2 && args[2] !== undefined ? 'tx' : 'scoped'}`);
      return gateInput;
    });
    const request = jest.spyOn(approvalGate, 'requestApproval').mockImplementation(async (client) => {
      order.push(client === (prisma as unknown) ? 'request:scoped' : 'request:other');
      return { status: 'free' };
    });

    const service = new ExpensesService(prisma as never);
    const created = await service.create(dto as never);

    expect(created).toMatchObject({ id: 77 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.expenses.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ store_id: 1, organization_id: 12, created_by_user_id: 5 }),
      }),
    );
    expect(order).toEqual(['tx:start', 'tx:commit', 'gateInput:scoped', 'request:scoped']);
    expect(request).toHaveBeenCalledWith(prisma, gateInput);
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
  });

  it('a category is checked with the scoped client and the organization filter', async () => {
    const tx = txDouble();
    const prisma = {
      $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
      expense_categories: { findFirst: jest.fn(async () => null) },
      organizationWhere: { organization_id: 12 },
    };
    const service = new ExpensesService(prisma as never);
    await expect(service.create({ ...dto, category_id: 9 } as never)).rejects.toMatchObject({ status: 404 });
    expect(prisma.expense_categories.findFirst).toHaveBeenCalledWith({ where: { id: 9, organization_id: 12 } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('ExpensesService.create · with tx', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('never opens a transaction of its own nor touches the scoped client; category checked in tx with the organization', async () => {
    const tx = txDouble();
    tx.expense_categories.findFirst.mockResolvedValue({ id: 9 });
    const prisma = new Proxy({}, { get: (_t, p) => { if (p === 'then') return undefined; throw new Error(`scoped.${String(p)}`); } });
    jest.spyOn(expenseGate, 'expenseApprovalGateInput').mockResolvedValue(null);
    const service = new ExpensesService(prisma as never);
    await service.create({ ...dto, category_id: 9 } as never, { tx: tx as never });
    expect(tx.expense_categories.findFirst).toHaveBeenCalledWith({ where: { id: 9, organization_id: 12 } });
    expect(tx.expenses.create).toHaveBeenCalledTimes(1);
  });

  it('without a store in the context it refuses before writing', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ organization_id: 12 } as never);
    const tx = txDouble();
    const service = new ExpensesService({} as never);
    await expect(service.create(dto as never, { tx: tx as never })).rejects.toThrow('needs a store');
    expect(tx.expenses.create).not.toHaveBeenCalled();
  });
});

describe('ExpenseFlowService.cancel · no regression without tx', () => {
  afterEach(() => jest.restoreAllMocks());

  const flow = (state: string) => {
    const expenses = {
      findFirst: jest.fn(async () => ({ id: 3, state, amount: 10 })),
      update: jest.fn(async () => ({ id: 3, state: 'cancelled', amount: 10 })),
    };
    const prisma = {
      expenses,
      $transaction: jest.fn((work: (tx: unknown) => unknown) => work({ expenses })),
    };
    const events = { emit: jest.fn() };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT as never);
    return { service: new ExpenseFlowService(prisma as never, events as never, {} as never, {} as never), prisma, events };
  };

  it('approved → cancelled emits expense.cancelled (reversal) and state_changed, as today', async () => {
    const { service, prisma, events } = flow('approved');
    await service.cancel(3);
    expect(prisma.expenses.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 3, state: 'approved' }, data: { state: 'cancelled' } }));
    expect(events.emit.mock.calls.map((c) => c[0])).toEqual(['expense.cancelled', 'expense.state_changed']);
  });

  it('pending → cancelled emits only state_changed, as today', async () => {
    const { service, events } = flow('pending');
    await service.cancel(3);
    expect(events.emit.mock.calls.map((c) => c[0])).toEqual(['expense.state_changed']);
  });

  it('paid cannot be cancelled, as today', async () => {
    const { service, prisma } = flow('paid');
    await expect(service.cancel(3)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.expenses.update).not.toHaveBeenCalled();
  });
});

describe('ExpenseFlowService.cancel · with tx', () => {
  afterEach(() => jest.restoreAllMocks());

  const setup = (state: string | null, updated = 1) => {
    const tx = txDouble();
    tx.expenses.findFirst.mockResolvedValue(state === null ? null : { id: 3, state });
    tx.expenses.updateMany.mockResolvedValue({ count: updated });
    tx.expenses.findFirstOrThrow.mockResolvedValue({ id: 3, state: 'cancelled' });
    const events = { emit: jest.fn() };
    const scoped = new Proxy({}, { get: (_t, p) => { if (p === 'then') return undefined; throw new Error(`scoped.${String(p)}`); } });
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(CONTEXT as never);
    return { tx, events, service: new ExpenseFlowService(scoped as never, events as never, {} as never, {} as never) };
  };

  it('pending → cancelled in the tx, with the store explicit and no event', async () => {
    const { tx, events, service } = setup('pending');
    await expect(service.cancel(3, { tx: tx as never })).resolves.toMatchObject({ state: 'cancelled' });
    expect(tx.expenses.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 3, store_id: 1 } }));
    expect(tx.expenses.updateMany).toHaveBeenCalledWith({ where: { id: 3, store_id: 1, state: 'pending' }, data: { state: 'cancelled' } });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it.each([['approved'], ['paid'], ['rejected'], ['cancelled']])('%s → 409, nothing written', async (state) => {
    const { tx, service } = setup(state);
    await expect(service.cancel(3, { tx: tx as never })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.expenses.updateMany).not.toHaveBeenCalled();
  });

  it('missing in the store → 404; a concurrent approval (0 rows) → 409', async () => {
    const missing = setup(null);
    await expect(missing.service.cancel(3, { tx: missing.tx as never })).rejects.toBeInstanceOf(NotFoundException);
    const raced = setup('pending', 0);
    await expect(raced.service.cancel(3, { tx: raced.tx as never })).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('transactionGateRoot · the approval gate inside the caller transaction (Risk item 1)', () => {
  /** A caller transaction that records every SQL it receives, in order. */
  const callerTx = (failOn?: string) => {
    const log: string[] = [];
    const tx = {
      workflow_approval_gates: {
        create: jest.fn(async () => {
          log.push('gate.create');
          return { id: 1 };
        }),
      },
      $executeRawUnsafe: jest.fn(async (sql: string) => {
        log.push(sql);
        if (failOn && sql.startsWith(failOn)) throw new Error(`${failOn} failed`);
      }),
      $transaction: jest.fn(() => {
        throw new Error('the real $transaction must never be reached');
      }),
    };
    return { tx, log };
  };

  it('$transaction(callback) → SAVEPOINT, the writes on the caller tx, RELEASE; names unique per transaction', async () => {
    const { tx, log } = callerTx();
    const root = transactionGateRoot(tx as never).withoutScope() as unknown as {
      $transaction<T>(fn: (db: typeof tx) => Promise<T>): Promise<T>;
    };
    const result = await root.$transaction(async (db) => {
      expect(db).toBe(tx);
      return db.workflow_approval_gates.create();
    });
    await root.$transaction(async () => undefined);
    expect(result).toEqual({ id: 1 });
    expect(log).toEqual([
      'SAVEPOINT expense_gate_1',
      'gate.create',
      'RELEASE SAVEPOINT expense_gate_1',
      'SAVEPOINT expense_gate_2',
      'RELEASE SAVEPOINT expense_gate_2',
    ]);
    expect(tx.$transaction).not.toHaveBeenCalled();
  });

  it('a failure inside → ROLLBACK TO SAVEPOINT and the original error propagates (P2002 retry stays possible)', async () => {
    const { tx, log } = callerTx();
    const root = transactionGateRoot(tx as never).withoutScope() as unknown as {
      $transaction(fn: () => Promise<unknown>): Promise<unknown>;
    };
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    await expect(root.$transaction(async () => { throw p2002; })).rejects.toBe(p2002);
    expect(log).toEqual(['SAVEPOINT expense_gate_1', 'ROLLBACK TO SAVEPOINT expense_gate_1']);
  });

  it('a failing ROLLBACK TO SAVEPOINT (aborted caller tx) does not hide the original error', async () => {
    const { tx } = callerTx('ROLLBACK TO');
    const root = transactionGateRoot(tx as never).withoutScope() as unknown as {
      $transaction(fn: () => Promise<unknown>): Promise<unknown>;
    };
    const original = new Error('gate insert failed');
    await expect(root.$transaction(async () => { throw original; })).rejects.toBe(original);
  });

  it('the array form or transaction options fail loudly instead of being ignored; nothing is executed', async () => {
    const { tx, log } = callerTx();
    const root = transactionGateRoot(tx as never).withoutScope() as unknown as {
      $transaction(...args: unknown[]): Promise<unknown>;
    };
    await expect(root.$transaction([Promise.resolve(1)])).rejects.toThrow('only supports $transaction(callback)');
    await expect(root.$transaction(async () => 1, { isolationLevel: 'Serializable' })).rejects.toThrow(
      'only supports $transaction(callback)',
    );
    expect(log).toEqual([]);
  });
});

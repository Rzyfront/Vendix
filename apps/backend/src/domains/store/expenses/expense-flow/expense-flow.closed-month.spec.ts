import { RequestContextService } from '@common/context/request-context.service';
import { ExpenseFlowService } from './expense-flow.service';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn() }));
jest.mock('../expense-approval-gate', () => ({ expenseApprovalGateInput: jest.fn().mockResolvedValue(null) }));
jest.mock('../../workflows/gates/approval-gate', () => ({ consumeApproval: jest.fn() }));

/** QUI-1419 — quien aprueba un gasto de un mes cerrado se entera y sabe qué hacer. */
describe('ExpenseFlowService · fecha del asiento y mes cerrado', () => {
  const expense_date = new Date('2026-11-20T00:00:00.000Z');

  function build(pending: object | null, state = 'pending', approval = pending) {
    const row = { id: 7, state, amount: 100, category_id: 4, expense_date };
    const prisma = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue(row),
        update: jest.fn(async ({ data }: any) => ({ ...row, ...data })),
      },
      $transaction: jest.fn(async (work: any) => work(prisma)),
      withoutScope: () => ({
        accounting_entry_failures: {
          findFirst: jest.fn(async ({ where }: any) =>
            where.source_type === 'expense.approved' ? approval : pending,
          ),
        },
      }),
    } as any;
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const service = new ExpenseFlowService(prisma, emitter as any, {
      isCashRegisterEnabled: jest.fn().mockResolvedValue(false),
    } as any, { cutoffToConfirm: jest.fn().mockResolvedValue(null) } as any);
    const as = <T>(work: () => Promise<T>) =>
      RequestContextService.run({ organization_id: 1, store_id: 3, user_id: 9 } as any, work);
    return { service, emitter, as };
  }

  it('avisa el mes cerrado y las opciones', async () => {
    const { service, as } = build({
      error_message: "Fiscal period '2026-11' (id 4) covering 2026-11-20 is closed; auto-entry rejected.",
      event_payload: { entry_date: '2026-11-20T00:00:00.000Z' },
    });
    const approved = await as(() => service.approve(7));
    expect(approved.state).toBe('approved');
    expect((approved as any).accounting_warnings).toEqual([
      expect.stringMatching(/noviembre de 2026 está cerrado.*reabre ese mes.*o cancela el gasto/),
    ]);
  });

  it.each([
    ['sin asiento pendiente', null],
    ['pendiente por otra causa', { error_message: 'Cuenta 519595 no existe', event_payload: {} }],
  ])('%s: no avisa', async (_name, pending) => {
    const { service, as } = build(pending);
    expect(await as(() => service.approve(7))).not.toHaveProperty('accounting_warnings');
  });

  it('al pagarlo avisa con el mes del gasto, no con el del pago', async () => {
    const waiting = {
      error_message: 'WAITS_FOR_ENTRY: espera a la aprobación del gasto',
      event_payload: { entry_date: '2026-12-25T00:00:00.000Z' },
    };
    const approval = {
      error_message: "Fiscal period '2026-11' (id 4) covering 2026-11-20 is closed; auto-entry rejected.",
      event_payload: { entry_date: '2026-11-20T00:00:00.000Z' },
    };
    const { service, as } = build(waiting, 'approved', approval);
    const paid = await as(() => service.pay(7));
    expect((paid as any).accounting_warnings).toEqual([
      expect.stringMatching(/quedó pagado, pero noviembre de 2026 está cerrado.*o pide a tu contador que lo registre en un mes abierto.*quedaría dos veces/),
    ]);
  });

  it('pagado con su asiento en los libros: no avisa', async () => {
    const { service, as } = build(null, 'approved');
    expect(await as(() => service.pay(7))).not.toHaveProperty('accounting_warnings');
  });

  it('si un oyente falla, el gasto igual queda aprobado', async () => {
    const { service, emitter, as } = build(null);
    emitter.emitAsync.mockRejectedValue(new Error('caído'));
    expect((await as(() => service.approve(7))).state).toBe('approved');
  });

  it('cada aviso lleva la fecha de su documento', async () => {
    const approved = build(null);
    await approved.as(() => approved.service.approve(7));
    expect(approved.emitter.emitAsync).toHaveBeenCalledWith(
      'expense.approved', expect.objectContaining({ expense_id: 7, expense_date }),
    );
    const paid = build(null, 'approved');
    await paid.as(() => paid.service.pay(7));
    expect(paid.emitter.emitAsync).toHaveBeenCalledWith(
      'expense.paid', expect.objectContaining({ paid_at: expect.any(Date) }),
    );
    const cancelled = build(null, 'approved');
    await cancelled.as(() => cancelled.service.cancel(7));
    expect(cancelled.emitter.emit).toHaveBeenCalledWith(
      'expense.cancelled', expect.objectContaining({ expense_date }),
    );
    const refunded = build(null, 'paid');
    await refunded.as(() => refunded.service.refund(7, 'x'));
    expect(refunded.emitter.emit).toHaveBeenCalledWith(
      'expense.refunded', expect.objectContaining({ refunded_at: expect.any(Date) }),
    );
  });
});

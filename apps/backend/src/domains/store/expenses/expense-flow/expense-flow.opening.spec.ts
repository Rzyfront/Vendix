import { RequestContextService } from '../../../../common/context/request-context.service';
import { ExpenseFlowService } from './expense-flow.service';

jest.mock('../expense-approval-gate', () => ({
  expenseApprovalGateInput: jest.fn().mockResolvedValue({ operation: 'expense.approve', entity_id: 9 }),
}));

const mockEnforce = jest.fn();
const mockPeek = jest.fn();
jest.mock('../../workflows/gates/approval-gate', () => ({
  ...jest.requireActual('../../workflows/gates/approval-gate'),
  enforceApproval: (...args: unknown[]) => mockEnforce(...args),
  peekApproval: (...args: unknown[]) => mockPeek(...args),
}));
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(true),
}));

/**
 * Como administrador, quiero que aprobar un gasto importado anterior a mis
 * saldos iniciales me lo pregunte, para no contarlo dos veces (u5-41).
 */
describe('ExpenseFlowService.approve · gastos anteriores a los saldos iniciales', () => {
  const expense = {
    id: 9,
    state: 'pending',
    amount: 100,
    description: 'Arriendo de diciembre',
    expense_date: new Date('2026-12-30T00:00:00.000Z'),
  };

  const build = (cutoff: string | null) => {
    const db = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue(expense),
        update: jest.fn(async ({ data }: any) => ({ ...expense, ...data })),
      },
      users: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma = { ...db, $transaction: jest.fn(async (work: any) => work(db)) };
    const events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const opening = { cutoffToConfirm: jest.fn().mockResolvedValue(cutoff) };
    const service = new ExpenseFlowService(prisma as never, events as never, {} as never, opening as never);
    const inStore = <T>(fn: () => Promise<T>) =>
      RequestContextService.runIsolated({ store_id: 7, organization_id: 3, user_id: 11 } as never, fn);
    return { service, prisma, events, opening, inStore };
  };

  beforeEach(() => {
    mockEnforce.mockReset().mockResolvedValue({ status: 'free' });
    mockPeek.mockReset().mockResolvedValue({ status: 'free' });
  });

  it.each([[undefined], [{ opening_cutoff: '2026-06-30' }]])(
    'sin confirmar el corte vigente (%j): error propio, nada escrito y el flujo ni se consulta',
    async (dto) => {
      const { service, prisma, events, inStore } = build('2026-12-31');
      await expect(inStore(() => service.approve(9, dto))).rejects.toMatchObject({
        errorCode: 'EXPENSE_BEFORE_OPENING_BALANCE',
        response: { details: { opening_cutoff: '2026-12-31' } },
      });
      expect(mockEnforce).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(events.emitAsync).not.toHaveBeenCalled();
    },
  );

  it('confirmado, aprueba como hoy', async () => {
    const { service, events, opening, inStore } = build('2026-12-31');
    await expect(inStore(() => service.approve(9, { opening_cutoff: '2026-12-31' }))).resolves.toMatchObject({
      state: 'approved',
    });
    expect(opening.cutoffToConfirm).toHaveBeenCalledWith(expect.objectContaining({ id: 9 }), {
      store_id: 7,
      organization_id: 3,
    });
    expect(events.emitAsync.mock.calls.filter(([name]) => name === 'expense.approved')).toHaveLength(1);
  });

  it('sin nada por confirmar (hecho a mano, posterior o sin saldos), aprueba sin preguntar', async () => {
    const { service, inStore } = build(null);
    await expect(inStore(() => service.approve(9))).resolves.toMatchObject({ state: 'approved' });
  });

  it('la vista previa dice el corte por confirmar, sin pedir nada', async () => {
    const { service, inStore } = build('2026-12-31');
    await expect(inStore(() => service.previewApproval(9))).resolves.toEqual({
      held: null,
      will_request: false,
      opening_cutoff: '2026-12-31',
    });
    expect(mockEnforce).not.toHaveBeenCalled();
  });
});

/**
 * u3-05 (odd/tasks/importador-universal.md §5.3.2, SP21, H10):
 * `requestAdjustmentApprovals(items, { retry_by_requester })`.
 *
 * Como dueño de una tienda que exige aprobación para ajustes de inventario,
 * quiero que una carga del Importador pida la aprobación de sus filas y, una
 * vez aprobada, se aplique UNA sola vez dentro de la carga, para que el
 * procesador del gate no cree el ajuste por su cuenta (ni su asiento 5295).
 *
 * - Without the option: the request is today's (`createAdjustment`, replayed
 *   by the gate worker).
 * - With it: `request.method = GATE_RETRY_BY_REQUESTER`; the processor runs
 *   nothing once approved (`approval-gate.processor.ts:236`).
 */
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { RequestContextService } from '@common/context/request-context.service';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../workflows/gates/approval-gate', () => {
  const actual = jest.requireActual('../../workflows/gates/approval-gate');
  return {
    ...actual,
    operationIsGoverned: jest.fn(),
    requestApproval: jest.fn(),
    enforceApproval: jest.fn(),
  };
});
import {
  GATE_RETRY_BY_REQUESTER,
  enforceApproval,
  operationIsGoverned,
  requestApproval,
} from '../../workflows/gates/approval-gate';
import { ApprovalGateProcessor } from '../../workflows/gates/approval-gate.processor';

describe('InventoryAdjustmentsService.requestAdjustmentApprovals — retry_by_requester (u3-05)', () => {
  const scoped: any = {
    withoutScope: () => ({ stores: { findFirst: async () => null } }),
    stock_levels: { findFirst: jest.fn() },
    products: { findFirst: jest.fn() },
  };
  let service: InventoryAdjustmentsService;
  const dto = (over: Record<string, unknown> = {}) =>
    ({
      product_id: 1,
      location_id: 2,
      type: 'count_variance',
      quantity_after: 10,
      description: 'Conteo (importación)',
      ...over,
    }) as any;
  const approvedGate = (request: unknown) =>
    ({
      id: 41,
      store_id: 3,
      organization_id: 1,
      operation: 'inventory_adjustment.create',
      entity_type: 'product',
      entity_id: 1,
      status: 'approved',
      request,
      requested_by_user_id: 9,
      consumed_at: null,
    }) as any;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InventoryAdjustmentsService(
      scoped,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    (operationIsGoverned as jest.Mock).mockResolvedValue(true);
    scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
    scoped.products.findFirst.mockResolvedValue({ name: 'Cafe' });
    (requestApproval as jest.Mock).mockImplementation(async (_p: unknown, input: any) => ({
      status: 'approved',
      gate: approvedGate(input.request),
    }));
  });

  it('without the option: same request as today (createAdjustment, replayed by the worker)', async () => {
    const decisions = await service.requestAdjustmentApprovals([dto()]);
    expect(requestApproval).toHaveBeenCalledTimes(1);
    const input = (requestApproval as jest.Mock).mock.calls[0][1];
    expect(input.request).toEqual({ method: 'createAdjustment', args: [dto()] });
    expect(input.amount).toBe(6);
    expect(decisions).toEqual([expect.objectContaining({ status: 'approved' })]);
  });

  it('with retry_by_requester: request.method = GATE_RETRY_BY_REQUESTER with the same DTO and amount', async () => {
    await service.requestAdjustmentApprovals([dto()], { retry_by_requester: true });
    const input = (requestApproval as jest.Mock).mock.calls[0][1];
    expect(input.request).toEqual({ method: GATE_RETRY_BY_REQUESTER, args: [dto()] });
    expect(input.operation).toBe('inventory_adjustment.create');
    expect(input.amount).toBe(6);
    expect(input.context).toEqual(
      expect.objectContaining({ quantity_after: 10, quantity_change: 6 }),
    );
  });

  it('a free item opens no request either way', async () => {
    (operationIsGoverned as jest.Mock).mockResolvedValue(false);
    await expect(
      service.requestAdjustmentApprovals([dto()], { retry_by_requester: true }),
    ).resolves.toEqual([{ status: 'free' }]);
    expect(requestApproval).not.toHaveBeenCalled();
  });

  it('a pending item still throws the 409 of the same (retry) request, so the caller applies nothing', async () => {
    (requestApproval as jest.Mock).mockResolvedValue({
      status: 'pending',
      gate: { id: 77, status: 'pending' },
    });
    (enforceApproval as jest.Mock).mockRejectedValue(new Error('409 pending'));
    await expect(
      service.requestAdjustmentApprovals([dto(), dto({ product_id: 2 })], {
        retry_by_requester: true,
      }),
    ).rejects.toThrow('409 pending');
    expect((enforceApproval as jest.Mock).mock.calls[0][1].request.method).toBe(
      GATE_RETRY_BY_REQUESTER,
    );
  });

  describe('the gate processor once approved', () => {
    const adjustments = { createAdjustment: jest.fn() };
    const processor = () =>
      new ApprovalGateProcessor(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        adjustments as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
      );

    it('with the retry request: runs nothing (no createAdjustment, no 5295 entry)', async () => {
      await service.requestAdjustmentApprovals([dto()], { retry_by_requester: true });
      const input = (requestApproval as jest.Mock).mock.calls[0][1];
      const effect = await (processor() as any).replay(approvedGate(input.request));
      expect(effect).toEqual({ kind: 'none' });
      expect(adjustments.createAdjustment).not.toHaveBeenCalled();
    });
  });
});

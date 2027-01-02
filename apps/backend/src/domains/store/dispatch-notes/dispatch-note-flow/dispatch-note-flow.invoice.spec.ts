import { DispatchNoteFlowService } from './dispatch-note-flow.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes, FinancialSplitErrors } from 'src/common/errors';

/**
 * QUI-893 B3 — invoicing an off-route contra entrega remisión with a balance
 * demands the invoicer's open drawer before the remisión changes state, and
 * the `dispatch_note.invoiced` payload carries who invoiced.
 */
describe('DispatchNoteFlowService.invoice — cash gate of an off-route contra entrega (QUI-893 B3)', () => {
  const NOTE = {
    id: 900,
    status: 'delivered',
    direction: 'outbound',
    store_id: 100,
    order_id: 7777,
    sales_order_id: null as number | null,
    dispatch_number: 'REM-1',
  };

  const build = (note: Partial<typeof NOTE> = {}) => {
    const current = { ...NOTE, ...note };
    const prisma = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(current),
        findFirstOrThrow: jest.fn().mockResolvedValue(current),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (run: (tx: unknown) => Promise<unknown>): Promise<unknown> => run(prisma)),
      orders: { findFirst: jest.fn().mockResolvedValue({ remaining_balance: 50000 }) },
    };
    const eventEmitter = { emit: jest.fn() };
    const orderFlow = {
      assertStandaloneCodInvoiceCashSession: jest.fn().mockResolvedValue(true),
      isStandaloneCodCollectable: jest.fn().mockResolvedValue(true),
    };
    const service = new DispatchNoteFlowService(
      prisma as never,
      eventEmitter as never,
      {} as never,
      {} as never,
      orderFlow as never,
    );
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9 as never);
    return { service, prisma, eventEmitter, orderFlow };
  };

  afterEach(() => jest.restoreAllMocks());

  it('without an open drawer the remisión stays delivered and nothing is emitted', async () => {
    const { service, prisma, eventEmitter, orderFlow } = build();
    orderFlow.assertStandaloneCodInvoiceCashSession.mockRejectedValue(
      new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
    );
    await expect(service.invoice(900)).rejects.toMatchObject({
      errorCode: 'CASH_SESSION_REQUIRED_001',
    });
    expect(orderFlow.assertStandaloneCodInvoiceCashSession).toHaveBeenCalledWith({
      storeId: 100,
      dispatchNoteId: 900,
      userId: 9,
    });
    expect(prisma.dispatch_notes.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('order with cuentas divididas: the remisión stays delivered, nothing emitted, clear message', async () => {
    const { service, prisma, eventEmitter, orderFlow } = build();
    orderFlow.assertStandaloneCodInvoiceCashSession.mockRejectedValue(
      new VendixHttpException(
        FinancialSplitErrors.SPLIT_ACCOUNT_LOCKED,
        'No se puede cobrar y cerrar la remisión: la orden tiene cuentas divididas. Cobra cada cuenta desde la orden o cancela el reparto.',
      ),
    );
    await expect(service.invoice(900)).rejects.toMatchObject({
      errorCode: 'SPLIT_ACCOUNT_LOCKED',
    });
    expect(prisma.dispatch_notes.updateMany).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('with the drawer open the invoiced event carries the invoicer and the collection flag', async () => {
    const { service, eventEmitter } = build();
    await service.invoice(900);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.invoiced',
      expect.objectContaining({
        dispatch_note_id: 900,
        order_id: 7777,
        user_id: 9,
        cod_cash_collection: true,
      }),
    );
  });

  it('la respuesta dice si había saldo por cobrar: sin saldo no hay ticket', async () => {
    const due = build();
    expect(await due.service.invoice(900)).toMatchObject({ collects_balance: true });

    const paid = build();
    paid.prisma.orders.findFirst.mockResolvedValue({ remaining_balance: 0 });
    expect(await paid.service.invoice(900)).toMatchObject({ collects_balance: false });

    const credit = build();
    credit.orderFlow.isStandaloneCodCollectable.mockResolvedValue(false);
    expect(await credit.service.invoice(900)).toMatchObject({ collects_balance: false });

    const sales_order = build({ sales_order_id: 55 });
    expect(await sales_order.service.invoice(900)).toMatchObject({ collects_balance: false });
  });

  it('dos equipos a la vez: el que llega segundo no la cierra, no cobra ni pide ticket', async () => {
    const { service, prisma, eventEmitter } = build();
    prisma.dispatch_notes.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.invoice(900)).rejects.toMatchObject({ errorCode: 'DSP_VALIDATE_001' });
    expect(prisma.dispatch_notes.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 900, store_id: 100, status: 'delivered' } }),
    );
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('si falla la lectura, el cambio se devuelve con ella: no queda cerrada sin cobrar', async () => {
    const { service, prisma, eventEmitter } = build();
    let committed = false;
    prisma.$transaction.mockImplementation(async (run) => {
      const result = await run(prisma);
      committed = true;
      return result;
    });
    prisma.dispatch_notes.findFirstOrThrow.mockRejectedValue(new Error('sin base'));
    await expect(service.invoice(900)).rejects.toThrow('sin base');
    expect(prisma.dispatch_notes.updateMany).toHaveBeenCalledTimes(1);
    expect(committed).toBe(false);
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('route or non-collectable remisión: invoiced as before, flag false', async () => {
    const { service, eventEmitter, orderFlow } = build();
    orderFlow.assertStandaloneCodInvoiceCashSession.mockResolvedValue(false);
    await service.invoice(900);
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.invoiced',
      expect.objectContaining({ cod_cash_collection: false }),
    );
  });

  it('legacy sales-order remisión: no gate (it never collects an order balance)', async () => {
    const { service, orderFlow, eventEmitter } = build({ order_id: null as never, sales_order_id: 55 });
    await service.invoice(900);
    expect(orderFlow.assertStandaloneCodInvoiceCashSession).not.toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.invoiced',
      expect.objectContaining({ cod_cash_collection: false }),
    );
  });

  it('QUI-1127 fase 2 — $0 replacement annexed to the original order: no drawer gate, nothing to collect', async () => {
    const { service, prisma, orderFlow, eventEmitter } = build({
      reason: 'replacement_shipment',
      related_dispatch_id: 920,
    } as never);
    (prisma.dispatch_notes as any).count = jest.fn().mockResolvedValue(1);
    await service.invoice(900);
    expect(orderFlow.assertStandaloneCodInvoiceCashSession).not.toHaveBeenCalled();
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.invoiced',
      expect.objectContaining({ cod_cash_collection: false }),
    );
  });

  it('QUI-1127 fase 2 — a replacement created from the order keeps the gate', async () => {
    const { service, prisma, orderFlow } = build({
      reason: 'replacement_shipment',
      related_dispatch_id: 920,
    } as never);
    (prisma.dispatch_notes as any).count = jest.fn().mockResolvedValue(0);
    await service.invoice(900);
    expect(orderFlow.assertStandaloneCodInvoiceCashSession).toHaveBeenCalled();
  });
});

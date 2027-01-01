import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { OrderFlowService } from '../order-flow.service';
import { ReturnCreditNoteAcceptedListener } from './return-credit-note-accepted.listener';

/**
 * Reembolsar lo que faltaba por salir no pasa por ninguna remisión: sin este
 * aviso la orden se queda «En proceso» para siempre.
 */
describe('ReturnCreditNoteAcceptedListener — reembolso y despacho', () => {
  const build = async (applyNotes = jest.fn().mockResolvedValue(undefined)) => {
    const orderFlow = {
      applyWaitingReturnCreditNotes: applyNotes,
      reconcileIfNothingLeftToDispatch: jest.fn().mockResolvedValue(undefined),
    };
    const runner = {
      runInStoreContext: jest.fn((_store: number, run: () => Promise<unknown>) => run()),
    };
    const module = await Test.createTestingModule({
      imports: [EventEmitterModule.forRoot()],
      providers: [
        ReturnCreditNoteAcceptedListener,
        { provide: OrderFlowService, useValue: orderFlow },
        { provide: StoreContextRunner, useValue: runner },
      ],
    }).compile();
    await module.init();
    return { module, orderFlow, runner, events: module.get(EventEmitter2) };
  };

  it('al completarse un reembolso, la orden se pone al día con sus remisiones', async () => {
    const { module, orderFlow, runner, events } = await build();
    await events.emitAsync('refund.completed', { order_id: 501, store_id: 4 });
    expect(orderFlow.reconcileIfNothingLeftToDispatch).toHaveBeenCalledTimes(1);
    expect(orderFlow.reconcileIfNothingLeftToDispatch).toHaveBeenCalledWith(501);
    expect(runner.runInStoreContext).toHaveBeenCalledWith(4, expect.any(Function));
    await module.close();
  });

  it('si fallan las notas crédito en espera, la orden se pone al día igual', async () => {
    const { module, orderFlow, events } = await build(
      jest.fn().mockRejectedValue(new Error('nota crédito')),
    );
    await events.emitAsync('refund.completed', { order_id: 501, store_id: 4 });
    expect(orderFlow.reconcileIfNothingLeftToDispatch).toHaveBeenCalledWith(501);
    await module.close();
  });
});

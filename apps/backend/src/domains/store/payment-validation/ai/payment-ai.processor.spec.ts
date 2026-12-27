import { RequestContextService } from '../../../../common/context/request-context.service';

jest.mock('./payment-ai-orchestrator.service', () => ({ PaymentAiOrchestratorService: class {} }));

import { PaymentAiProcessor } from './payment-ai.processor';

const job = (data: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  ({ id: 'j1', data, attemptsMade: 0, opts: { attempts: 3 }, ...over }) as never;

function build() {
  const seen: Array<{ store_id?: number; organization_id?: number; user_id?: number }> = [];
  const orchestrator: any = {
    analyzePayment: jest.fn(async () => {
      seen.push({ ...RequestContextService.getContext() });
      return { status: 'done', classification: 'done', retryable: false };
    }),
    parseNotice: jest.fn(async () => {
      seen.push({ ...RequestContextService.getContext() });
      return { status: 'done', retryable: false };
    }),
  };
  return { processor: new PaymentAiProcessor(orchestrator), orchestrator, seen };
}

describe('PaymentAiProcessor (H7, H14)', () => {
  it('restaura el contexto de la tienda del pago antes de analizar y le pasa el manual con su nonce', async () => {
    const t = build();
    await t.processor.process(
      job({ kind: 'payment', store_id: 100, organization_id: 5, ref: 'order_payment:10', manual: true, nonce: 'abc', requested_by: 7 }),
    );
    expect(t.seen).toEqual([expect.objectContaining({ store_id: 100, organization_id: 5, user_id: 7, is_super_admin: false })]);
    expect(t.orchestrator.analyzePayment).toHaveBeenCalledWith('order_payment:10', { manual: true, nonce: 'abc', requested_by: 7, last_attempt: false });
  });

  it('cada trabajo corre en el contexto de SU tienda y no se filtra al siguiente', async () => {
    const t = build();
    await t.processor.process(job({ kind: 'payment', store_id: 1, organization_id: 1, ref: 'order_payment:1' }));
    await t.processor.process(job({ kind: 'notice', store_id: 2, organization_id: 2, notice_id: 9 }));
    expect(t.seen.map((s) => s.store_id)).toEqual([1, 2]);
    expect(t.orchestrator.parseNotice).toHaveBeenCalledWith(9, { requested_by: null });
  });

  it('un paso reintentable lanza para que BullMQ reintente; el último intento no lanza', async () => {
    const t = build();
    t.orchestrator.analyzePayment.mockResolvedValue({ status: 'unread', classification: null, retryable: true });
    const data = { kind: 'payment', store_id: 100, organization_id: 5, ref: 'order_payment:10' };
    await expect(t.processor.process(job(data, { attemptsMade: 0 }))).rejects.toThrow('payment_ai_retry');
    await expect(t.processor.process(job(data, { attemptsMade: 1 }))).rejects.toThrow('payment_ai_retry');
    await expect(t.processor.process(job(data, { attemptsMade: 2 }))).resolves.toEqual({ status: 'unread' });
    // El orquestador sabe cuál es el último: así no queda «Reintentando» sin reintento.
    expect(t.orchestrator.analyzePayment.mock.calls.map((c: any[]) => c[1].last_attempt)).toEqual([false, false, true]);
  });

  it('un trabajo sin tienda o sin objetivo no hace nada', async () => {
    const t = build();
    await expect(t.processor.process(job({ kind: 'payment', ref: 'x' }))).resolves.toEqual({ status: 'skipped' });
    await expect(t.processor.process(job({ kind: 'payment', store_id: 1 }))).resolves.toEqual({ status: 'skipped' });
    expect(t.orchestrator.analyzePayment).not.toHaveBeenCalled();
  });
});

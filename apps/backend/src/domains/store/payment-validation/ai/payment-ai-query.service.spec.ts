import { mockRequestContext } from 'src/testing/prisma-mock';

jest.mock('../../../../prisma/services/store-prisma.service', () => ({ StorePrismaService: class {} }));
jest.mock('../../subscriptions/services/ai-pool.service', () => ({ AiPoolService: class {} }));
jest.mock('../services/payment-matching.service', () => ({ PaymentMatchingService: class {}, lastDigits: () => null }));
jest.mock('./payment-ai-orchestrator.service', () => {
  class PaymentAiOrchestratorService {
    static newNonce() {
      return 'n0nce000';
    }
    readStored(row: any) {
      const { reuse, ...reading } = row.result ?? {};
      const empty = { reused: false, reasons: [], matches: [] };
      if (row.status !== 'done') return { reading: null, reuse: reuse ?? empty };
      return { reading, reuse: reuse ?? empty };
    }
  }
  return { PaymentAiOrchestratorService };
});
jest.mock('./payment-receipt-source.service', () => ({ PaymentReceiptSourceService: class {} }));
jest.mock('./payment-ai-queue.service', () => ({ PaymentAiQueueService: class {} }));

import { PaymentAiQueryService } from './payment-ai-query.service';

const STORE = 100;
const UPLOADED = new Date('2026-12-01T09:00:00Z');
const READING = {
  amount: 100000, currency: 'COP', occurred_at: '2026-12-01T05:03', bank: 'Bancolombia', payer_name: 'Juan Pérez',
  reference: 'AB1234', destination_account_last4: '1234', scheduled: false, edit_signals: [], confidence: 90,
};
const readRow = (over: Record<string, unknown> = {}) => ({
  error_code: null, manual: false, updated_at: new Date(),
  kind: 'receipt_read', status: 'done', attempts: 1, engine_path: 'primary', verdict: null, confidence: null, explanation: null,
  completed_at: new Date('2026-12-01T09:05:00Z'),
  result: { ...READING, reuse: { reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] } },
  ...over,
});
const clsRow = (over: Record<string, unknown> = {}) => ({
  error_code: null, manual: false, updated_at: new Date(),
  kind: 'classification', status: 'done', attempts: 1, engine_path: 'fallback', verdict: 'INCONSISTENT', confidence: '0.80',
  explanation: 'No coincide el valor.', completed_at: new Date('2026-12-01T09:06:00Z'),
  result: { comparison: [{ field: 'amount', label: 'Valor', receipt: 90000, payment: 100000, notice: null, match: 'diff' }] },
  ...over,
});

function build(settings: Record<string, unknown> = {}, receipt: Record<string, unknown> = {}) {
  const prisma: any = {
    payment_ai_analyses: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 55 }),
      update: jest.fn().mockResolvedValue({ id: 55 }),
    },
    payment_assistant_ai_usage: { groupBy: jest.fn().mockResolvedValue([]) },
    store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
  };
  const matching: any = {
    getSettings: jest.fn().mockResolvedValue({ enabled: true, ai_enabled: true, ...settings }),
    isPendingValidation: jest.fn().mockResolvedValue(true),
    loadMatchablePayment: jest.fn().mockResolvedValue({
      amount: 100000, registered_at: new Date('2026-12-01T10:00:00Z'), customer_name: 'Juan Pérez', receipt_reference: null,
    }),
  };
  const receipts: any = { load: jest.fn().mockResolvedValue({ key: 'r/1.jpg', uploaded_at: UPLOADED, ...receipt }) };
  const pool: any = {
    check: jest.fn().mockResolvedValue({ allowed: true, blockedBy: null, message: null, warning: null }),
    getStatus: jest.fn().mockResolvedValue({ level: 'ok', tier_label: 'Pro', paused_until: null, windows: [{ key: 'month' }] }),
  };
  const queue: any = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const { PaymentAiOrchestratorService } = jest.requireMock('./payment-ai-orchestrator.service');
  const service = new PaymentAiQueryService(prisma, matching, receipts, pool, queue, new PaymentAiOrchestratorService());
  return { service, prisma, matching, receipts, pool, queue };
}

beforeEach(() => mockRequestContext({ store_id: STORE, organization_id: 1, user_id: 7 }));

describe('PaymentAiQueryService.get', () => {
  it('interruptor apagado: disabled, sin consultar nada', async () => {
    for (const settings of [{ ai_enabled: false }, { enabled: false }]) {
      const t = build(settings);
      const out = await t.service.get('order_payment:10');
      expect(out).toMatchObject({ enabled: false, status: 'disabled', can_reanalyze: false, receipt: null, verdict: null });
      expect(t.receipts.load).not.toHaveBeenCalled();
      expect(t.prisma.payment_ai_analyses.findMany).not.toHaveBeenCalled();
    }
  });

  it('sin comprobante: no_receipt', async () => {
    const t = build({}, { key: null });
    expect(await t.service.get('order_payment:10')).toMatchObject({ enabled: true, status: 'no_receipt', can_reanalyze: false });
  });

  it('nada todavía: pending y se puede volver a analizar', async () => {
    const t = build({}, { uploaded_at: new Date() });
    expect(await t.service.get('order_payment:10')).toMatchObject({ status: 'pending', can_reanalyze: true, receipt: null });
  });

  it.each([
    ['running', 1, 'pending'],
    ['pending', 0, 'pending'],
    ['failed', 1, 'pending'],
    ['failed', 3, 'unread'],
    ['skipped', 1, 'unread'],
    ['no_balance', 1, 'no_balance'],
  ])('lectura %s (intentos %s) → %s', async (status, attempts, expected) => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([readRow({ status, attempts, result: null, completed_at: new Date() })]);
    expect((await t.service.get('order_payment:10')).status).toBe(expected);
  });

  it('leído: datos, comparación, veredicto, camino y reutilización, tal como el contrato', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow(), readRow()]);
    const out = await t.service.get('order_payment:10');
    expect(out).toMatchObject({
      enabled: true,
      status: 'read',
      can_reanalyze: true,
      analyzed_at: '2026-12-01T09:06:00.000Z',
      engine: { vision: 'primary', classifier: 'fallback' },
      receipt: { amount: 100000, reference: 'AB1234', scheduled: false },
      verdict: { value: 'INCONSISTENT', label: 'Inconsistente', confidence: 0.8, explanation: 'No coincide el valor.' },
      reuse: { reused: true, matches: [{ ref: 'order_payment:9', reason: 'same_image' }] },
    });
    expect(out.receipt).not.toHaveProperty('reuse');
    expect(out.comparison).toEqual([expect.objectContaining({ field: 'amount', match: 'diff' })]);
  });

  it('H3 r3: veredicto acotado por las reglas (confianza null) → sin porcentaje', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow({ verdict: 'FRAUD_SUSPECTED', confidence: null }), readRow()]);
    const out = await t.service.get('order_payment:10');
    expect(out.verdict).toMatchObject({ value: 'FRAUD_SUSPECTED', confidence: null });
  });

  it('leído sin análisis: comparación solo con el pago y sin veredicto; solo reglas se refleja', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([readRow()]);
    const out = await t.service.get('order_payment:10');
    expect(out.verdict).toBeNull();
    expect(out.engine.classifier).toBeNull();
    expect(out.comparison).toHaveLength(6);
    const rules = build();
    rules.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'failed', engine_path: 'rules_only', verdict: null }),
      readRow(),
    ]);
    const outRules = await rules.service.get('order_payment:10');
    expect(outRules.engine.classifier).toBe('rules_only');
    expect(outRules.verdict).toBeNull();
  });

  it('H2 r4: análisis solo con reglas (intentos agotados): failed con la explicación por reglas; mientras reintenta, no', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'failed', attempts: 3, engine_path: 'rules_only', verdict: null, confidence: null, explanation: 'Solo reglas: coinciden valor.' }),
      readRow(),
    ]);
    const out = await t.service.get('order_payment:10');
    expect(out).toMatchObject({ analysis_status: 'failed', verdict: null, rules_explanation: 'No coincide el valor.' });
    expect(out.engine.classifier).toBe('rules_only');

    const retrying = build();
    retrying.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'failed', attempts: 1, engine_path: 'rules_only', verdict: null, completed_at: new Date() }),
      readRow(),
    ]);
    expect(await retrying.service.get('order_payment:10')).toMatchObject({ analysis_status: 'pending', rules_explanation: null });
  });

  it('H2 r4: análisis sin saldo: no_balance, sin veredicto ni explicación', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'no_balance', engine_path: null, verdict: null, confidence: null, explanation: null, completed_at: null }),
      readRow(),
    ]);
    expect(await t.service.get('order_payment:10')).toMatchObject({
      status: 'read', analysis_status: 'no_balance', verdict: null, rules_explanation: null,
    });
  });

  it('H13 r1: el último análisis falló (solo reglas): no se muestra un veredicto viejo de otro análisis', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'failed', engine_path: 'rules_only', verdict: null, completed_at: new Date('2026-12-01T09:10:00Z') }),
      clsRow(),
      readRow(),
    ]);
    const out = await t.service.get('order_payment:10');
    expect(out.engine.classifier).toBe('rules_only');
    expect(out.verdict).toBeNull();
  });

  it('H13 r1: mientras corre un análisis nuevo, veredicto y camino siguen siendo los del anterior terminado', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'running', engine_path: null, verdict: null, completed_at: null }),
      clsRow(),
      readRow(),
    ]);
    const out = await t.service.get('order_payment:10');
    expect(out.engine.classifier).toBe('fallback');
    expect(out.verdict).toMatchObject({ value: 'INCONSISTENT' });
  });

  it('H1 r2: «Volver a analizar» pedido (fila pending sin intentos): pending desde el primer sondeo', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      readRow({ status: 'pending', attempts: 0, result: null, completed_at: null, engine_path: null }),
      clsRow(),
      readRow(),
    ]);
    const out = await t.service.get('order_payment:10');
    expect(out.status).toBe('pending');
  });

  it('H1 r2: lectura recién terminada sin análisis todavía: read con analysis_status pending y sin veredicto', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([readRow({ completed_at: new Date(Date.now() - 5_000) })]);
    const out = await t.service.get('order_payment:10');
    expect(out).toMatchObject({ status: 'read', analysis_status: 'pending', verdict: null });
  });

  it('H1 r2: lectura vieja sin análisis no deja la UI esperando', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([readRow()]);
    expect((await t.service.get('order_payment:10')).analysis_status).toBeNull();
  });

  it('H1 r2: lectura hecha y análisis corriendo: analysis_status pending', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ status: 'running', engine_path: null, verdict: null, completed_at: null }),
      readRow(),
    ]);
    expect(await t.service.get('order_payment:10')).toMatchObject({ status: 'read', analysis_status: 'pending', verdict: null });
  });

  it('H1 r2: análisis fallido con intentos por gastar sigue pending; agotado, failed', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow({ status: 'failed', attempts: 1, verdict: null, completed_at: new Date() }), readRow()]);
    expect((await t.service.get('order_payment:10')).analysis_status).toBe('pending');
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow({ status: 'failed', attempts: 3, verdict: null }), readRow()]);
    expect((await t.service.get('order_payment:10')).analysis_status).toBe('failed');
  });

  it('H1 r2: el veredicto de la lectura anterior no se muestra con la lectura nueva ni con su fecha', async () => {
    const t = build();
    const newRead = new Date(Date.now() - 3_000);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([readRow({ completed_at: newRead }), clsRow(), readRow()]);
    const out = await t.service.get('order_payment:10');
    expect(out).toMatchObject({ status: 'read', analysis_status: 'pending', verdict: null });
    expect(out.engine.classifier).toBeNull();
    expect(out.analyzed_at).toBe(newRead.toISOString());
  });

  it('H1 r2: análisis terminado de la lectura mostrada: analysis_status done', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow(), readRow()]);
    expect((await t.service.get('order_payment:10')).analysis_status).toBe('done');
  });

  it('H2 r2: «Consistente» sin aviso del banco se muestra como consistente solo con el pago', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ verdict: 'CONSISTENT', result: { comparison: [], notice_id: null } }),
      readRow(),
    ]);
    expect((await t.service.get('order_payment:10')).verdict?.label).toBe('Consistente con el pago, sin aviso del banco');
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      clsRow({ verdict: 'CONSISTENT', result: { comparison: [], notice_id: 77 } }),
      readRow(),
    ]);
    expect((await t.service.get('order_payment:10')).verdict?.label).toBe('Consistente');
  });

  it('H5 r1: lectura fallida con el archivo ya usado en otro pago: la alerta de reutilizado se muestra', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      readRow({ status: 'failed', attempts: 3, result: { reuse: { reused: true, reasons: ['same_image'], matches: [{ ref: 'order_payment:9', reason: 'same_image' }] } } }),
    ]);
    const out = await t.service.get('order_payment:10');
    expect(out).toMatchObject({ status: 'unread', receipt: null, reuse: { reused: true, matches: [{ ref: 'order_payment:9', reason: 'same_image' }] } });
  });

  it('H8 r1: pago que ya no está por validar: no se ofrece volver a analizar', async () => {
    const t = build();
    t.matching.isPendingValidation.mockResolvedValue(false);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([clsRow(), readRow()]);
    expect((await t.service.get('order_payment:10')).can_reanalyze).toBe(false);
  });

  it('multi-tenant y permisos de datos: solo consulta filas de ESE pago desde que se subió el comprobante', async () => {
    const t = build();
    await t.service.get('order_payment:10');
    expect(t.prisma.payment_ai_analyses.findMany.mock.calls[0][0].where).toEqual({
      source_type: 'order_payment',
      source_id: 10,
      kind: { in: ['receipt_read', 'classification'] },
      created_at: { gte: UPLOADED },
    });
  });

  it('una referencia no validable: 400 PAYVAL_INVALID_REF', async () => {
    const t = build();
    await expect(t.service.get('layaway_payment:1')).rejects.toMatchObject({ errorCode: 'PAYVAL_INVALID_REF' });
  });
});

describe('PaymentAiQueryService.reanalyze', () => {
  it('IA apagada: 409 PAYVAL_AI_DISABLED y no encola', async () => {
    const t = build({ ai_enabled: false });
    await expect(t.service.reanalyze('order_payment:10', true)).rejects.toMatchObject({ errorCode: 'PAYVAL_AI_DISABLED' });
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it.each([undefined, false])('sin confirmar (%s): PAYVAL_AI_CONFIRM_REQUIRED y no cobra', async (confirm) => {
    const t = build();
    await expect(t.service.reanalyze('order_payment:10', confirm as never)).rejects.toMatchObject({ errorCode: 'PAYVAL_AI_CONFIRM_REQUIRED' });
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('H8 r1: pago validado o cobrado: 409 PAYVAL_PAYMENT_NOT_PENDING, no cobra ni encola', async () => {
    const t = build();
    t.matching.isPendingValidation.mockResolvedValue(false);
    await expect(t.service.reanalyze('order_payment:10', true)).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_PENDING' });
    expect(t.pool.check).not.toHaveBeenCalled();
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('sin comprobante: 409 PAYVAL_AI_NO_RECEIPT', async () => {
    const t = build({}, { key: null });
    await expect(t.service.reanalyze('order_payment:10', true)).rejects.toMatchObject({ errorCode: 'PAYVAL_AI_NO_RECEIPT' });
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('sin saldo: responde no_balance y no encola', async () => {
    const t = build();
    t.pool.check.mockResolvedValue({ allowed: false });
    expect(await t.service.reanalyze('order_payment:10', true)).toEqual({ status: 'no_balance' });
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('confirmado: encola un trabajo manual con nonce, quién lo pidió y jobId sin «:»', async () => {
    const t = build();
    expect(await t.service.reanalyze('order_payment:10', true)).toEqual({ status: 'pending' });
    // H1 r2: la lectura pedida queda escrita antes de encolar, con la llave que tomará el trabajo.
    expect(t.prisma.payment_ai_analyses.create).toHaveBeenCalledWith({
      data: {
        store_id: STORE, kind: 'receipt_read', dedup_key: 'read:order_payment:10:manual:m0',
        source_type: 'order_payment', source_id: 10, status: 'pending', attempts: 0, manual: true, requested_by_user_id: 7,
      },
      select: { id: true },
    });
    expect(t.prisma.payment_ai_analyses.create.mock.invocationCallOrder[0]).toBeLessThan(t.queue.enqueue.mock.invocationCallOrder[0]);
    expect(t.queue.enqueue).toHaveBeenCalledWith(
      { kind: 'payment', store_id: STORE, organization_id: 1, ref: 'order_payment:10', manual: true, nonce: 'm0', requested_by: 7 },
      '100|pay|order_payment|10|manual|m0',
    );
  });
});

describe('PaymentAiQueryService.reanalyze (H1 r2)', () => {
  it('si no se pudo encolar, la fila pedida queda fallida (no «Pendiente» para siempre) y el error sube', async () => {
    const t = build();
    t.queue.enqueue.mockRejectedValue(new Error('redis down'));
    await expect(t.service.reanalyze('order_payment:10', true)).rejects.toThrow('redis down');
    expect(t.prisma.payment_ai_analyses.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: expect.objectContaining({ status: 'failed', attempts: 3, error_code: 'enqueue_failed' }),
    });
  });

  it('sin saldo no escribe la fila pedida', async () => {
    const t = build();
    t.pool.check.mockResolvedValue({ allowed: false });
    await t.service.reanalyze('order_payment:10', true);
    expect(t.prisma.payment_ai_analyses.create).not.toHaveBeenCalled();
  });
});

describe('PaymentAiQueryService.reanalyze (H5 r4): un solo pedido manual a la vez', () => {
  it('con una lectura manual en curso responde pending sin crear, encolar ni consultar el saldo', async () => {
    for (const status of ['pending', 'running']) {
      const t = build();
      t.prisma.payment_ai_analyses.findFirst.mockResolvedValue({ id: 41, status, updated_at: new Date() });
      expect(await t.service.reanalyze('order_payment:10', true)).toEqual({ status: 'pending' });
      expect(t.prisma.payment_ai_analyses.findFirst).toHaveBeenCalledWith({
        where: { source_type: 'order_payment', source_id: 10, kind: 'receipt_read', manual: true },
        orderBy: { id: 'desc' },
        select: { id: true, status: true, updated_at: true },
      });
      expect(t.prisma.payment_ai_analyses.create).not.toHaveBeenCalled();
      expect(t.queue.enqueue).not.toHaveBeenCalled();
      expect(t.pool.check).not.toHaveBeenCalled();
    }
  });

  it('la llave sale de la última lectura manual: terminada o abandonada, se pide otra nueva', async () => {
    for (const last of [
      { id: 41, status: 'done', updated_at: new Date() },
      { id: 41, status: 'pending', updated_at: new Date(Date.now() - 60 * 60 * 1000) },
    ]) {
      const t = build();
      t.prisma.payment_ai_analyses.findFirst.mockResolvedValue(last);
      expect(await t.service.reanalyze('order_payment:10', true)).toEqual({ status: 'pending' });
      expect(t.prisma.payment_ai_analyses.create.mock.calls[0][0].data.dedup_key).toBe('read:order_payment:10:manual:m41');
      expect(t.queue.enqueue.mock.calls[0][1]).toBe('100|pay|order_payment|10|manual|m41');
    }
  });

  it('dos pedidos simultáneos: el segundo choca en la llave única y responde pending sin encolar', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    expect(await t.service.reanalyze('order_payment:10', true)).toEqual({ status: 'pending' });
    expect(t.queue.enqueue).not.toHaveBeenCalled();
    expect(t.prisma.payment_ai_analyses.update).not.toHaveBeenCalled();
  });

  it('otro error al crear la fila sube tal cual', async () => {
    const t = build();
    t.prisma.payment_ai_analyses.create.mockRejectedValue(new Error('db down'));
    await expect(t.service.reanalyze('order_payment:10', true)).rejects.toThrow('db down');
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });
});

describe('PaymentAiQueryService.usage', () => {
  it('saldo del pool y consumo del mes de la tienda, sin tocar otras', async () => {
    const t = build();
    t.pool.check.mockResolvedValue({ allowed: false, blockedBy: { resets_at: '2026-12-10T00:00:00Z' }, message: 'IA en pausa', warning: null });
    t.prisma.payment_assistant_ai_usage.groupBy.mockResolvedValue([
      { kind: 'receipt_read', _count: { _all: 4 }, _sum: { tokens: 4800 } },
      { kind: 'analysis', _count: { _all: 3 }, _sum: { tokens: 900 } },
      { kind: 'notice_parse', _count: { _all: 1 }, _sum: { tokens: 400 } },
    ]);
    const out = await t.service.usage();
    expect(out).toMatchObject({
      enabled: true,
      balance: { allowed: false, level: 'ok', paused_until: '2026-12-10T00:00:00Z', message: 'IA en pausa', tier_label: 'Pro' },
      month: { receipt_reads: 4, analyses: 3, notice_parses: 1, tokens: 6100 },
    });
    expect(out.month.from).toMatch(/^\d{4}-\d{2}-01T05:00:00\.000Z$/);
    expect(t.pool.getStatus).toHaveBeenCalledWith(STORE);
    expect(t.pool.check).toHaveBeenCalledWith(STORE);
    const where = t.prisma.payment_assistant_ai_usage.groupBy.mock.calls[0][0].where;
    expect(where.created_at.gte).toBeInstanceOf(Date);
  });

  it('H9 r1: el mes empieza el 1.º a las 00:00 en la zona de la tienda', async () => {
    const t = build();
    t.prisma.store_settings.findFirst.mockResolvedValue({ settings: {}, stores: { timezone: 'America/Mexico_City' } });
    const out = await t.service.usage();
    expect(out.month.from).toMatch(/^\d{4}-\d{2}-01T06:00:00\.000Z$/);
  });

  it('apagado: enabled false y contadores en 0', async () => {
    const t = build({ ai_enabled: false });
    expect(await t.service.usage()).toMatchObject({ enabled: false, month: { receipt_reads: 0, analyses: 0, notice_parses: 0, tokens: 0 } });
  });
});

describe('T153/T154: nada queda «Pendiente» para siempre', () => {
  const MIN = 60_000;
  const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);
  const view = async (rows: unknown[], receipt: Record<string, unknown> = {}, pending = true) => {
    const t = build({}, receipt);
    t.matching.isPendingValidation.mockResolvedValue(pending);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue(rows);
    return t.service.get('order_payment:10');
  };
  const failedRead = (attempts: number, minutes: number) =>
    readRow({ status: 'failed', attempts, error_code: 'extraction_truncated', result: null, completed_at: ago(minutes), updated_at: ago(minutes) });

  it('falló y queda un reintento por llegar: «Reintentando»', async () => {
    expect(await view([failedRead(2, 1)])).toMatchObject({ status: 'pending', retrying: true, unread_reason: null });
    expect(await view([readRow({ status: 'running', attempts: 2, result: null })])).toMatchObject({ status: 'pending', retrying: true });
    expect(await view([readRow({ status: 'running', attempts: 1, result: null })])).toMatchObject({ status: 'pending', retrying: false });
  });

  it('falló con intentos por gastar pero nadie la va a retomar: no leído, con motivo y salida', async () => {
    expect(await view([failedRead(2, 30)])).toMatchObject({
      status: 'unread', retrying: false, can_reanalyze: true, unread_reason: 'la lectura quedó incompleta',
    });
  });

  it('falló en el último intento del trabajo: no dice «Reintentando» y se puede volver a analizar al instante', async () => {
    const cls = clsRow({
      status: 'failed', attempts: 1, engine_path: 'rules_only', verdict: null, completed_at: new Date(),
      result: { ...clsRow().result, no_retry: true },
    });
    expect(await view([cls, readRow({ attempts: 3 })])).toMatchObject({
      status: 'read', analysis_status: 'failed', retrying: false, can_reanalyze: true, rules_explanation: 'No coincide el valor.',
    });
    expect(await view([{ ...failedRead(1, 0), result: { no_retry: true } }])).toMatchObject({ status: 'unread', retrying: false });
  });

  it('cortada a mitad: se da por interrumpida; la automática espera al barrido, la manual no', async () => {
    const cut = (manual: boolean, minutes: number) => readRow({ status: 'running', manual, result: null, updated_at: ago(minutes) });
    expect((await view([cut(false, 15)])).status).toBe('pending');
    expect(await view([cut(false, 25)])).toMatchObject({ status: 'unread', unread_reason: 'la lectura se interrumpió' });
    expect(await view([cut(true, 15)])).toMatchObject({ status: 'unread', unread_reason: 'la lectura se interrumpió' });
  });

  it('un código desconocido nunca se muestra tal cual', async () => {
    const out = await view([readRow({ status: 'failed', attempts: 3, error_code: 'AI_PROVIDER_999', result: null })]);
    expect(out.unread_reason).toBe('el servicio de lectura no respondió bien');
  });

  it('sin lectura y sin nadie que la haga: comprobante viejo o pago ya resuelto', async () => {
    expect(await view([], { uploaded_at: ago(8 * 24 * 60) })).toMatchObject({ status: 'unread', can_reanalyze: true });
    expect(await view([], { uploaded_at: new Date() }, false)).toMatchObject({
      status: 'unread', can_reanalyze: false, unread_reason: 'el pago se resolvió antes de leerlo',
    });
  });

  it('un análisis guardado antes de T154 se explica con las reglas y palabras de hoy', async () => {
    const rows = [
      { field: 'amount', label: 'Valor', receipt: 1000, payment: 1000, notice: 1000, match: 'match' },
      { field: 'bank', label: 'Banco', receipt: 'Nequi', payment: 'Ana Ruiz', notice: 'bancolombia', match: 'diff' },
    ];
    const out = await view([
      clsRow({ verdict: 'CONSISTENT', explanation: 'Consistente: no coinciden banco; coinciden valor.', result: { comparison: rows, notice_id: 77 } }),
      readRow(),
    ]);
    expect(out.verdict?.explanation).toBe('Coincide el valor. Pagó desde Nequi.');
    expect(out.comparison[1]).toMatchObject({ match: 'unknown', note: 'Pagó desde Nequi. Escribe el nombre del banco en la cuenta' });
  });
});

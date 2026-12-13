import { RequestContextService } from '../../../../common/context/request-context.service';

jest.mock('../../../../prisma/services/store-prisma.service', () => ({ StorePrismaService: class {} }));
jest.mock('../services/payment-matching.service', () => ({ PaymentMatchingService: class {}, lastDigits: () => null }));
jest.mock('./payment-receipt-source.service', () => ({ PaymentReceiptSourceService: class {} }));
jest.mock('./payment-ai-queue.service', () => ({ PaymentAiQueueService: class {} }));
jest.mock('../../subscriptions/services/ai-pool.service', () => ({ AiPoolService: class {} }));

import { PAYMENT_AI_LIMITS } from '../payment-validation.types';
import { PaymentAiSweeperJob } from './payment-ai-sweeper.job';

// Relativo a hoy: el barrido solo lee comprobantes recientes (H6 r3).
const UPLOADED = new Date(Date.now() - 2 * 3600_000);
const payment = (id: number, type = 'order_payment') => ({
  ref: `${type}:${id}`, source_type: type, source_id: id, amount: 1, registered_at: new Date(), channel: null, customer_name: null, bank_account_id: null,
});
const row = (kind: string, id: number, over: Record<string, unknown> = {}) => ({
  kind, source_type: 'order_payment', source_id: id, notice_id: null, status: 'done', manual: false, created_at: new Date(Date.now() - 3600_000), updated_at: new Date(Date.now() - 3600_000), ...over,
});

function build(settings: Record<string, unknown> = {}) {
  const contexts: Array<number | undefined> = [];
  const raw: any = {
    payment_assistant_settings: { findMany: jest.fn().mockResolvedValue([{ store_id: 100 }, { store_id: 200 }]) },
    stores: {
      findMany: jest.fn(async ({ where }: any) =>
        [{ id: 100, organization_id: 1 }, { id: 200, organization_id: 2 }].filter((s) => where.id.in.includes(s.id)),
      ),
    },
  };
  const prisma: any = {
    withoutScope: () => raw,
    payment_ai_analyses: { findMany: jest.fn().mockResolvedValue([]) },
    bank_payment_notices: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const matching: any = {
    getSettings: jest.fn(async () => {
      contexts.push(RequestContextService.getStoreId());
      return { enabled: true, ai_enabled: true, ...settings };
    }),
    loadPendingPayments: jest.fn().mockResolvedValue([]),
    summarize: jest.fn().mockResolvedValue(new Map()),
  };
  const receipts: any = { loadMany: jest.fn().mockResolvedValue(new Map()) };
  const queue: any = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const pool: any = { check: jest.fn().mockResolvedValue({ allowed: true }) };
  return { job: new PaymentAiSweeperJob(prisma, matching, receipts, queue, pool), raw, prisma, matching, receipts, queue, pool, contexts };
}

const withReceipts = (t: ReturnType<typeof build>, payments: any[]) => {
  t.matching.loadPendingPayments.mockResolvedValue(payments);
  t.receipts.loadMany.mockResolvedValue(
    new Map(payments.map((p) => [p.ref, { source_type: p.source_type, source_id: p.source_id, key: `r/${p.source_id}.jpg`, uploaded_at: UPLOADED }])),
  );
};

describe('PaymentAiSweeperJob (H7)', () => {
  it('solo recorre tiendas con asistente e IA encendidos y cada una en su propio contexto', async () => {
    const t = build();
    await t.job.sweep();
    expect(t.raw.payment_assistant_settings.findMany).toHaveBeenCalledWith({
      where: { enabled: true, ai_enabled: true },
      select: { store_id: true },
    });
    expect(t.contexts).toEqual([100, 200]);
    expect(RequestContextService.getStoreId()).toBeUndefined();
  });

  it('interruptor apagado en la tienda: no encola nada', async () => {
    const t = build({ ai_enabled: false });
    withReceipts(t, [payment(10)]);
    expect(await t.job.sweep()).toBe(0);
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('pago con comprobante sin lectura: encola con jobId sin «:» y el contexto de la tienda', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10)]);
    await t.job.sweep();
    expect(t.queue.enqueue).toHaveBeenCalledWith(
      { kind: 'payment', store_id: 100, organization_id: 1, ref: 'order_payment:10' },
      `100|pay|order_payment|10|${UPLOADED.getTime()}|none`,
    );
    expect(t.queue.enqueue.mock.calls[0][1]).not.toContain(':');
  });

  it('un pago sin comprobante no se encola', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    t.matching.loadPendingPayments.mockResolvedValue([payment(10)]);
    t.receipts.loadMany.mockResolvedValue(new Map([['order_payment:10', { key: null, uploaded_at: null }]]));
    await t.job.sweep();
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('lectura ya hecha y analizada: no se encola; lectura fallida agotada tampoco', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10), payment(11)]);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      row('receipt_read', 10), row('classification', 10),
      row('receipt_read', 11, { status: 'failed' }),
    ]);
    await t.job.sweep();
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('aparece un aviso candidato distinto al analizado: encola un análisis nuevo con ese aviso en el jobId', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10)]);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([row('receipt_read', 10), row('classification', 10, { notice_id: null })]);
    t.matching.summarize.mockResolvedValue(new Map([['order_payment:10', { notice_id: 77 }]]));
    await t.job.sweep();
    expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
    expect(t.queue.enqueue.mock.calls[0][1]).toBe(`100|pay|order_payment|10|${UPLOADED.getTime()}|77`);
  });

  it('H8 r2: solo puntúa los pagos con lectura hecha y tope disponible', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10), payment(11), payment(12)]);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      row('receipt_read', 10), row('classification', 10),
      row('receipt_read', 12, { status: 'failed' }),
    ]);
    await t.job.sweep();
    expect(t.matching.summarize).toHaveBeenCalledTimes(1);
    expect(t.matching.summarize.mock.calls[0][0].map((p: any) => p.ref)).toEqual(['order_payment:10']);
    // El 11 (sin lectura) se encola igual, sin puntuarlo.
    expect(t.queue.enqueue.mock.calls.map((c: any[]) => c[0].ref)).toEqual(['order_payment:11']);
  });

  it('H8 r2: sin lecturas hechas no puntúa nada', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10)]);
    await t.job.sweep();
    expect(t.matching.summarize).not.toHaveBeenCalled();
    expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
  });

  it('respeta el tope de análisis automáticos por comprobante', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, [payment(10)]);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
      row('receipt_read', 10),
      ...[1, 2, 3].map((n) => row('classification', 10, { notice_id: n })),
    ]);
    t.matching.summarize.mockResolvedValue(new Map([['order_payment:10', { notice_id: 77 }]]));
    await t.job.sweep();
    expect(t.queue.enqueue).not.toHaveBeenCalled();
  });

  it('avisos unrecognized sin extracción y con el original vigente: se encolan; los ya intentados no', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    t.prisma.bank_payment_notices.findMany.mockResolvedValue([{ id: 5 }, { id: 6 }]);
    t.prisma.payment_ai_analyses.findMany.mockResolvedValue([{ notice_id: 6 }]);
    await t.job.sweep();
    const where = t.prisma.bank_payment_notices.findMany.mock.calls[0][0].where;
    // H7 r3: un aviso asignado ya no es candidato: no se gasta saldo en leerlo.
    expect(where).toMatchObject({ parse_status: 'unrecognized', status: { in: ['unassigned', 'untrusted'] } });
    expect(where.raw_expires_at.gt).toBeInstanceOf(Date);
    expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
    expect(t.queue.enqueue).toHaveBeenCalledWith(
      { kind: 'notice', store_id: 100, organization_id: 1, notice_id: 5 },
      '100|notice|5',
    );
  });

  it('H6 r1: más de room*3 avisos ya tratados delante no tapan a uno nuevo', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    const room = PAYMENT_AI_LIMITS.max_jobs_per_store_per_sweep;
    const handled = Array.from({ length: room * 3 + 5 }, (_, i) => i + 1);
    const fresh = handled.length + 1;
    const all = [...handled, fresh];
    t.prisma.bank_payment_notices.findMany.mockImplementation(async ({ where, take }: any) =>
      all.filter((id) => id > where.id.gt).slice(0, take).map((id) => ({ id })),
    );
    t.prisma.payment_ai_analyses.findMany.mockImplementation(async ({ where }: any) =>
      where.notice_id ? where.notice_id.in.filter((id: number) => id !== fresh).map((id: number) => ({ notice_id: id })) : [],
    );
    await t.job.sweep();
    expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
    expect(t.queue.enqueue).toHaveBeenCalledWith(
      { kind: 'notice', store_id: 100, organization_id: 1, notice_id: fresh },
      `100|notice|${fresh}`,
    );
    expect(t.prisma.bank_payment_notices.findMany.mock.calls[1][0].where.id).toEqual({ gt: room * 3 });
  });

  it('máximo de trabajos por tienda y por pasada', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    withReceipts(t, Array.from({ length: PAYMENT_AI_LIMITS.max_jobs_per_store_per_sweep + 10 }, (_, i) => payment(i + 1)));
    t.prisma.bank_payment_notices.findMany.mockResolvedValue([{ id: 5 }]);
    await t.job.sweep();
    expect(t.queue.enqueue).toHaveBeenCalledTimes(PAYMENT_AI_LIMITS.max_jobs_per_store_per_sweep);
    // Sin cupo, ni siquiera consulta avisos.
    expect(t.prisma.bank_payment_notices.findMany).not.toHaveBeenCalled();
  });

  it('un fallo en una tienda no frena a las demás', async () => {
    const t = build();
    t.matching.getSettings.mockRejectedValueOnce(new Error('boom'));
    await expect(t.job.sweep()).resolves.toBe(0);
    expect(t.matching.getSettings).toHaveBeenCalledTimes(2);
  });

  it('el cron no se solapa consigo mismo', async () => {
    const t = build();
    let release!: () => void;
    t.raw.payment_assistant_settings.findMany.mockReturnValue(new Promise((r) => { release = () => r([]); }));
    const first = t.job.handle();
    await t.job.handle();
    expect(t.raw.payment_assistant_settings.findMany).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  describe('H1 r3: lo que quedó sin saldo se reintenta cuando vuelve el saldo', () => {
    const NB_AT = new Date(Date.now() - 30 * 60_000);
    const setup = (rows: any[], allowed: boolean) => {
      const t = build();
      t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
      withReceipts(t, [payment(10)]);
      t.prisma.payment_ai_analyses.findMany.mockResolvedValue(rows);
      t.pool.check.mockResolvedValue({ allowed });
      return t;
    };

    it('lectura sin saldo y la tienda ya tiene saldo: se re-encola con un jobId nuevo', async () => {
      const t = setup([row('receipt_read', 10, { status: 'no_balance', updated_at: NB_AT })], true);
      await t.job.sweep();
      expect(t.pool.check).toHaveBeenCalledWith(100);
      expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
      expect(t.queue.enqueue.mock.calls[0][1]).toBe(`100|pay|order_payment|10|${UPLOADED.getTime()}|none|nb|${NB_AT.getTime()}`);
    });

    it('lectura sin saldo y la tienda sigue sin saldo: no se encola', async () => {
      const t = setup([row('receipt_read', 10, { status: 'no_balance', updated_at: NB_AT })], false);
      await t.job.sweep();
      expect(t.queue.enqueue).not.toHaveBeenCalled();
    });

    it('análisis sin saldo de una lectura hecha: se re-encola solo con saldo', async () => {
      const rows = [row('receipt_read', 10), row('classification', 10, { status: 'no_balance', updated_at: NB_AT })];
      const withBalance = setup(rows, true);
      await withBalance.job.sweep();
      expect(withBalance.queue.enqueue).toHaveBeenCalledTimes(1);
      const without = setup(rows, false);
      await without.job.sweep();
      expect(without.queue.enqueue).not.toHaveBeenCalled();
    });

    it('sin nada sin saldo no consulta el pool', async () => {
      const t = setup([row('receipt_read', 10), row('classification', 10)], true);
      await t.job.sweep();
      expect(t.pool.check).not.toHaveBeenCalled();
      expect(t.queue.enqueue).not.toHaveBeenCalled();
    });

    it('extracción de aviso sin saldo: se re-encola solo con saldo y con jobId nuevo', async () => {
      const t = build();
      t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
      t.prisma.bank_payment_notices.findMany.mockResolvedValue([{ id: 5 }]);
      t.prisma.payment_ai_analyses.findMany.mockResolvedValue([{ notice_id: 5, status: 'no_balance', updated_at: NB_AT }]);
      await t.job.sweep();
      expect(t.queue.enqueue).toHaveBeenCalledWith(
        { kind: 'notice', store_id: 100, organization_id: 1, notice_id: 5 },
        `100|notice|5|nb|${NB_AT.getTime()}`,
      );
      const none = build();
      none.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
      none.prisma.bank_payment_notices.findMany.mockResolvedValue([{ id: 5 }]);
      none.prisma.payment_ai_analyses.findMany.mockResolvedValue([{ notice_id: 5, status: 'no_balance', updated_at: NB_AT }]);
      none.pool.check.mockResolvedValue({ allowed: false });
      await none.job.sweep();
      expect(none.queue.enqueue).not.toHaveBeenCalled();
    });
  });

  it('H6 r3: un comprobante subido hace más de los días permitidos no se lee automáticamente', async () => {
    const t = build();
    t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
    const old = new Date(Date.now() - (PAYMENT_AI_LIMITS.auto_receipt_max_age_days + 1) * 24 * 3600_000);
    t.matching.loadPendingPayments.mockResolvedValue([payment(10), payment(11)]);
    t.receipts.loadMany.mockResolvedValue(
      new Map([
        ['order_payment:10', { source_type: 'order_payment', source_id: 10, key: 'r/10.jpg', uploaded_at: old }],
        ['order_payment:11', { source_type: 'order_payment', source_id: 11, key: 'r/11.jpg', uploaded_at: UPLOADED }],
      ]),
    );
    await t.job.sweep();
    expect(t.queue.enqueue.mock.calls.map((c: any[]) => c[0].ref)).toEqual(['order_payment:11']);
  });

  describe('lectura cortada (verificación independiente, B2)', () => {
    const setupWith = (status: string, minutesAgo: number, manual = false) => {
      const t = build();
      t.raw.payment_assistant_settings.findMany.mockResolvedValue([{ store_id: 100 }]);
      withReceipts(t, [payment(10)]);
      t.prisma.payment_ai_analyses.findMany.mockResolvedValue([
        row('receipt_read', 10, { status, manual, updated_at: new Date(Date.now() - minutesAgo * 60_000) }),
      ]);
      return t;
    };

    it('una lectura `running` abandonada se re-encola con un jobId nuevo', async () => {
      const t = setupWith('running', PAYMENT_AI_LIMITS.stale_claim_ms / 60_000 + 5);
      await t.job.sweep();
      expect(t.queue.enqueue).toHaveBeenCalledTimes(1);
      expect(t.queue.enqueue.mock.calls[0][1]).toMatch(/^100\|pay\|order_payment\|10\|\d+\|none\|stale\|\d+$/);
    });

    it('una lectura `running` reciente no se re-encola', async () => {
      const t = setupWith('running', 1);
      await t.job.sweep();
      expect(t.queue.enqueue).not.toHaveBeenCalled();
    });

    it('una lectura manual abandonada no la retoma el barrido', async () => {
      const t = setupWith('running', PAYMENT_AI_LIMITS.stale_claim_ms / 60_000 + 5, true);
      await t.job.sweep();
      expect(t.queue.enqueue).not.toHaveBeenCalled();
    });
  });
});

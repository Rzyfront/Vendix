import { Prisma } from '@prisma/client';
import { StorePlanActivationService } from './store-plan-activation.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

const D = (v: string | number) => new Prisma.Decimal(v);

function makePlan(over: Record<string, unknown> = {}) {
  return {
    id: 7,
    name: 'Pro',
    state: 'active',
    billing_cycle: 'monthly',
    currency: 'COP',
    base_price: D(100000),
    max_partner_margin_pct: null,
    ai_feature_flags: { a: true },
    ...over,
  };
}

function build(opts: {
  plan?: any;
  existingSub?: any;
  invoice?: any | null;
  openInvoices?: any[];
}) {
  const tx: any = {
    $queryRaw: jest
      .fn()
      .mockResolvedValue(opts.existingSub ? [{ id: opts.existingSub.id }] : []),
    store_subscriptions: {
      create: jest.fn().mockResolvedValue({ id: 55 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(opts.existingSub),
      findUnique: jest.fn().mockResolvedValue({
        id: opts.existingSub?.id ?? 55,
        metadata: opts.existingSub?.metadata ?? null,
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    subscription_invoices: {
      findMany: jest.fn().mockResolvedValue(opts.openInvoices ?? []),
      update: jest.fn().mockResolvedValue({}),
    },
    subscription_payments: {
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    partner_commissions: { updateMany: jest.fn().mockResolvedValue({}) },
    subscription_events: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma: any = {
    stores: { findUnique: jest.fn().mockResolvedValue({ id: 1 }) },
    subscription_plans: {
      findUnique: jest.fn().mockResolvedValue(opts.plan ?? makePlan()),
    },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
    store_subscriptions: {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: opts.existingSub?.id ?? 55, state: 'active' }),
    },
    subscription_invoices: {
      findUnique: jest.fn().mockResolvedValue({
        id: 900,
        invoice_number: 'SAAS-1',
        amount_paid: D(100000),
      }),
    },
    subscription_payments: {
      findFirst: jest.fn().mockResolvedValue({ id: 33, amount: D(100000) }),
    },
  };
  const billing: any = {
    computePricing: jest.fn().mockReturnValue({
      base_price: D(100000),
      margin_amount: D(0),
      effective_price: D(100000),
    }),
    issueInvoice: jest.fn().mockResolvedValue(
      opts.invoice === undefined
        ? {
            id: 900,
            invoice_number: 'SAAS-1',
            total: D(100000),
            period_end: new Date('2026-12-01'),
          }
        : opts.invoice,
    ),
  };
  const manual: any = {
    recordManualPayment: jest.fn().mockResolvedValue(undefined),
  };
  const state: any = {
    ensureOperational: jest.fn().mockResolvedValue({}),
    transitionInTx: jest.fn().mockResolvedValue({}),
  };
  const resolver: any = { invalidate: jest.fn().mockResolvedValue(undefined) };
  const events: any = { emit: jest.fn() };
  const svc = new StorePlanActivationService(
    prisma,
    billing,
    manual,
    state,
    resolver,
    events,
  );
  return { svc, tx, prisma, billing, manual, state, resolver, events };
}

describe('StorePlanActivationService', () => {
  it('creates pending_payment row for a store without subscription and records payment for the invoice total', async () => {
    const h = build({});
    const res = await h.svc.activatePlan(1, { plan_id: 7 }, 99);

    expect(h.tx.store_subscriptions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_id: 1,
          plan_id: 7,
          paid_plan_id: 7,
          state: 'pending_payment',
        }),
      }),
    );
    expect(h.billing.issueInvoice).toHaveBeenCalledWith(55, {
      fromPlanId: null,
      toPlanId: 7,
      changeKind: 'initial',
    });
    const [invoiceId, arg] = h.manual.recordManualPayment.mock.calls[0];
    expect(invoiceId).toBe(900);
    expect(arg.amount.toFixed(2)).toBe('100000.00');
    expect(arg.recordedByUserId).toBe(99);
    expect(arg.planId).toBe(7);
    expect(arg.extraMetadata.source).toBe('superadmin_activation');
    expect(h.state.ensureOperational).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      store_id: 1,
      subscription_id: 55,
      invoice_id: 900,
      payment_id: 33,
      amount_paid: '100000.00',
      state: 'active',
    });
  });

  it('cancelled subscription with a different plan: updates plan, voids issued invoices, uses explicit amount', async () => {
    const h = build({
      existingSub: {
        id: 12,
        plan_id: 3,
        state: 'cancelled',
        partner_override: null,
      },
      openInvoices: [{ id: 801, metadata: null }],
    });
    await h.svc.activatePlan(
      1,
      {
        plan_id: 7,
        amount: '50000',
        payment_method: 'consignacion',
        accept_partial_payment: true,
        notes: 'Acuerdo de pago parcial',
      },
      99,
    );

    expect(h.tx.store_subscriptions.create).not.toHaveBeenCalled();
    expect(h.tx.subscription_invoices.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 801 },
        data: expect.objectContaining({
          state: 'void',
          metadata: expect.objectContaining({
            void_reason: 'superadmin_plan_activation',
          }),
        }),
      }),
    );
    const upd = h.tx.store_subscriptions.update.mock.calls[0][0];
    expect(upd.data).toMatchObject({
      plan_id: 7,
      paid_plan_id: 7,
      pending_plan_id: null,
      scheduled_plan_id: null,
    });
    expect(upd.data.state).toBeUndefined();
    expect(h.billing.issueInvoice).toHaveBeenCalledWith(12, {
      fromPlanId: 3,
      toPlanId: 7,
      changeKind: 'resubscribe',
    });
    const arg = h.manual.recordManualPayment.mock.calls[0][1];
    expect(arg.amount.toFixed(2)).toBe('50000.00');
    expect(arg.extraMetadata.payment_method).toBe('consignacion');
  });

  it('free plan: no invoice -> ensureOperational, no manual payment', async () => {
    const h = build({ invoice: null, plan: makePlan({ base_price: D(0) }) });
    const res = await h.svc.activatePlan(1, { plan_id: 7 }, 99);

    expect(h.manual.recordManualPayment).not.toHaveBeenCalled();
    expect(h.state.ensureOperational).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        reason: 'superadmin_plan_activation',
        triggeredByUserId: 99,
        giftFirst: true,
        planId: 7,
      }),
    );
    expect(res.invoice_id).toBeNull();
    expect(res.payment_id).toBeNull();
    expect(res.amount_paid).toBeNull();
  });

  it('trial subscription: transitions to pending_payment and converts', async () => {
    const h = build({
      existingSub: {
        id: 12,
        plan_id: 3,
        state: 'trial',
        partner_override: null,
      },
    });
    await h.svc.activatePlan(1, { plan_id: 7, paid_at: '2026-10-05' }, 99);

    expect(h.state.transitionInTx).toHaveBeenCalledWith(
      h.tx,
      1,
      'pending_payment',
      expect.objectContaining({ reason: 'superadmin_plan_activation' }),
    );
    const upd = h.tx.store_subscriptions.update.mock.calls[0][0];
    expect(upd.data.trial_ends_at).toBeNull();
    expect(h.billing.issueInvoice).toHaveBeenCalledWith(
      12,
      expect.objectContaining({ changeKind: 'trial_conversion' }),
    );
    const paidAt: Date = h.manual.recordManualPayment.mock.calls[0][1].paidAt;
    expect(paidAt.toISOString()).toBe('2026-10-05T12:00:00.000Z');
  });

  it('drops a kept trial conversion snapshot inside the activation transaction (release review P1-2)', async () => {
    const h = build({
      existingSub: {
        id: 12,
        plan_id: 3,
        state: 'pending_payment',
        partner_override: null,
        metadata: { keep: 1, trial_conversion_snapshot: { plan_id: 1 } },
      },
    });
    await h.svc.activatePlan(1, { plan_id: 7 }, 99);

    const updates = h.tx.store_subscriptions.update.mock.calls.map(
      (c: any[]) => c[0],
    );
    expect(updates[0].data.pending_change_kind).toBeNull();
    expect(updates).toContainEqual({
      where: { id: 12 },
      data: { metadata: { keep: 1 } },
    });
  });

  it('non-trial subscription does not call transitionInTx', async () => {
    const h = build({
      existingSub: {
        id: 12,
        plan_id: 3,
        state: 'cancelled',
        partner_override: null,
      },
    });
    await h.svc.activatePlan(1, { plan_id: 7 }, 99);
    expect(h.state.transitionInTx).not.toHaveBeenCalled();
  });

  it('rejects an inactive plan with PLAN_001', async () => {
    const h = build({ plan: makePlan({ state: 'inactive' }) });
    let err: any;
    try {
      await h.svc.activatePlan(1, { plan_id: 7 }, 99);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getResponse()).toMatchObject({ error_code: 'PLAN_001' });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('existing subscription: updates currency to the plan currency', async () => {
    const h = build({
      plan: makePlan({ currency: 'USD' }),
      existingSub: {
        id: 12,
        plan_id: 3,
        state: 'cancelled',
        currency: 'COP',
        partner_override: null,
      },
    });
    await h.svc.activatePlan(1, { plan_id: 7 }, 99);
    const upd = h.tx.store_subscriptions.update.mock.calls[0][0];
    expect(upd.data.currency).toBe('USD');
  });

  it('recordManualPayment failure after plan assignment: explains partial state with SUBSCRIPTION_INTERNAL_ERROR', async () => {
    const h = build({});
    h.manual.recordManualPayment.mockRejectedValue(new Error('boom'));
    let err: any;
    try {
      await h.svc.activatePlan(1, { plan_id: 7 }, 99);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    const res = err.getResponse();
    expect(res.error_code).toBe('SUBSCRIPTION_INTERNAL_ERROR');
    expect(res.message).toContain('Reintenta');
  });

  it('recordManualPayment rejecting with SUBSCRIPTION_010: duplicate-request message, not retry advice', async () => {
    const h = build({});
    h.manual.recordManualPayment.mockRejectedValue(
      new VendixHttpException(ErrorCodes.SUBSCRIPTION_010, 'Invoice already paid'),
    );
    let err: any;
    try {
      await h.svc.activatePlan(1, { plan_id: 7 }, 99);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(VendixHttpException);
    const res = err.getResponse();
    expect(res.error_code).toBe('SUBSCRIPTION_010');
    expect(res.message).toContain('solicitud duplicada');
    expect(res.message).not.toContain('Reintenta');
  });

  describe('start date and partial payment', () => {
    const daysAgo = (n: number) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Bogota',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(Date.now() - n * 24 * 60 * 60 * 1000));

    it('starts_at anchors current_period_start at noon UTC and end = +cycle', async () => {
      const h = build({
        existingSub: {
          id: 12,
          plan_id: 3,
          state: 'cancelled',
          partner_override: null,
        },
      });
      const day = daysAgo(5);
      await h.svc.activatePlan(1, { plan_id: 7, starts_at: day }, 99);
      const upd = h.tx.store_subscriptions.update.mock.calls[0][0];
      const start = new Date(`${day}T12:00:00Z`);
      expect(upd.data.current_period_start.toISOString()).toBe(
        start.toISOString(),
      );
      expect(upd.data.current_period_end.getTime()).toBe(
        start.getTime() + 30 * 24 * 60 * 60 * 1000,
      );
      expect(upd.data.next_billing_at.getTime()).toBe(
        upd.data.current_period_end.getTime(),
      );
      const arg = h.manual.recordManualPayment.mock.calls[0][1];
      expect(arg.periodStart.toISOString()).toBe(start.toISOString());
    });

    it('starts_at out of range: rejects and never opens the transaction', async () => {
      const h = build({});
      let err: any;
      try {
        await h.svc.activatePlan(
          1,
          { plan_id: 7, starts_at: daysAgo(60) },
          99,
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getResponse()).toMatchObject({
        error_code: 'SUBSCRIPTION_ACTIVATION_START_RANGE',
      });
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
      expect(h.tx.store_subscriptions.update).not.toHaveBeenCalled();
    });

    it('underpayment without flag: rejects and writes nothing', async () => {
      const h = build({
        existingSub: {
          id: 12,
          plan_id: 3,
          state: 'cancelled',
          partner_override: null,
        },
      });
      let err: any;
      try {
        await h.svc.activatePlan(1, { plan_id: 7, amount: '50000' }, 99);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getResponse()).toMatchObject({
        error_code: 'SUBSCRIPTION_ACTIVATION_UNDERPAYMENT',
      });
      expect(h.tx.store_subscriptions.update).not.toHaveBeenCalled();
      expect(h.tx.store_subscriptions.create).not.toHaveBeenCalled();
      expect(h.tx.subscription_invoices.update).not.toHaveBeenCalled();
      expect(h.billing.issueInvoice).not.toHaveBeenCalled();
      expect(h.manual.recordManualPayment).not.toHaveBeenCalled();
    });

    it('underpayment without subscription row: rejects before create', async () => {
      const h = build({});
      await expect(
        h.svc.activatePlan(1, { plan_id: 7, amount: '1' }, 99),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(h.tx.store_subscriptions.create).not.toHaveBeenCalled();
    });

    it('underpayment with flag and notes: records partial_payment metadata', async () => {
      const h = build({});
      const res = await h.svc.activatePlan(
        1,
        {
          plan_id: 7,
          amount: '60000',
          accept_partial_payment: true,
          notes: 'Pagará el resto el viernes',
        },
        99,
      );
      const arg = h.manual.recordManualPayment.mock.calls[0][1];
      expect(arg.extraMetadata.partial_payment).toBe(true);
      expect(arg.extraMetadata.shortfall).toBe('40000.00');
      expect(arg.extraMetadata.invoice_total_expected).toBe('100000.00');
      expect(res.invoice_total).toBe('100000.00');
    });

    it('underpayment with flag but no notes: rejects', async () => {
      const h = build({});
      let err: any;
      try {
        await h.svc.activatePlan(
          1,
          {
            plan_id: 7,
            amount: '60000',
            accept_partial_payment: true,
            notes: '   ',
          },
          99,
        );
      } catch (e) {
        err = e;
      }
      expect(err.getResponse()).toMatchObject({
        error_code: 'SUBSCRIPTION_ACTIVATION_UNDERPAYMENT',
      });
      expect(h.manual.recordManualPayment).not.toHaveBeenCalled();
    });

    it('body {plan_id} only: no partial metadata, response carries period fields', async () => {
      const h = build({});
      const res = await h.svc.activatePlan(1, { plan_id: 7 }, 99);
      const arg = h.manual.recordManualPayment.mock.calls[0][1];
      expect(arg.extraMetadata.partial_payment).toBeUndefined();
      expect(arg.periodStart).toBeUndefined();
      expect(res).toHaveProperty('period_start');
      expect(res).toHaveProperty('period_end');
    });
  });
});

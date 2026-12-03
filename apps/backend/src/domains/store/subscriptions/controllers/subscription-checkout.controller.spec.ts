import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { SubscriptionCheckoutController } from './subscription-checkout.controller';
import { DEFAULT_TERMS_TEXT } from '../../../superadmin/subscriptions/utils/plan-terms.util';

describe('SubscriptionCheckoutController', () => {
  let controller: SubscriptionCheckoutController;
  let prismaMock: any;

  beforeEach(() => {
    prismaMock = {
      subscription_plans: {
        findUnique: jest.fn(),
      },
    };

    controller = new SubscriptionCheckoutController(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any, // billingProfile
      {} as any,
      prismaMock,
      {} as any,
      {} as any, // terms
      {} as any, // freshPurchase
    );
  });

  async function deriveChangeKind(
    currentCycle: string,
    currentPrice: string,
    targetCycle: string,
    targetPrice: string,
  ): Promise<string> {
    prismaMock.subscription_plans.findUnique.mockImplementation(
      async ({ where }: any) => {
        if (where.id === 1) {
          return {
            base_price: new Prisma.Decimal(currentPrice),
            billing_cycle: currentCycle,
          };
        }
        return {
          base_price: new Prisma.Decimal(targetPrice),
          billing_cycle: targetCycle,
        };
      },
    );

    return (controller as any).deriveChangeKind(
      {
        state: 'active',
        plan_id: 1,
        paid_plan_id: 1,
      },
      2,
    );
  }

  it.each<[string, string]>([
    ['monthly', '200000'],
    ['quarterly', '600000'],
    ['semiannual', '1200000'],
    ['annual', '2400000'],
    ['yearly', '2400000'],
    ['lifetime', '240000000'],
  ])(
    'classifies %s to a lower monthly-equivalent target as downgrade',
    async (sourceCycle, sourcePrice) => {
      await expect(
        deriveChangeKind(sourceCycle, sourcePrice, 'monthly', '119000'),
      ).resolves.toBe('downgrade');
    },
  );

  it('classifies raw-more-expensive quarterly target by monthly equivalent', async () => {
    await expect(
      deriveChangeKind('monthly', '150000', 'quarterly', '300000'),
    ).resolves.toBe('downgrade');
  });

  it('classifies cross-cycle target with higher monthly equivalent as upgrade', async () => {
    await expect(
      deriveChangeKind('monthly', '100000', 'semiannual', '900000'),
    ).resolves.toBe('upgrade');
  });
});

// ---------------------------------------------------------------------------
// commit() — reactivation goes through the single seam
// (`SubscriptionStateService.ensureOperational`).
//
// Both free-plan activation paths used to hand-roll
// `transition(storeId, 'active', ...)`, each with its own idea of which source
// states deserved a promotion. That is what produced HTTP 200 responses on
// stores that stayed degraded. These tests pin the contract: a successful
// commit ALWAYS routes the store through the seam.
// ---------------------------------------------------------------------------

const STORE_ID = 1;
const SUB_ID = 7;
const PLAN_ID = 2;

interface Harness {
  controller: SubscriptionCheckoutController;
  ensureOperational: jest.Mock;
  transition: jest.Mock;
  applyResubscribe: jest.Mock;
  apply: jest.Mock;
  issueInvoice: jest.Mock;
  applyCoupon: jest.Mock;
  subUpdate: jest.Mock;
  prisma: any;
  terms: { assertAndRecordAcceptance: jest.Mock };
}

function buildHarness(opts: {
  subState: string;
  /** `null` = free plan re-subscribe (no charge to wait for). */
  invoice?: { id: number } | null;
  previewKind?: string;
  couponValid?: boolean;
  /** In-window trial converting to a paid plan (RNC-15). */
  trialToPaid?: boolean;
  pendingKind?: string;
  pendingRevertState?: string;
}): Harness {
  const sub = {
    id: SUB_ID,
    store_id: STORE_ID,
    state: opts.subState,
    plan_id: 3,
    paid_plan_id: 3,
    trial_ends_at: null as Date | null,
    metadata: null as any,
    partner_override_id: null,
    ...(opts.trialToPaid
      ? {
          plan_id: 1,
          paid_plan_id: null,
          trial_ends_at: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
          effective_price: new Prisma.Decimal(0),
          vendix_base_price: new Prisma.Decimal(0),
          partner_margin_amount: new Prisma.Decimal(0),
          current_period_start: new Date('2026-12-01T00:00:00Z'),
          current_period_end: new Date('2026-12-15T00:00:00Z'),
          next_billing_at: new Date('2026-12-15T00:00:00Z'),
          resolved_features: { ai: { limit: 5 } },
          pending_plan_id: opts.pendingKind ? PLAN_ID : null,
          pending_change_kind: opts.pendingKind ?? null,
          pending_change_invoice_id: opts.pendingKind ? 55 : null,
          pending_revert_state: opts.pendingRevertState ?? null,
        }
      : {}),
  };

  const subUpdate = jest.fn().mockResolvedValue(sub);
  const prisma: any = {
    store_subscriptions: {
      findUnique: jest.fn().mockResolvedValue(sub),
      update: subUpdate,
    },
    subscription_plans: {
      findUnique: jest.fn().mockResolvedValue({
        id: PLAN_ID,
        base_price: new Prisma.Decimal(0),
        max_partner_margin_pct: null,
        is_free: true,
      }),
    },
    subscription_invoices: {
      findUnique: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    },
    users: {
      findUnique: jest.fn().mockResolvedValue({ email: 'owner@store.com' }),
    },
  };

  const ensureOperational = jest
    .fn()
    .mockResolvedValue({ finalState: 'active', path: ['active'] });
  const transition = jest.fn().mockResolvedValue(sub);
  const applyResubscribe = jest
    .fn()
    .mockResolvedValue({ id: SUB_ID, metadata: null });
  const apply = jest.fn().mockResolvedValue({ id: SUB_ID, state: 'active' });
  const issueInvoice = jest.fn().mockResolvedValue(opts.invoice ?? null);
  const applyCoupon = jest.fn().mockResolvedValue(undefined);

  const proration: any = {
    applyResubscribe,
    apply,
    preview: jest
      .fn()
      .mockResolvedValue({ kind: opts.previewKind ?? 'downgrade' }),
  };
  const billing: any = {
    issueInvoice,
    computePricing: jest
      .fn()
      .mockReturnValue({
        effective_price: new Prisma.Decimal(opts.trialToPaid ? 100 : 0),
      }),
  };
  const payment: any = {
    prepareWidgetCharge: jest.fn().mockResolvedValue({ widget: {} }),
  };
  const resolver: any = { invalidate: jest.fn().mockResolvedValue(undefined) };
  const promotional: any = {
    validateCoupon: jest
      .fn()
      .mockResolvedValue({ valid: opts.couponValid !== false }),
    applyCoupon,
  };
  const platformGw: any = {
    getActiveCredentials: jest.fn().mockResolvedValue({ id: 1 }),
  };
  const responseService: any = {
    success: (data: unknown, message: string) => ({ data, message }),
  };

  // These cases exercise the reactivation seam, not fiscal capture. A stub that
  // captures nothing keeps `commit` on its business path; the guard itself is
  // covered in subscription-billing-profile.service.spec.ts.
  const billingProfile: any = {
    ensureCaptured: jest.fn().mockResolvedValue(undefined),
  };

  // PR A planes — the terms gate passes (its own spec covers the rules).
  const terms: any = {
    assertAndRecordAcceptance: jest.fn().mockResolvedValue(null),
  };

  const controller = new SubscriptionCheckoutController(
    proration,
    billing,
    payment,
    resolver,
    { transition, ensureOperational } as any,
    promotional,
    billingProfile,
    platformGw,
    prisma,
    responseService,
    terms,
    {} as any, // freshPurchase
  );

  return {
    controller,
    terms,
    ensureOperational,
    transition,
    applyResubscribe,
    apply,
    issueInvoice,
    applyCoupon,
    subUpdate,
    prisma,
  };
}

describe('SubscriptionCheckoutController.commit — reactivation seam', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ user_id: 9 } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Call-site 1 — Path D, free-plan re-subscribe from a terminal state.
  // -------------------------------------------------------------------------
  describe('Path D — re-subscribe from a terminal state (free plan)', () => {
    it.each([['cancelled'], ['expired'], ['no_plan']])(
      'a successful %s re-subscribe ends operational via the seam',
      async (state) => {
        const h = buildHarness({ subState: state, invoice: null });

        const res: any = await h.controller.commit({
          planId: PLAN_ID,
        } as any);

        expect(h.ensureOperational).toHaveBeenCalledTimes(1);
        const [storeId, ctx] = h.ensureOperational.mock.calls[0];
        expect(storeId).toBe(STORE_ID);
        expect(ctx.reason).toBe('re_subscribe_free_plan');
        expect(ctx.triggeredByUserId).toBe(9);
        expect(ctx.planId).toBe(PLAN_ID);
        expect(ctx.payload.previous_state).toBe(state);
        expect(res.message).toBe('Re-subscription activated (free plan)');
      },
    );

    it('leaves the pending_payment parking hop to transition() (not the seam)', async () => {
      const h = buildHarness({ subState: 'cancelled', invoice: null });

      await h.controller.commit({ planId: PLAN_ID } as any);

      // The seam owns reactivation only. Parking a re-subscribe in
      // pending_payment while the widget is open is a different transition and
      // still belongs to transition().
      expect(h.transition).toHaveBeenCalledTimes(1);
      expect(h.transition.mock.calls[0][1]).toBe('pending_payment');
    });

    it('does NOT report success when the seam refuses to leave it operational', async () => {
      const h = buildHarness({ subState: 'cancelled', invoice: null });
      h.ensureOperational.mockRejectedValueOnce(
        new Error('Reactivation did not leave store 1 operational'),
      );

      await expect(
        h.controller.commit({ planId: PLAN_ID } as any),
      ).rejects.toThrow(/did not leave store 1 operational/);
    });
  });

  // -------------------------------------------------------------------------
  // PR A planes — plan terms gate.
  // -------------------------------------------------------------------------
  describe('plan terms', () => {
    it('passes who and which version to the terms gate', async () => {
      const h = buildHarness({ subState: 'cancelled', invoice: null });

      await h.controller.commit({
        planId: PLAN_ID,
        terms_accepted: true,
        terms_version: 3,
      } as any);

      expect(h.terms.assertAndRecordAcceptance).toHaveBeenCalledWith({
        planId: PLAN_ID,
        storeId: STORE_ID,
        organizationId: null,
        userId: 9,
        accepted: true,
        version: 3,
      });
    });

    it('a refused terms gate stops the commit before any change', async () => {
      const h = buildHarness({ subState: 'cancelled', invoice: null });
      h.terms.assertAndRecordAcceptance.mockRejectedValueOnce(
        new Error('Debes aceptar los términos y condiciones del plan'),
      );

      await expect(
        h.controller.commit({ planId: PLAN_ID } as any),
      ).rejects.toThrow(/términos y condiciones/);
      expect(h.transition).not.toHaveBeenCalled();
      expect(h.ensureOperational).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Call-site 2 — free-plan commit on a degraded store (S3.6).
  // -------------------------------------------------------------------------
  describe('S3.6 — free-plan commit on a degraded store', () => {
    it.each([['grace_soft'], ['grace_hard'], ['suspended'], ['blocked']])(
      'unblocks a %s store through the seam',
      async (state) => {
        const h = buildHarness({ subState: state });

        const res: any = await h.controller.commit({
          planId: PLAN_ID,
        } as any);

        expect(h.apply).toHaveBeenCalledWith(SUB_ID, PLAN_ID);
        expect(h.ensureOperational).toHaveBeenCalledTimes(1);
        const [storeId, ctx] = h.ensureOperational.mock.calls[0];
        expect(storeId).toBe(STORE_ID);
        expect(ctx.reason).toBe('free_plan_reactivation');
        expect(ctx.planId).toBe(PLAN_ID);
        expect(ctx.payload.previous_state).toBe(state);
        expect(res.message).toBe('Checkout committed (free plan)');
      },
    );

    it('still reaches the seam when a coupon is present', async () => {
      // Regression: the old guard skipped the promotion whenever a coupon was
      // supplied and delegated the unblock to safeApplyCoupon(), which
      // swallows its own errors — so a failed coupon returned 200 on a store
      // that was still suspended.
      const h = buildHarness({ subState: 'suspended' });
      h.applyCoupon.mockRejectedValueOnce(new Error('promo expired'));
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      await h.controller.commit({
        planId: PLAN_ID,
        coupon_code: 'PROMO10',
      } as any);

      expect(h.ensureOperational).toHaveBeenCalledTimes(1);
      expect(h.applyCoupon).toHaveBeenCalled();
    });

    it.each([['active'], ['trial']])(
      'already-operational %s store: still delegates, seam decides it is a no-op',
      async (state) => {
        // trial rows only reach this branch once the trial window has lapsed
        // (an in-window trial takes the trial_plan_swap path instead).
        const h = buildHarness({ subState: state });

        await h.controller.commit({ planId: PLAN_ID } as any);

        // No local state test remains, so the call is made; idempotency is the
        // seam's contract (verified in subscription-state.service.spec.ts).
        expect(h.ensureOperational).toHaveBeenCalledTimes(1);
      },
    );
  });

  // -------------------------------------------------------------------------
  // payDue() — direct payment for unpaid issued/overdue invoices.
  // -------------------------------------------------------------------------
  describe('payDue()', () => {
    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: STORE_ID,
        user_id: 9,
      } as any);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('prepares payment widget for active subscription with due invoice and leaves state unchanged', async () => {
      const h = buildHarness({ subState: 'active' });
      const invoice = {
        id: 19,
        store_subscription_id: SUB_ID,
        state: 'issued',
        total: new Prisma.Decimal(69900),
        currency: 'COP',
        due_at: new Date('2026-08-27'),
        period_start: new Date('2026-08-20'),
        period_end: new Date('2026-09-19'),
      };

      (h.controller as any).prisma.subscription_invoices.findFirst = jest
        .fn()
        .mockResolvedValue(invoice);
      (h.controller as any).payment.prepareWidgetCharge = jest.fn().mockResolvedValue({
        widget: {
          public_key: 'pub_test',
          currency: 'COP',
          amount_in_cents: 6990000,
          reference: 'ref_123',
        },
      });

      const res: any = await h.controller.payDue({});

      expect(res.data.invoice.id).toBe(19);
      expect(res.data.invoice.total).toBe('69900');
      expect(res.data.widget.reference).toBe('ref_123');
      expect(h.transition).not.toHaveBeenCalled();
      expect(h.subUpdate).not.toHaveBeenCalled();
    });

    it('resolves explicit invoiceId and verifies subscription ownership', async () => {
      const h = buildHarness({ subState: 'active' });
      const invoice = {
        id: 25,
        store_subscription_id: SUB_ID,
        state: 'issued',
        total: new Prisma.Decimal(120000),
        currency: 'COP',
        due_at: new Date('2026-08-30'),
        period_start: null,
        period_end: null,
      };

      const findFirstMock = jest.fn().mockResolvedValue(invoice);
      (h.controller as any).prisma.subscription_invoices.findFirst = findFirstMock;
      (h.controller as any).payment.prepareWidgetCharge = jest.fn().mockResolvedValue({
        widget: { public_key: 'pub_test' },
      });

      const res: any = await h.controller.payDue({ invoiceId: 25 });

      expect(findFirstMock).toHaveBeenCalledWith({
        where: { id: 25, store_subscription_id: SUB_ID },
      });
      expect(res.data.invoice.id).toBe(25);
    });

    it('throws SUBSCRIPTION_001 if invoice does not belong to subscription', async () => {
      const h = buildHarness({ subState: 'active' });
      (h.controller as any).prisma.subscription_invoices.findFirst = jest
        .fn()
        .mockResolvedValue(null);

      await expect(h.controller.payDue({ invoiceId: 999 })).rejects.toThrow();
    });

    it('throws DUNNING_001 if no payable invoice exists', async () => {
      const h = buildHarness({ subState: 'active' });
      (h.controller as any).prisma.subscription_invoices.findFirst = jest
        .fn()
        .mockResolvedValue(null);

      await expect(h.controller.payDue({})).rejects.toThrow();
    });

    it('throws SUBSCRIPTION_010 if invoice is already paid', async () => {
      const h = buildHarness({ subState: 'active' });
      (h.controller as any).prisma.subscription_invoices.findFirst = jest
        .fn()
        .mockResolvedValue({
          id: 19,
          store_subscription_id: SUB_ID,
          state: 'paid',
          total: new Prisma.Decimal(69900),
        });

      await expect(h.controller.payDue({ invoiceId: 19 })).rejects.toThrow();
    });
  });
});

describe('SubscriptionCheckoutController — trial conversion snapshot (S7)', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ user_id: 9 } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('stores the original trial snapshot in metadata (keeping the coupon) before applyResubscribe', async () => {
    const h = buildHarness({
      subState: 'trial',
      trialToPaid: true,
      invoice: { id: 55 },
    });
    const order: string[] = [];
    h.applyResubscribe.mockImplementation(async () => {
      order.push('applyResubscribe');
      return { id: SUB_ID, metadata: null };
    });

    const res: any = await h.controller.commit({
      planId: PLAN_ID,
      no_refund_acknowledged: true,
      coupon_code: 'PROMO10',
    } as any);

    expect(res.data.mode).toBe('trial_to_paid');
    const metaWrite = h.subUpdate.mock.calls.find(
      ([arg]: any[]) => arg?.data?.metadata,
    );
    const meta = metaWrite[0].data.metadata;
    expect(meta.pending_coupon_code).toBe('PROMO10');
    expect(meta.trial_conversion_snapshot).toMatchObject({
      plan_id: 1,
      effective_price: '0',
      trial_ends_at: expect.any(String),
      current_period_end: '2026-12-15T00:00:00.000Z',
      resolved_features: { ai: { limit: 5 } },
    });
  });

  it('cancelPendingChange restores the trial snapshot for a trial_conversion', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'trial_conversion',
      pendingRevertState: 'trial',
    });
    const tx: any = {
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          id: SUB_ID,
          metadata: {
            trial_conversion_snapshot: {
              plan_id: 1,
              effective_price: '0',
              vendix_base_price: '0',
              partner_margin_amount: '0',
              current_period_start: '2026-12-01T00:00:00.000Z',
              current_period_end: '2026-12-15T00:00:00.000Z',
              next_billing_at: '2026-12-15T00:00:00.000Z',
              trial_ends_at: '2026-12-15T00:00:00.000Z',
              resolved_features: { ai: { limit: 5 } },
            },
          },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    h.prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    (h.controller as any).voidPendingChange = jest.fn();
    (h.controller as any).stateService.transitionInTx = jest
      .fn()
      .mockResolvedValue(undefined);

    const res: any = await h.controller.cancelPendingChange();

    expect(res.data.reverted_to_state).toBe('trial');
    const restore = tx.store_subscriptions.update.mock.calls[0][0];
    expect(restore.data.plan_id).toBe(1);
    expect(restore.data.trial_ends_at).toEqual(
      new Date('2026-12-15T00:00:00.000Z'),
    );
    expect(restore.data.metadata).toEqual({});
  });

  it('cancelPendingChange leaves plan fields alone for a non trial_conversion revert', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'upgrade',
      pendingRevertState: 'active',
    });
    const tx: any = {
      store_subscriptions: { findUnique: jest.fn(), update: jest.fn() },
    };
    h.prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    (h.controller as any).voidPendingChange = jest.fn();
    (h.controller as any).stateService.transitionInTx = jest
      .fn()
      .mockResolvedValue(undefined);

    const res: any = await h.controller.cancelPendingChange();

    expect(res.data.reverted_to_state).toBe('active');
    expect(tx.store_subscriptions.findUnique).not.toHaveBeenCalled();
    expect(tx.store_subscriptions.update).not.toHaveBeenCalled();
  });
});

describe('SubscriptionCheckoutController — retrying a trial conversion (P1)', () => {
  const SNAPSHOT = {
    plan_id: 1,
    effective_price: '0',
    vendix_base_price: '0',
    partner_margin_amount: '0',
    current_period_start: '2026-12-01T00:00:00.000Z',
    current_period_end: '2026-12-15T00:00:00.000Z',
    next_billing_at: '2026-12-15T00:00:00.000Z',
    trial_ends_at: '2026-12-15T00:00:00.000Z',
    resolved_features: { ai: { limit: 5 } },
  };

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getStoreId')
      .mockReturnValue(STORE_ID as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ user_id: 9 } as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a retry from the login while the PSE payment is pending keeps the trial as the revert target', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'trial_conversion',
      pendingRevertState: 'trial',
      invoice: { id: 77 },
    });
    // The pending sub already points at the paid plan and keeps the snapshot.
    h.prisma.store_subscriptions.findUnique.mockResolvedValue({
      ...(await h.prisma.store_subscriptions.findUnique()),
      plan_id: PLAN_ID,
      metadata: { trial_conversion_snapshot: SNAPSHOT },
    });

    const res: any = await h.controller.commit({
      planId: PLAN_ID,
      no_refund_acknowledged: true,
    } as any);

    expect(res.data.mode).toBe('pending_payment_resume');
    const stamp = h.subUpdate.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.pending_change_invoice_id === 77);
    expect(stamp.data.pending_change_kind).toBe('trial_conversion');
    expect(stamp.data.pending_revert_state).toBe('trial');
  });

  it('a retry that switches plans still bills it as a trial conversion', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'trial_conversion',
      pendingRevertState: 'trial',
      invoice: { id: 78 },
    });

    await h.controller.commit({
      planId: PLAN_ID,
      no_refund_acknowledged: true,
    } as any);

    expect(h.issueInvoice).toHaveBeenCalledWith(
      SUB_ID,
      expect.objectContaining({ changeKind: 'trial_conversion' }),
    );
    const stamp = h.subUpdate.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.pending_change_invoice_id === 78);
    expect(stamp.data.pending_revert_state).toBe('trial');
  });

  it('a pending_payment retry that is not a trial conversion keeps reverting to cancelled', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'initial',
      pendingRevertState: 'cancelled',
      invoice: { id: 79 },
    });

    await h.controller.commit({
      planId: PLAN_ID,
      no_refund_acknowledged: true,
    } as any);

    const stamp = h.subUpdate.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => arg?.data?.pending_change_invoice_id === 79);
    expect(stamp.data.pending_revert_state).toBe('cancelled');
    expect(stamp.data.pending_change_kind).not.toBe('trial_conversion');
  });

  it('cancelPendingChange on a trial_conversion stamped `cancelled` but holding the trial snapshot goes back to the trial', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'trial_conversion',
      pendingRevertState: 'cancelled',
    });
    h.prisma.store_subscriptions.findUnique.mockResolvedValue({
      ...(await h.prisma.store_subscriptions.findUnique()),
      metadata: { trial_conversion_snapshot: SNAPSHOT },
    });
    const tx: any = {
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          id: SUB_ID,
          metadata: { trial_conversion_snapshot: SNAPSHOT },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    h.prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    (h.controller as any).voidPendingChange = jest.fn();
    const transitionInTx = jest.fn().mockResolvedValue(undefined);
    (h.controller as any).stateService.transitionInTx = transitionInTx;

    const res: any = await h.controller.cancelPendingChange();

    expect(res.data.reverted_to_state).toBe('trial');
    expect(transitionInTx).toHaveBeenCalledWith(
      tx,
      STORE_ID,
      'trial',
      expect.anything(),
    );
    expect(tx.store_subscriptions.update.mock.calls[0][0].data.plan_id).toBe(1);
  });
  it('cancelPendingChange on a NON trial_conversion with an orphan snapshot keeps its own revert target (release review P1-2)', async () => {
    const h = buildHarness({
      subState: 'pending_payment',
      trialToPaid: true,
      pendingKind: 'resubscribe',
      pendingRevertState: 'cancelled',
    });
    h.prisma.store_subscriptions.findUnique.mockResolvedValue({
      ...(await h.prisma.store_subscriptions.findUnique()),
      metadata: { trial_conversion_snapshot: SNAPSHOT },
    });
    const tx: any = {
      store_subscriptions: { findUnique: jest.fn(), update: jest.fn() },
    };
    h.prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    (h.controller as any).voidPendingChange = jest.fn();
    const transitionInTx = jest.fn().mockResolvedValue(undefined);
    (h.controller as any).stateService.transitionInTx = transitionInTx;

    const res: any = await h.controller.cancelPendingChange();

    expect(res.data.reverted_to_state).toBe('cancelled');
    expect(transitionInTx).not.toHaveBeenCalledWith(
      tx,
      STORE_ID,
      'trial',
      expect.anything(),
    );
    expect(tx.store_subscriptions.update).not.toHaveBeenCalled();
  });
});

describe('SubscriptionCheckoutController — cancelStrandedPendingSubscription (release review P1-2)', () => {
  it('drops the trial conversion snapshot inside the same transaction', async () => {
    const h = buildHarness({ subState: 'pending_payment' });
    const tx: any = {
      subscription_invoices: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      subscription_payments: { findMany: jest.fn(), update: jest.fn() },
      partner_commissions: { updateMany: jest.fn() },
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          id: SUB_ID,
          metadata: { keep: 1, trial_conversion_snapshot: { plan_id: 1 } },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    h.prisma.$transaction = jest.fn(async (cb: any) => cb(tx));
    const transitionInTx = jest.fn().mockResolvedValue(undefined);
    (h.controller as any).stateService.transitionInTx = transitionInTx;

    await (h.controller as any).cancelStrandedPendingSubscription(
      SUB_ID,
      STORE_ID,
      9,
      'free_plan_replacement',
    );

    expect(transitionInTx).toHaveBeenCalledWith(
      tx,
      STORE_ID,
      'cancelled',
      expect.anything(),
    );
    expect(tx.store_subscriptions.update).toHaveBeenCalledWith({
      where: { id: SUB_ID },
      data: { metadata: { keep: 1 } },
    });
  });
});


// PR A planes — the checkout reads the TARGET plan's terms from the preview,
// so a promotional/redeemed plan missing from the listing still gets its box.
describe('SubscriptionCheckoutController.preview — target plan terms', () => {
  function buildPreviewController(plan: Record<string, unknown>) {
    const prisma: any = {
      subscription_plans: { findUnique: jest.fn().mockResolvedValue(plan) },
      store_subscriptions: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const responseService: any = {
      success: (data: unknown, message: string) => ({ data, message }),
    };
    const controller = new SubscriptionCheckoutController(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      prisma,
      responseService,
      {} as any,
      {} as any, // freshPurchase
    );
    jest.spyOn(controller as any, 'resolveTargetPricing').mockResolvedValue({
      effective_price: new Prisma.Decimal(0),
      base_price: new Prisma.Decimal(0),
      margin_amount: new Prisma.Decimal(0),
      margin_pct: new Prisma.Decimal(0),
      partner_org_id: null,
    });
    return controller;
  }

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE_ID);
  });
  afterEach(() => jest.restoreAllMocks());

  it('a promotional (unlisted) plan returns its own terms and version', async () => {
    const controller = buildPreviewController({
      id: 40,
      code: 'promo-x',
      name: 'Promo X',
      billing_cycle: 'monthly',
      state: 'active',
      archived_at: null,
      is_promotional: true,
      resellable: false,
      terms_text: 'Términos promo',
      terms_version: 3,
    });

    const res: any = await controller.preview({ planId: 40 } as any);

    expect(res.data.terms).toEqual({
      text: 'Términos promo',
      version: 3,
      is_default: false,
      version_label: 'v3',
    });
  });

  it('a plan without own terms returns the default terms', async () => {
    const controller = buildPreviewController({
      id: 41,
      code: 'basic',
      name: 'Básico',
      billing_cycle: 'monthly',
      state: 'active',
      archived_at: null,
      terms_text: null,
      terms_version: 0,
    });

    const res: any = await controller.preview({ planId: 41 } as any);

    expect(res.data.terms).toEqual({
      text: DEFAULT_TERMS_TEXT,
      version: 0,
      is_default: true,
      version_label: 'v1-default',
    });
    expect(res.data.terms.text).toContain('no es proveedor tecnológico');
  });
});

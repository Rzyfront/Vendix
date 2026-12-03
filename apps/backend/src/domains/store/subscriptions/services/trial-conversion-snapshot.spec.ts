import {
  TRIAL_CONVERSION_SNAPSHOT_KEY,
  buildTrialConversionSnapshot,
  restoreTrialConversionSnapshotInTx,
  dropTrialConversionSnapshotInTx,
  resolvePendingRevert,
} from './trial-conversion-snapshot';

describe('trial-conversion-snapshot', () => {
  const trialSub: any = {
    plan_id: 1,
    effective_price: '0',
    vendix_base_price: '0',
    partner_margin_amount: '0',
    current_period_start: new Date('2026-12-01T00:00:00Z'),
    current_period_end: new Date('2026-12-15T00:00:00Z'),
    next_billing_at: new Date('2026-12-15T00:00:00Z'),
    trial_ends_at: new Date('2026-12-15T00:00:00Z'),
    resolved_features: { ai: { limit: 5 } },
  };

  it('builds a JSON-safe snapshot of the trial fields', () => {
    expect(buildTrialConversionSnapshot(trialSub)).toEqual({
      plan_id: 1,
      effective_price: '0',
      vendix_base_price: '0',
      partner_margin_amount: '0',
      current_period_start: '2026-12-01T00:00:00.000Z',
      current_period_end: '2026-12-15T00:00:00.000Z',
      next_billing_at: '2026-12-15T00:00:00.000Z',
      trial_ends_at: '2026-12-15T00:00:00.000Z',
      resolved_features: { ai: { limit: 5 } },
    });
  });

  it('restores the snapshot fields and removes the key, keeping other metadata', async () => {
    const snapshot = buildTrialConversionSnapshot(trialSub);
    const tx: any = {
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          metadata: {
            pending_coupon_code: 'X',
            [TRIAL_CONVERSION_SNAPSHOT_KEY]: snapshot,
          },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const restored = await restoreTrialConversionSnapshotInTx(tx, 9);
    expect(restored).toBe(true);
    const arg = tx.store_subscriptions.update.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 9 });
    expect(arg.data).toMatchObject({
      plan_id: 1,
      effective_price: '0',
      vendix_base_price: '0',
      partner_margin_amount: '0',
      resolved_features: { ai: { limit: 5 } },
    });
    expect(arg.data.trial_ends_at).toEqual(new Date('2026-12-15T00:00:00Z'));
    expect(arg.data.current_period_start).toEqual(
      new Date('2026-12-01T00:00:00Z'),
    );
    expect(arg.data.metadata).toEqual({ pending_coupon_code: 'X' });
  });

  it('is a no-op when there is no snapshot', async () => {
    const tx: any = {
      store_subscriptions: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ id: 9, metadata: { other: 1 } }),
        update: jest.fn(),
      },
    };
    await expect(restoreTrialConversionSnapshotInTx(tx, 9)).resolves.toBe(
      false,
    );
    expect(tx.store_subscriptions.update).not.toHaveBeenCalled();
  });

  it('drop removes only the snapshot key', async () => {
    const tx: any = {
      store_subscriptions: {
        findUnique: jest.fn().mockResolvedValue({
          id: 9,
          metadata: { keep: 1, [TRIAL_CONVERSION_SNAPSHOT_KEY]: {} },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    await dropTrialConversionSnapshotInTx(tx, 9);
    expect(tx.store_subscriptions.update.mock.calls[0][0].data).toEqual({
      metadata: { keep: 1 },
    });
  });
});

describe('resolvePendingRevert (P1)', () => {
  it('a stamped trial_conversion goes back to the trial', () => {
    expect(
      resolvePendingRevert({
        pending_revert_state: 'trial',
        pending_change_kind: 'trial_conversion',
        metadata: null,
      }),
    ).toEqual({ state: 'trial', restoreTrial: true });
  });

  it('a trial_conversion with the snapshot kept goes back to the trial', () => {
    expect(
      resolvePendingRevert({
        pending_revert_state: 'cancelled',
        pending_change_kind: 'trial_conversion',
        metadata: { trial_conversion_snapshot: { plan_id: 1 } },
      }),
    ).toEqual({ state: 'trial', restoreTrial: true });
  });

  it.each(['resubscribe', 'upgrade', 'initial', null])(
    'an orphan snapshot does NOT send a %p pending change back to trial',
    (kind) => {
      expect(
        resolvePendingRevert({
          pending_revert_state: 'active',
          pending_change_kind: kind,
          metadata: { trial_conversion_snapshot: { plan_id: 1 } },
        }),
      ).toEqual({ state: 'active', restoreTrial: false });
    },
  );

  it('other pending changes keep their own revert target', () => {
    expect(
      resolvePendingRevert({
        pending_revert_state: 'cancelled',
        pending_change_kind: 'initial',
        metadata: { pending_coupon_code: 'X' },
      }),
    ).toEqual({ state: 'cancelled', restoreTrial: false });
    expect(
      resolvePendingRevert({ pending_revert_state: null, metadata: null }),
    ).toEqual({ state: null, restoreTrial: false });
  });
});

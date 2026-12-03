import { Prisma } from '@prisma/client';

/** Key under `store_subscriptions.metadata` holding the pre-checkout trial. */
export const TRIAL_CONVERSION_SNAPSHOT_KEY = 'trial_conversion_snapshot';

const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
const dec = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v);

/**
 * JSON-safe copy of the trial fields that `applyResubscribe` overwrites when a
 * trial is converted to a paid plan. Taken BEFORE that call so a reverted
 * conversion (declined/closed/never confirmed) can put the trial back.
 */
export function buildTrialConversionSnapshot(sub: any) {
  return {
    plan_id: sub.plan_id,
    effective_price: dec(sub.effective_price),
    vendix_base_price: dec(sub.vendix_base_price),
    partner_margin_amount: dec(sub.partner_margin_amount),
    current_period_start: iso(sub.current_period_start),
    current_period_end: iso(sub.current_period_end),
    next_billing_at: iso(sub.next_billing_at),
    trial_ends_at: iso(sub.trial_ends_at),
    resolved_features: sub.resolved_features ?? null,
  };
}

async function readMetadata(
  tx: Prisma.TransactionClient,
  subscriptionId: number,
): Promise<Record<string, any> | null> {
  const row = await tx.store_subscriptions.findUnique({
    where: { id: subscriptionId },
    select: { id: true, metadata: true },
  });
  return row
    ? ((row.metadata as Record<string, any> | null) ?? {})
    : null;
}

/**
 * Restores the trial fields captured at checkout time and removes the
 * snapshot key. Returns false (and writes nothing) when no snapshot exists.
 * Callers must only invoke it for a reverted `trial_conversion`.
 */
export async function restoreTrialConversionSnapshotInTx(
  tx: Prisma.TransactionClient,
  subscriptionId: number,
): Promise<boolean> {
  const metadata = await readMetadata(tx, subscriptionId);
  const snap = metadata?.[TRIAL_CONVERSION_SNAPSHOT_KEY];
  if (!metadata || !snap) return false;

  const { [TRIAL_CONVERSION_SNAPSHOT_KEY]: _drop, ...rest } = metadata;
  const date = (v: string | null) => (v ? new Date(v) : null);
  await tx.store_subscriptions.update({
    where: { id: subscriptionId },
    data: {
      plan_id: snap.plan_id,
      effective_price: snap.effective_price,
      vendix_base_price: snap.vendix_base_price,
      partner_margin_amount: snap.partner_margin_amount,
      current_period_start: date(snap.current_period_start),
      current_period_end: date(snap.current_period_end),
      next_billing_at: date(snap.next_billing_at),
      trial_ends_at: date(snap.trial_ends_at),
      resolved_features: snap.resolved_features ?? Prisma.JsonNull,
      metadata: rest as Prisma.InputJsonValue,
      updated_at: new Date(),
    } as Prisma.store_subscriptionsUncheckedUpdateInput,
  });
  return true;
}

/** Removes the snapshot key (payment confirmed: nothing left to restore). */
export async function dropTrialConversionSnapshotInTx(
  tx: Prisma.TransactionClient,
  subscriptionId: number,
): Promise<void> {
  const metadata = await readMetadata(tx, subscriptionId);
  if (!metadata || !(TRIAL_CONVERSION_SNAPSHOT_KEY in metadata)) return;
  const { [TRIAL_CONVERSION_SNAPSHOT_KEY]: _drop, ...rest } = metadata;
  await tx.store_subscriptions.update({
    where: { id: subscriptionId },
    data: { metadata: rest as Prisma.InputJsonValue },
  });
}

/** True when the metadata still holds the trial taken before a trial→paid checkout. */
export function hasTrialConversionSnapshot(metadata: unknown): boolean {
  return (
    !!metadata &&
    typeof metadata === 'object' &&
    !!(metadata as Record<string, unknown>)[TRIAL_CONVERSION_SNAPSHOT_KEY]
  );
}

/**
 * Where a reverted pending change must land. Only a pending change stamped as
 * `trial_conversion` (retries keep that stamp) goes back to `trial` with the
 * snapshot restored, never to `cancelled`: a failed or abandoned payment keeps
 * the 14-day trial. A snapshot left behind by another path (release review
 * P1-2) must not send a paying store back to an expired trial, so any other
 * kind keeps its own revert target even if the snapshot is still there.
 */
export function resolvePendingRevert(sub: {
  pending_revert_state?: string | null;
  pending_change_kind?: string | null;
  metadata?: unknown;
}): { state: string | null; restoreTrial: boolean } {
  const isTrialConversion =
    sub.pending_change_kind === 'trial_conversion' &&
    (hasTrialConversionSnapshot(sub.metadata) ||
      sub.pending_revert_state === 'trial');
  if (isTrialConversion) return { state: 'trial', restoreTrial: true };
  return { state: sub.pending_revert_state ?? null, restoreTrial: false };
}

import { Prisma } from '@prisma/client';
import type { DispatchNoteDeliveredEvent } from '../../dispatch-notes/types/dispatch-note-delivered-event.type';

/**
 * QUI-1376 — what a settle or a close still has to do AFTER its transaction
 * (payment, stock, entries, notices) is noted in the same transaction, in
 * `dispatch_route_stop_history.metadata.effects`. If the server stops halfway,
 * `RouteEffectsJob` finds the note and finishes the work. Rows without the note
 * (saved before it existed) are never touched.
 */
export interface SettleEffectsInput {
  result: string;
  user_id: number | null;
  dispatch_note_id: number;
  customer_id: number;
  sales_order_id: number | null;
  order_id: number | null;
  prepaid: boolean;
  net: number;
  collected: number;
  withholding: number;
  withholding_breakdown: Record<string, number> | null;
  payment_breakdown: Record<string, unknown> | null;
  /** Money of the stop; `null` when it collects nothing. */
  payment: { amount: number; method: string } | null;
  partial: { collection_mode: string; undelivered_amount: number } | null;
  later_partial_stop_ids: number[] | null;
  delivered: DispatchNoteDeliveredEvent | null;
}

export interface CloseEffectsInput {
  user_id: number | null;
  total_collected: number;
  total_changes: number;
  total_withholdings: number;
  total_credit: number;
  cash_variance: number;
}

/** A noted row claimed by the job. */
export interface PendingEffectsRow {
  id: number;
  action: 'settle' | 'close';
  stop_id: number;
  route_id: number;
  store_id: number;
  input: SettleEffectsInput | CloseEffectsInput;
  /** Steps that cannot be recognized by their own rows. */
  steps: Record<string, boolean>;
  attempts: number;
}

/** Tries before giving up and leaving it in the log. */
export const ROUTE_EFFECTS_MAX_ATTEMPTS = 5;

type RawClient = { $executeRaw(query: Prisma.Sql): Promise<number> };

/** The note, to be stored under `metadata.effects`. */
export function pendingEffects(
  input: SettleEffectsInput | CloseEffectsInput,
): Prisma.InputJsonObject {
  return {
    state: 'pending',
    // ISO text: compared as text, free of the time zone of the database.
    at: new Date().toISOString(),
    attempts: 0,
    steps: {},
    input: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonObject,
  };
}

/** Closes the note. `state` other than `done` stays for whoever looks at it. */
export async function finishEffects(
  client: RawClient,
  history_id: number,
  state: 'done' | 'skipped' | 'failed' = 'done',
): Promise<void> {
  const value =
    state === 'done'
      ? Prisma.sql`jsonb_build_object('state', 'done')`
      : Prisma.sql`metadata->'effects' || jsonb_build_object('state', ${state}::text)`;
  await client.$executeRaw(Prisma.sql`
    UPDATE dispatch_route_stop_history
    SET metadata = jsonb_set(metadata, '{effects}', ${value})
    WHERE id = ${history_id} AND metadata->'effects'->>'state' = 'pending'
  `);
}

/** Notes one step; `false` when it was already noted. */
export async function claimEffectStep(
  client: RawClient,
  history_id: number,
  step: string,
): Promise<boolean> {
  const count = await client.$executeRaw(Prisma.sql`
    UPDATE dispatch_route_stop_history
    SET metadata = jsonb_set(metadata, ARRAY['effects', 'steps', ${step}::text], 'true')
    WHERE id = ${history_id}
      AND jsonb_typeof(metadata->'effects'->'steps') = 'object'
      AND NOT jsonb_exists(metadata->'effects'->'steps', ${step}::text)
  `);
  return count > 0;
}

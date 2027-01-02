import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type Redis from 'ioredis';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { VEX_CHAT_CONFIRM_MAX_ROWS } from '../contracts/import-decisions';
import { IMPORT_RUN_FINISHED_EVENT, type ImportRunFinishedEvent, type ImportVexRowReservation } from '../runs/import-run-events';

export const AGENT_IMPORT_ROWS_TTL_SECONDS = 24 * 60 * 60;

export const agentImportRowsKey = (storeId: number, conversationId: number): string => `import:vex:${storeId}:${conversationId}`;

/** Adds the rows and gives them back at once when they do not fit: two loads in parallel cannot both pass. */
const RESERVE = `
local total = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
if total > tonumber(ARGV[2]) then
  local used = redis.call('DECRBY', KEYS[1], ARGV[1])
  if used <= 0 then redis.call('DEL', KEYS[1]) end
  return {0, used}
end
return {1, total, redis.call('PTTL', KEYS[1])}`;

/** Clock difference tolerated between instances; two windows of a conversation end at least 24 h apart. */
const WINDOW_SLACK_MS = 60 * 60 * 1000;

/**
 * An expired window is not opened again, a window never goes below zero, and
 * one opened after the reservation (ARGV[2]: the most it may still last) is not
 * touched: its rows are others.
 */
const ADJUST = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if ARGV[2] ~= '' and redis.call('PTTL', KEYS[1]) > tonumber(ARGV[2]) then return tonumber(redis.call('GET', KEYS[1])) end
local total = redis.call('INCRBY', KEYS[1], ARGV[1])
if total <= 0 then
  redis.call('DEL', KEYS[1])
  return 0
end
return total`;

export type AgentImportReserve =
  | { ok: true; reservation: ImportVexRowReservation | null }
  /** Rows the conversation already has. */
  | { ok: false; used: number };

/**
 * Rows the assistants loaded in one conversation during 24 h, whatever the
 * tool, the module or the channel (§10.3, SP29): 500 in all, so a big file
 * is not confirmed piece by piece. Reserved before writing; the end of the
 * load leaves the rows really written.
 *
 * Without a conversation (sandbox, verifier) nothing accumulates: each call
 * is held to the cap on its own.
 */
@Injectable()
export class AgentImportCounterService {
  private readonly logger = new Logger(AgentImportCounterService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Rows already counted; a Redis failure reads as none, because `reserve` decides. */
  async used(storeId: number, conversationId: number | null | undefined): Promise<number> {
    if (!conversationId) return 0;
    try {
      const value = Number(await this.redis.get(agentImportRowsKey(storeId, conversationId)));
      return Number.isSafeInteger(value) && value > 0 ? value : 0;
    } catch (error) {
      this.logger.warn(`Rows of conversation ${conversationId} could not be read: ${(error as Error)?.message ?? error}`);
      return 0;
    }
  }

  /** Fail-closed: without Redis no assistant loads anything. */
  async reserve(storeId: number, conversationId: number | null | undefined, rows: number): Promise<AgentImportReserve> {
    if (rows <= 0) return { ok: true, reservation: null };
    if (!conversationId) return rows > VEX_CHAT_CONFIRM_MAX_ROWS ? { ok: false, used: 0 } : { ok: true, reservation: null };
    const key = agentImportRowsKey(storeId, conversationId);
    try {
      const [ok, total, left] = (await this.redis.eval(
        RESERVE, 1, key, String(rows), String(VEX_CHAT_CONFIRM_MAX_ROWS), String(AGENT_IMPORT_ROWS_TTL_SECONDS),
      )) as [number, number, number?];
      return Number(ok) === 1
        ? { ok: true, reservation: { key, reserved: rows, until: Date.now() + Number(left) } }
        : { ok: false, used: Math.max(0, Number(total)) };
    } catch (error) {
      this.logger.error(`Rows of conversation ${conversationId} could not be reserved: ${(error as Error)?.message ?? error}`);
      throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE);
    }
  }

  /** Leaves what was really written of a reservation (`0` gives it all back). Never throws: the load already ended. */
  async settle(reservation: ImportVexRowReservation | null, applied: number): Promise<void> {
    if (!reservation) return;
    const written = Math.min(Math.max(0, applied), reservation.reserved);
    const delta = written - reservation.reserved;
    if (delta === 0) return;
    try {
      // Without `until` (kept by a run from before it existed) the window is taken as its own.
      // Past its end the figure goes negative and no window matches: the one there now is another's,
      // even in its last hour.
      const lasts = reservation.until === undefined ? '' : String(reservation.until - Date.now() + WINDOW_SLACK_MS);
      await this.redis.eval(ADJUST, 1, reservation.key, String(delta), lasts);
    } catch (error) {
      // The window keeps the rows as loaded until it expires: never the other way.
      this.logger.error(`${reservation.key} could not be adjusted by ${delta}: ${(error as Error)?.message ?? error}`);
    }
  }

  /** End of a load confirmed by an assistant. The event brings the reservation once (`import-run-events.ts`). */
  @OnEvent(IMPORT_RUN_FINISHED_EVENT)
  async onRunFinished(event: ImportRunFinishedEvent): Promise<void> {
    await this.settle(event.vex_row_reservation, event.applied_rows);
  }
}

import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import type { ChatReplayCursor, ChatReplayScope } from './chat-stream-replay';

/**
 * Turn state shared by every API process (blue/green) while a chat turn runs
 * and for a day after it. The in-memory replay buffer only serves the process
 * that produces the turn; this journal is what lets the person come back from
 * another tab, another device or the other process.
 *
 * Transport and lifecycle only: it never starts, resumes or authorizes a turn,
 * and no confirmation token is ever written here. The answer itself lives in
 * `ai_messages`; losing Redis loses the live view, never the result.
 */
export type ChatTurnStatus =
  | 'running'
  | 'done'
  /** Finished with a card waiting for the person. Nothing was applied. */
  | 'needs_approval'
  | 'failed'
  /** The person pressed «Detener». */
  | 'stopped'
  /** Its process died (restart, deploy). Derived on read, never re-run. */
  | 'interrupted';

export interface ChatTurnRecord {
  stream_id: string;
  conversation_id: number;
  store_id: number;
  organization_id: number;
  user_id: number;
  status: ChatTurnStatus;
  started_at: string;
  finished_at?: string;
  /** Turn without a message of the person (card decision or resume). */
  continuation?: boolean;
  error?: string;
  error_code?: string;
  /** The person already saw how it ended. */
  seen?: boolean;
  /**
   * It closed cleanly but the task did not: Vex asked something, or part of it
   * failed or was left open. Only for the panel, never shown as «Listo».
   */
  closing?: 'answer' | 'incomplete';
  /** The journal hit its size cap: the live view is partial, the row is not. */
  truncated?: boolean;
  /** Durable executor of the turn, to release it if the process dies. */
  executor?: { objective_id: string; lease_generation: number };
}

export interface ChatTurnFrame {
  type: string;
  replay?: ChatReplayCursor;
  reconcile_required?: boolean;
}

/** One stored frame. Consecutive text deltas are merged into one entry. */
interface JournalEntry {
  frame: ChatTurnFrame & Record<string, unknown>;
  from: number;
  to: number;
  /** Merged text: `[sequence, characters]` of each delta, to resume mid-entry. */
  parts?: Array<[number, number]>;
}

export const TURN_BUSY_CODE = 'AI_CHAT_008';
export const TURN_INTERRUPTED_CODE = 'AI_CHAT_009';
export const TURN_BUSY_MESSAGE =
  'Vex todavía está trabajando en esta conversación. Espera a que termine o toca «Detener».';
export const TURN_INTERRUPTED_MESSAGE =
  'Vex se interrumpió antes de terminar. No se aplicó ningún cambio sin tu aprobación.';
const TURN_FAILED_MESSAGE = 'Vex no pudo completar la respuesta.';

const RECORD_TTL_SECONDS = 24 * 60 * 60;
const FRAMES_TTL_SECONDS = 60 * 60;
const STOP_TTL_SECONDS = 15 * 60;
/** Six missed beats: a busy event loop must not look like a dead process. */
export const TURN_ALIVE_SECONDS = 30;
export const TURN_BEAT_MS = 5_000;
const FLUSH_MS = 200;
const FOLLOW_POLL_MS = 250;
const STOP_WAIT_MS = 8_000;
const STOP_POLL_MS = 150;
/** A frame bigger than this (a large table) is read from the saved message. */
const MAX_FRAME_BYTES = 64_000;
const MAX_JOURNAL_BYTES = 4_000_000;

/** A decided card whose continuation is on its way; renewed on every check. */
const NEXT_ALIVE_MS = 30_000;

/**
 * Atomic single-turn lock: free or already ours. A turn told to stop keeps it
 * while it closes (`2` = still closing) unless ARGV[4] says not to wait more.
 */
const CLAIM_LUA = `
local owner = redis.call("get", KEYS[1])
if owner and owner ~= ARGV[1] then
  if redis.call("exists", ARGV[3] .. owner) == 0 then return 0 end
  if ARGV[4] ~= "1" then return 2 end
end
redis.call("set", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1
`;
const BEAT_LUA = `
local owner = redis.call("get", KEYS[1])
if owner and owner ~= ARGV[1] then return 0 end
redis.call("set", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1
`;
const RELEASE_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) end
return 0
`;

/** Marks the outcome seen only while the record is still that same turn. */
const SEEN_LUA = `
local raw = redis.call("get", KEYS[1])
if not raw or cjson.decode(raw).stream_id ~= ARGV[1] then return 0 end
redis.call("set", KEYS[1], ARGV[2], "EX", ARGV[3])
return 1
`;

const recordKey = (conversationId: number) => `vex:turn:conv:${conversationId}`;
const aliveKey = (conversationId: number) => `vex:turn:alive:${conversationId}`;
const nextKey = (conversationId: number) => `vex:turn:next:${conversationId}`;
const spokenKey = (streamId: string) => `vex:turn:spoken:${streamId}`;
const framesKey = (streamId: string) => `vex:turn:frames:${streamId}`;
const STOP_PREFIX = 'vex:turn:stop:';
/** Bound to its conversation: a stream id never stops a turn of another one. */
const stopPrefix = (conversationId: number) =>
  `${STOP_PREFIX}${conversationId}:`;
const stopKey = (conversationId: number, streamId: string) =>
  `${stopPrefix(conversationId)}${streamId}`;
const silenceKey = (conversationId: number, streamId: string) =>
  `vex:turn:silence:${conversationId}:${streamId}`;
const userKey = (storeId: number, userId: number) =>
  `vex:turn:user:${storeId}:${userId}`;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Audio is live only (the voice stops when the person leaves). */
const NOT_JOURNALED = new Set(['audio', 'voice_status', 'timing']);

/** A consent card or token: replayed as «read the conversation again». */
export function carriesConsent(frame: {
  type: string;
  tool?: { summary?: string };
}): boolean {
  return (
    frame.type === 'plan_approval' ||
    (frame.type === 'tool_result' &&
      frame.tool?.summary?.includes('confirmation_token') === true)
  );
}

@Injectable()
export class ChatTurnJournalService {
  private readonly logger = new Logger(ChatTurnJournalService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** Local handle of a turn; nothing reaches Redis until `begin()`. */
  open(scope: ChatReplayScope, streamId: string): ChatTurnHandle {
    return new ChatTurnHandle(this.redis, this.logger, {
      stream_id: streamId,
      conversation_id: scope.conversation_id,
      store_id: scope.store_id,
      organization_id: scope.organization_id,
      user_id: scope.user_id,
      status: 'running',
      started_at: new Date().toISOString(),
    });
  }

  /** Last turn of the conversation, with a dead process read as `interrupted`. */
  async read(
    conversationId: number,
    owner: { store_id: number; user_id: number },
  ): Promise<ChatTurnRecord | null> {
    try {
      const raw = await this.redis.get(recordKey(conversationId));
      if (!raw) return null;
      const record = JSON.parse(raw) as ChatTurnRecord;
      if (
        record.store_id !== owner.store_id ||
        record.user_id !== owner.user_id
      )
        return null;
      if (record.status !== 'running') return record;
      const alive = await this.redis.get(aliveKey(conversationId));
      if (alive === record.stream_id) return record;
      // It may have finished between both reads.
      const again = await this.redis.get(recordKey(conversationId));
      const latest = again ? (JSON.parse(again) as ChatTurnRecord) : record;
      return latest.status === 'running' &&
        latest.stream_id === record.stream_id
        ? {
            ...latest,
            status: 'interrupted',
            error: TURN_INTERRUPTED_MESSAGE,
            error_code: TURN_INTERRUPTED_CODE,
          }
        : latest;
    } catch (error) {
      this.warn('read', error);
      return null;
    }
  }

  /** True while another turn works here and nobody asked it to stop. */
  async isBusy(conversationId: number): Promise<boolean> {
    try {
      const owner = await this.redis.get(aliveKey(conversationId));
      return !!owner && (await this.redis.exists(stopKey(conversationId, owner))) === 0;
    } catch (error) {
      this.warn('isBusy', error);
      return false;
    }
  }

  async stopRequested(
    conversationId: number,
    streamId: string,
  ): Promise<boolean> {
    try {
      return (await this.redis.exists(stopKey(conversationId, streamId))) === 1;
    } catch {
      return false;
    }
  }

  /** Leaves the «Detener» mark, even for a turn that has not started yet. */
  async markStop(conversationId: number, streamId: string): Promise<void> {
    await this.redis.set(
      stopKey(conversationId, streamId),
      '1',
      'EX',
      STOP_TTL_SECONDS,
    );
  }

  /** QUI-1541 · The voice was silenced; the process that speaks reads the mark. */
  async markSilence(conversationId: number, streamId: string): Promise<void> {
    await this.redis.set(
      silenceKey(conversationId, streamId),
      '1',
      'EX',
      STOP_TTL_SECONDS,
    );
  }

  async silenceRequested(
    conversationId: number,
    streamId: string,
  ): Promise<boolean> {
    try {
      return (
        (await this.redis.exists(silenceKey(conversationId, streamId))) === 1
      );
    } catch {
      return false;
    }
  }

  /**
   * «Detener»: the process that runs the turn, whichever it is, sees the mark
   * within a second. Waits a moment for it to save what it had.
   */
  async requestStop(record: ChatTurnRecord): Promise<{ finished: boolean }> {
    await this.markStop(record.conversation_id, record.stream_id);
    const deadline = Date.now() + STOP_WAIT_MS;
    while (Date.now() < deadline) {
      const owner = await this.redis.get(aliveKey(record.conversation_id));
      if (owner !== record.stream_id) return { finished: true };
      await sleep(STOP_POLL_MS);
    }
    return { finished: false };
  }

  /**
   * The person decided a card: Vex will go on with it by itself. Until that
   * turn starts the panel already shows the conversation as working.
   */
  async expectNext(
    conversationId: number,
    batchId: string,
    owner: { store_id: number; user_id: number },
  ): Promise<void> {
    try {
      const key = nextKey(conversationId);
      await this.redis.zadd(key, Date.now() + NEXT_ALIVE_MS, batchId);
      await this.redis.expire(key, RECORD_TTL_SECONDS);
      const user = userKey(owner.store_id, owner.user_id);
      await this.redis.zadd(user, Date.now(), String(conversationId));
      await this.redis.expire(user, RECORD_TTL_SECONDS);
    } catch (error) {
      this.warn('expectNext', error);
    }
  }

  /** Renews that wait. `false` = its turn already started or was called off. */
  async keepNext(conversationId: number, batchId: string): Promise<boolean> {
    try {
      const key = nextKey(conversationId);
      if ((await this.redis.zscore(key, batchId)) === null) return false;
      await this.redis.zadd(key, 'XX', Date.now() + NEXT_ALIVE_MS, batchId);
      return true;
    } catch (error) {
      this.warn('keepNext', error);
      return false;
    }
  }

  /** True while that turn is still expected to start. */
  async awaitsNext(conversationId: number, key: string): Promise<boolean> {
    try {
      const until = await this.redis.zscore(nextKey(conversationId), key);
      return until !== null && Number(until) >= Date.now();
    } catch (error) {
      this.warn('awaitsNext', error);
      return false;
    }
  }

  /** Its turn started, or (without `batchId`) the person pressed «Detener». */
  async dropNext(conversationId: number, batchId?: string): Promise<void> {
    try {
      if (batchId) await this.redis.zrem(nextKey(conversationId), batchId);
      else await this.redis.del(nextKey(conversationId));
    } catch (error) {
      this.warn('dropNext', error);
    }
  }

  /** The person saw the outcome of this turn: no more notice for it. */
  async markSeen(record: ChatTurnRecord): Promise<void> {
    if (record.status === 'running' || record.seen) return;
    try {
      await this.redis.eval(
        SEEN_LUA,
        1,
        recordKey(record.conversation_id),
        record.stream_id,
        JSON.stringify({ ...record, seen: true }),
        RECORD_TTL_SECONDS,
      );
    } catch (error) {
      this.warn('markSeen', error);
    }
  }

  /**
   * Takes the right to say this outcome aloud. One winner among every tab,
   * browser and device; without Redis nobody speaks (silence over an echo).
   */
  async claimVoice(record: ChatTurnRecord): Promise<boolean> {
    if (record.seen || ['running', 'stopped'].includes(record.status))
      return false;
    try {
      const won = await this.redis.set(
        spokenKey(record.stream_id),
        '1',
        'EX',
        RECORD_TTL_SECONDS,
        'NX',
      );
      return won === 'OK';
    } catch (error) {
      this.warn('claimVoice', error);
      return false;
    }
  }

  /** Turns the panel must signal: still running, or ended and not seen yet. */
  async listForUser(owner: {
    store_id: number;
    user_id: number;
  }): Promise<ChatTurnRecord[]> {
    try {
      const key = userKey(owner.store_id, owner.user_id);
      const oldest = Date.now() - RECORD_TTL_SECONDS * 1000;
      await this.redis.zremrangebyscore(key, 0, oldest);
      const ids = await this.redis.zrevrange(key, 0, 19);
      const records = await Promise.all(
        ids.map(async (id) => {
          const record = await this.read(Number(id), owner);
          if (record?.status === 'running') return record;
          const next = await this.redis.zcount(
            nextKey(Number(id)),
            Date.now(),
            '+inf',
          );
          return next > 0 ? this.upcoming(Number(id), owner, record) : record;
        }),
      );
      return records.filter(
        (record): record is ChatTurnRecord =>
          !!record && !record.seen && record.status !== 'stopped',
      );
    } catch (error) {
      this.warn('listForUser', error);
      return [];
    }
  }

  /** What the panel shows between the decision of a card and its next turn. */
  private upcoming(
    conversationId: number,
    owner: { store_id: number; user_id: number },
    last: ChatTurnRecord | null,
  ): ChatTurnRecord {
    return {
      stream_id: last?.stream_id ?? '',
      conversation_id: conversationId,
      store_id: owner.store_id,
      organization_id: last?.organization_id ?? 0,
      user_id: owner.user_id,
      status: 'running',
      started_at: new Date().toISOString(),
    };
  }

  /** The conversation was deleted: stop its turn and drop every trace. */
  async forget(conversationId: number): Promise<void> {
    try {
      const [raw, owner] = await Promise.all([
        this.redis.get(recordKey(conversationId)),
        this.redis.get(aliveKey(conversationId)),
      ]);
      await this.dropNext(conversationId);
      if (owner) await this.markStop(conversationId, owner);
      const record = raw ? (JSON.parse(raw) as ChatTurnRecord) : null;
      if (!record) return;
      await this.redis.del(
        recordKey(conversationId),
        framesKey(record.stream_id),
      );
      await this.redis.zrem(
        userKey(record.store_id, record.user_id),
        String(conversationId),
      );
    } catch (error) {
      this.warn('forget', error);
    }
  }

  /**
   * Follows a turn from any process: first what already happened after the
   * cursor, then live. Ends with the turn, with the reader, or with a clear
   * «se interrumpió» when the process that ran it is gone.
   */
  async *follow(
    streamId: string,
    scope: ChatReplayScope,
    afterSequence: number,
    signal?: AbortSignal,
  ): AsyncGenerator<ChatTurnFrame & Record<string, unknown>> {
    const read = () => this.read(scope.conversation_id, scope);
    const first = await read();
    if (!first || first.stream_id !== streamId)
      throw new NotFoundException('AI_STREAM_RECONCILE_REQUIRED');
    let index = 0;
    let cursor = afterSequence;
    let settled = first.status !== 'running';
    while (!signal?.aborted) {
      const raw = await this.redis.lrange(framesKey(streamId), index, -1);
      index += raw.length;
      for (const item of raw) {
        const frame = frameAfter(
          JSON.parse(item) as JournalEntry,
          cursor,
          streamId,
        );
        if (!frame) continue;
        cursor = frame.replay!.sequence;
        yield frame;
        if (frame.type === 'done' || frame.type === 'error') return;
      }
      if (raw.length > 0) continue;
      const record = await read();
      if (!record || record.stream_id !== streamId)
        throw new NotFoundException('AI_STREAM_RECONCILE_REQUIRED');
      if (record.status === 'interrupted') {
        yield {
          type: 'error',
          error: TURN_INTERRUPTED_MESSAGE,
          error_code: TURN_INTERRUPTED_CODE,
        };
        return;
      }
      if (record.status !== 'running') {
        // One more read after seeing it finished: its last frames were
        // written before its status.
        if (settled)
          throw new NotFoundException('AI_STREAM_RECONCILE_REQUIRED');
        settled = true;
        continue;
      }
      await sleep(FOLLOW_POLL_MS);
    }
  }

  private warn(operation: string, error: unknown): void {
    this.logger.warn(
      `Turn journal ${operation} failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
}

/** The part of an entry the reader has not received, or `null`. */
function frameAfter(
  entry: JournalEntry,
  cursor: number,
  streamId: string,
): (ChatTurnFrame & Record<string, unknown>) | null {
  if (entry.to <= cursor) return null;
  let content = entry.frame.content;
  if (entry.parts && typeof content === 'string') {
    const seen = entry.parts
      .filter(([sequence]) => sequence <= cursor)
      .reduce((total, [, length]) => total + length, 0);
    content = content.slice(seen);
  }
  return {
    ...entry.frame,
    ...(content !== undefined ? { content } : {}),
    replay: {
      ...entry.frame.replay,
      stream_id: streamId,
      sequence: entry.to,
      from: Math.max(entry.from, cursor + 1),
    },
  };
}

/** Producer side of one turn. Every Redis failure degrades to «no journal». */
export class ChatTurnHandle {
  private pending: JournalEntry[] = [];
  private last = 0;
  private bytes = 0;
  private active = false;
  private writing: Promise<void> = Promise.resolve();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private beatTimer?: ReturnType<typeof setInterval>;
  private readExecutor?: () => ChatTurnRecord['executor'];
  private needsApproval = false;
  private cut?: string;
  private terminal?: { type: string; error?: string; error_code?: string };
  /** Executor left behind by a previous turn whose process died. */
  orphan?: ChatTurnRecord['executor'];

  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly record: ChatTurnRecord,
  ) {}

  /**
   * Takes the conversation for this turn. `false` = another turn is working
   * here. Without Redis it answers `true`: the turn runs as it did before.
   */
  async begin(options: { continuation?: boolean } = {}): Promise<boolean> {
    const { conversation_id, stream_id, store_id, user_id } = this.record;
    try {
      if (!(await this.claim())) return false;
      this.active = true;
      this.beatTimer = setInterval(() => void this.beat(), TURN_BEAT_MS);
      this.beatTimer.unref?.();
      const raw = await this.redis.get(recordKey(conversation_id));
      const previous = raw ? (JSON.parse(raw) as ChatTurnRecord) : null;
      // Never finished and it no longer holds the lock: its process is gone,
      // or it ignored «Detener» past the wait in `claim` and is fenced so the
      // new message does not hit its lease.
      if (previous && ['running', 'interrupted'].includes(previous.status))
        this.orphan = previous.executor;
      if (options.continuation) this.record.continuation = true;
      await this.save();
      const key = userKey(store_id, user_id);
      await this.redis.zadd(key, Date.now(), String(conversation_id));
      await this.redis.expire(key, RECORD_TTL_SECONDS);
    } catch (error) {
      this.warn('begin', error);
    }
    this.schedule();
    return true;
  }

  /** Lets a turn that is being stopped save what it had before replacing it. */
  private async claim(): Promise<boolean> {
    const { conversation_id, stream_id } = this.record;
    const deadline = Date.now() + STOP_WAIT_MS;
    for (;;) {
      const claimed = Number(
        await this.redis.eval(
          CLAIM_LUA,
          1,
          aliveKey(conversation_id),
          stream_id,
          TURN_ALIVE_SECONDS,
          stopPrefix(conversation_id),
          Date.now() < deadline ? '0' : '1',
        ),
      );
      if (claimed !== 2) return claimed === 1;
      await sleep(STOP_POLL_MS);
    }
  }

  /** Lets the journal remember which durable executor belongs to this turn. */
  trackExecutor(read: () => ChatTurnRecord['executor']): void {
    this.readExecutor = read;
    void this.beat();
  }

  append(frame: ChatTurnFrame & Record<string, unknown>): void {
    const sequence = frame.replay?.sequence;
    if (!sequence || NOT_JOURNALED.has(frame.type)) return;
    if (frame.type === 'done' || frame.type === 'error')
      this.terminal = {
        type: frame.type,
        ...(typeof frame.error === 'string' ? { error: frame.error } : {}),
        ...(typeof frame.error_code === 'string'
          ? { error_code: frame.error_code }
          : {}),
      };
    const block = frame.ui_block as { kind?: string } | undefined;
    if (carriesConsent(frame) || block?.kind === 'write_batch')
      this.needsApproval = true;
    const from = this.last + 1;
    this.last = sequence;
    const tail = this.pending.at(-1);
    if (
      frame.type === 'text' &&
      typeof frame.content === 'string' &&
      !frame.reconcile_required
    ) {
      if (tail?.parts) {
        tail.frame.content = `${String(tail.frame.content)}${frame.content}`;
        tail.frame.replay = frame.replay;
        tail.to = sequence;
        tail.parts.push([sequence, frame.content.length]);
        return;
      }
      this.pending.push({
        frame: { ...frame },
        from,
        to: sequence,
        parts: [[sequence, frame.content.length]],
      });
    } else {
      const oversized =
        frame.type !== 'done' &&
        frame.type !== 'error' &&
        Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES;
      this.pending.push({
        frame:
          carriesConsent(frame) || oversized
            ? { type: 'progress', replay: frame.replay, reconcile_required: true }
            : { ...frame },
        from,
        to: sequence,
      });
    }
    this.schedule();
  }

  /** The turn was cut for this reason: it did not finish, even if it closes well. */
  cutBy(reason: string): void {
    this.cut = reason;
  }

  /** The turn closes well, but the task waits for the person or fell short. */
  closeAs(closing: ChatTurnRecord['closing']): void {
    this.record.closing = closing;
  }

  /** Writes the outcome and frees the conversation. Never throws. */
  async finish(): Promise<void> {
    if (this.beatTimer) clearInterval(this.beatTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.active) return;
    const { conversation_id, stream_id } = this.record;
    try {
      await this.flush();
      const stopped =
        (await this.redis.exists(stopKey(conversation_id, stream_id))) === 1;
      this.record.status = stopped
        ? 'stopped'
        : this.cut || this.terminal?.type !== 'done'
          ? 'failed'
          : this.needsApproval
            ? 'needs_approval'
            : 'done';
      if (this.record.status === 'failed') {
        this.record.error =
          this.cut ?? this.terminal?.error ?? TURN_FAILED_MESSAGE;
        this.record.error_code = this.terminal?.error_code;
      }
      this.record.finished_at = new Date().toISOString();
      delete this.record.executor;
      // Another turn may own the conversation by now: never overwrite it.
      const owner = await this.redis.get(aliveKey(conversation_id));
      if (!owner || owner === stream_id) await this.save();
      await this.redis.eval(RELEASE_LUA, 1, aliveKey(conversation_id), stream_id);
    } catch (error) {
      this.warn('finish', error);
    } finally {
      this.active = false;
    }
  }

  private async beat(): Promise<void> {
    if (!this.active) return;
    const { conversation_id, stream_id } = this.record;
    try {
      const owned = await this.redis.eval(
        BEAT_LUA,
        1,
        aliveKey(conversation_id),
        stream_id,
        TURN_ALIVE_SECONDS,
      );
      const executor = this.readExecutor?.();
      if (
        Number(owned) === 1 &&
        this.active &&
        executor &&
        executor.lease_generation !== this.record.executor?.lease_generation
      ) {
        this.record.executor = executor;
        await this.save();
      }
    } catch (error) {
      this.warn('beat', error);
    }
  }

  private schedule(): void {
    if (!this.active || this.flushTimer || this.pending.length === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush().catch((error) => this.warn('flush', error));
    }, FLUSH_MS);
    this.flushTimer.unref?.();
  }

  /** Serialized: entries reach Redis in the order they were produced. */
  private flush(): Promise<void> {
    const batch = this.pending;
    this.pending = [];
    this.writing = this.writing
      .catch(() => undefined)
      .then(async () => {
        const values: string[] = [];
        for (const entry of batch) {
          const value = JSON.stringify(entry);
          const size = Buffer.byteLength(value);
          const terminal =
            entry.frame.type === 'done' || entry.frame.type === 'error';
          if (!terminal && this.bytes + size > MAX_JOURNAL_BYTES) {
            // Keep the sequence whole; the saved message has the content.
            this.record.truncated = true;
            values.push(
              JSON.stringify({
                from: entry.from,
                to: entry.to,
                frame: {
                  type: 'progress',
                  replay: entry.frame.replay,
                  reconcile_required: true,
                },
              }),
            );
            continue;
          }
          this.bytes += size;
          values.push(value);
        }
        if (values.length === 0) return;
        const key = framesKey(this.record.stream_id);
        await this.redis.rpush(key, ...values);
        await this.redis.expire(key, FRAMES_TTL_SECONDS);
      });
    return this.writing;
  }

  private async save(): Promise<void> {
    await this.redis.set(
      recordKey(this.record.conversation_id),
      JSON.stringify(this.record),
      'EX',
      RECORD_TTL_SECONDS,
    );
  }

  private warn(operation: string, error: unknown): void {
    this.logger.warn(
      `Turn journal ${operation} failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
  }
}

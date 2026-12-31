import {
  BadRequestException,
  HttpException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

const AI_POOL_EXHAUSTED = 'AI_POOL_001';

const INTERRUPTED =
  'La respuesta se interrumpió. Consulta el objetivo o la conversación antes de reintentar.';

/**
 * The frame a failed producer leaves behind. An objective refusal (an
 * `HttpException` with an `AI_OBJECTIVE_*` code and a human `message`, e.g. the
 * 409 `AI_OBJECTIVE_REQUIRES_RESUME`) travels as is: the browser recognises it
 * (`parseVexiObjectiveConflict`) and shows that specific notice. So does the
 * AI balance running out in the middle of a turn (`AI_POOL_001`, the engine
 * checks it on every provider call): the design panels offer a better plan.
 * Anything else is a fault — logged here, where it
 * used to vanish, and shown as the generic interruption.
 */
export function replayFailureFrame(
  error: unknown,
  logger: Pick<Logger, 'error'>,
): { type: 'error'; error: string; error_code?: string } {
  const response =
    error instanceof HttpException ? error.getResponse() : undefined;
  const body =
    response && typeof response === 'object'
      ? (response as Record<string, unknown>)
      : null;
  if (
    body &&
    typeof body.error_code === 'string' &&
    (body.error_code.startsWith('AI_OBJECTIVE_') ||
      body.error_code === AI_POOL_EXHAUSTED) &&
    typeof body.message === 'string' &&
    body.message.trim()
  )
    return { type: 'error', error: body.message, error_code: body.error_code };
  logger.error(
    `Chat stream producer failed: ${error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error'}`,
  );
  return { type: 'error', error: INTERRUPTED };
}

export interface ChatReplayCursor {
  stream_id: string;
  sequence: number;
  /** First sequence a merged frame covers (journal only); absent = itself. */
  from?: number;
  objective_id?: string;
  checkpoint?: number;
}
export interface ChatReplayRequest {
  after_sequence?: number;
  objective_id?: string;
  checkpoint?: number;
}
export interface ChatReplayScope {
  store_id: number;
  organization_id: number;
  user_id: number;
  conversation_id: number;
  /** Cuando el stream pertenece al editor de diseño, fija el `app_kind` en el alcance de replay. */
  design_app_kind?: string;
}
type Frame = { type: string; replay?: ChatReplayCursor };
/** How a turn relates to the connection that opened it. */
export interface ChatReplayLifecycle<T> {
  /**
   * The turn outlives its connection: a disconnect only detaches the reader
   * (and silences the voice). Without it a disconnect aborts the turn.
   */
  detach?: boolean;
  /** The producer starts with no reader; the first GET attaches from zero. */
  unattended?: boolean;
  onFrame?: (frame: T) => void;
  /** Awaited before the readers see the end of the turn. */
  onFinish?: () => Promise<void>;
}
/** A page reload or a short signal loss must not silence a spoken answer. */
const SPEECH_GRACE_MS = 3_000;
type Session<T extends Frame> = {
  scope: string;
  frames: Array<{ frame: T; bytes: number }>;
  sequence: number;
  bytes: number;
  finished: boolean;
  touched: number;
  abort: AbortController;
  /** Aborted when nobody is listening anymore: speech only, never the turn. */
  speech: AbortController;
  speechTimer?: ReturnType<typeof setTimeout>;
  /** Started without a reader: the first plain GET may attach to it. */
  unattended: boolean;
  wake: Set<() => void>;
  readers: Set<{ sequence: number }>;
  checkpoint?: () => { objective_id: string; checkpoint: number };
};

/** Transport only: never starts/resumes an objective, authorizes a tool, or stores a prompt.
 * A worker restart/window miss fails closed here; `ChatTurnJournalService` serves
 * the readers this process cannot (other process, older cursor).
 */
export class ChatStreamReplay<T extends Frame> {
  private readonly logger = new Logger('ChatStreamReplay');
  private readonly sessions = new Map<string, Session<T>>();
  constructor(
    private readonly limits = {
      sessions: 32,
      frames: 256,
      bytes: 2_000_000,
      ttlMs: 300_000,
    },
    private readonly now = () => Date.now(),
  ) {}

  /**
   * Borrado de una conversación: aborta y descarta el búfer de reanudación de
   * sus streams. Devuelve cuántas sesiones se descartaron.
   */
  evictConversation(storeId: number, conversationId: number): number {
    let evicted = 0;
    for (const [id, value] of this.sessions) {
      let scope: Partial<ChatReplayScope> | null = null;
      try {
        scope = JSON.parse(value.scope) as Partial<ChatReplayScope>;
      } catch {
        scope = null;
      }
      if (
        scope?.conversation_id === conversationId &&
        scope.store_id === storeId
      ) {
        value.abort.abort();
        this.wake(value);
        this.sessions.delete(id);
        evicted++;
      }
    }
    return evicted;
  }

  has(streamId: string): boolean {
    return this.sessions.has(streamId);
  }

  /** True when this process can serve every frame after `sequence`. */
  covers(streamId: string, sequence: number): boolean {
    const session = this.sessions.get(streamId);
    if (!session) return false;
    const first = session.frames[0]?.frame.replay?.sequence;
    return sequence >= (first ?? session.sequence + 1) - 1;
  }

  /** «Detener» on the process that runs the turn, only within its conversation. */
  stop(streamId: string, conversationId: number): void {
    const session = this.sessions.get(streamId);
    if (!session) return;
    const scope = JSON.parse(session.scope) as ChatReplayScope;
    if (scope.conversation_id === conversationId) session.abort.abort();
  }

  /**
   * QUI-1541 · The listener interrupted the voice: nothing else is generated
   * nor charged. The turn itself goes on. Also valid once the turn ended,
   * because its last audio may still be playing.
   */
  silence(streamId: string, conversationId: number): boolean {
    const session = this.sessions.get(streamId);
    if (!session) return false;
    const scope = JSON.parse(session.scope) as ChatReplayScope;
    if (scope.conversation_id !== conversationId) return false;
    session.speech.abort();
    return true;
  }

  async *open(
    streamId: string,
    scope: ChatReplayScope,
    request: ChatReplayRequest,
    run: (
      signal: AbortSignal,
      checkpoint: (read: NonNullable<Session<T>['checkpoint']>) => void,
      speech: AbortSignal,
    ) => AsyncGenerator<T>,
    disconnected?: AbortSignal,
    lifecycle: ChatReplayLifecycle<T> = {},
  ): AsyncGenerator<T> {
    const owner = JSON.stringify(scope);
    for (const [id, value] of this.sessions) {
      if (value.finished && this.now() - value.touched > this.limits.ttlMs)
        this.sessions.delete(id);
    }
    let session = this.sessions.get(streamId);
    const reconnect = request.after_sequence !== undefined;
    if (session && session.scope !== owner)
      throw new NotFoundException('AI_STREAM_NOT_FOUND');
    if (reconnect) {
      if (!session) throw new NotFoundException('AI_STREAM_RECONCILE_REQUIRED');
      if (
        !Number.isSafeInteger(request.after_sequence) ||
        request.after_sequence! < 0 ||
        request.after_sequence! > session.sequence
      )
        throw new BadRequestException('AI_STREAM_INVALID_CURSOR');
      const current = session.checkpoint?.();
      if (
        (request.objective_id &&
          request.objective_id !== current?.objective_id) ||
        (request.checkpoint !== undefined &&
          (!Number.isSafeInteger(request.checkpoint) ||
            request.checkpoint < 0 ||
            !current ||
            request.checkpoint > current.checkpoint))
      )
        throw new BadRequestException('AI_STREAM_INVALID_CHECKPOINT');
    } else {
      // A duplicate GET without an explicit cursor must NEVER re-consume the intent.
      // One exception, still without consuming it: the turn started on its own
      // because its first reader was late, and this is that reader.
      if (session && !session.unattended)
        throw new BadRequestException('AI_STREAM_CURSOR_REQUIRED');
    }
    if (session) session.unattended = false;
    else {
      if (this.sessions.size >= this.limits.sessions) {
        const oldest = [...this.sessions].find(([, value]) => value.finished);
        if (oldest) this.sessions.delete(oldest[0]);
        else throw new ServiceUnavailableException('AI_STREAM_CAPACITY');
      }
      session = {
        scope: owner,
        frames: [],
        sequence: 0,
        bytes: 0,
        finished: false,
        touched: this.now(),
        abort: new AbortController(),
        speech: new AbortController(),
        unattended: lifecycle.unattended === true,
        wake: new Set(),
        readers: new Set(),
      };
      this.sessions.set(streamId, session);
      const created = session;
      // One producer owns this intent. All reconnects only read its frames.
      void (async () => {
        try {
          this.append(
            streamId,
            created,
            { type: 'progress' } as T,
            lifecycle.onFrame,
          );
          for await (const frame of run(
            created.abort.signal,
            (read) => {
              created.checkpoint = read;
            },
            AbortSignal.any([created.abort.signal, created.speech.signal]),
          ))
            this.append(streamId, created, frame, lifecycle.onFrame);
        } catch (error) {
          this.append(
            streamId,
            created,
            replayFailureFrame(error, this.logger) as unknown as T,
            lifecycle.onFrame,
          );
        } finally {
          await lifecycle.onFinish?.().catch(() => undefined);
          created.finished = true;
          created.touched = this.now();
          this.wake(created);
        }
      })();
    }
    const active = session;
    const leave = () => {
      if (lifecycle.detach) this.wake(active);
      else active.abort.abort();
    };
    if (disconnected?.aborted) leave();
    else disconnected?.addEventListener('abort', leave, { once: true });
    if (active.speechTimer) clearTimeout(active.speechTimer);
    active.speechTimer = undefined;
    const reader = { sequence: request.after_sequence ?? 0 };
    active.readers.add(reader);
    try {
      while (!(lifecycle.detach && disconnected?.aborted)) {
        const first =
          active.frames[0]?.frame.replay?.sequence ?? active.sequence + 1;
        if (reader.sequence < first - 1)
          throw new BadRequestException('AI_STREAM_RECONCILE_REQUIRED');
        for (const { frame } of active.frames.slice()) {
          if (lifecycle.detach && disconnected?.aborted) return;
          if (frame.replay!.sequence > reader.sequence) {
            reader.sequence = frame.replay!.sequence;
            active.touched = this.now();
            yield frame;
            this.trim(active);
          }
        }
        if (active.finished && reader.sequence >= active.sequence) return;
        if (active.sequence > reader.sequence) continue;
        // They left while the last frame was being delivered: nothing to wait for.
        if (lifecycle.detach && disconnected?.aborted) return;
        await new Promise<void>((resolve) => active.wake.add(resolve));
      }
    } finally {
      active.readers.delete(reader);
      this.trim(active);
      disconnected?.removeEventListener('abort', leave);
      if (active.readers.size === 0 && !active.finished) {
        active.speechTimer = setTimeout(() => {
          // The browser closes on `done` and keeps playing what it received.
          if (!active.finished) active.speech.abort();
        }, SPEECH_GRACE_MS);
        active.speechTimer.unref?.();
      }
    }
  }

  private append(
    streamId: string,
    session: Session<T>,
    raw: T,
    onFrame?: (frame: T) => void,
  ): void {
    const frame = {
      ...raw,
      replay: {
        stream_id: streamId,
        sequence: ++session.sequence,
        ...session.checkpoint?.(),
      },
    } as T;
    onFrame?.(frame);
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    session.frames.push({ frame, bytes });
    session.bytes += bytes;
    this.trim(session);
    session.touched = this.now();
    this.wake(session);
  }

  /**
   * Enforces the bounded replay window without evicting frames that an
   * attached live reader has not yielded yet (e.g. a multi-segment audio turn
   * whose base64 frames temporarily exceed `limits.bytes`). Once live readers
   * advance past those frames — or disconnect — normal eviction reclaims them
   * immediately. A hard ceiling still protects memory against wedged sockets.
   */
  private trim(session: Session<T>): void {
    let minReader = Infinity;
    for (const reader of session.readers) {
      if (reader.sequence < minReader) minReader = reader.sequence;
    }
    const hardBytes = Math.max(this.limits.bytes * 8, 16_000_000);
    while (
      session.frames.length > 1 &&
      (session.frames.length > this.limits.frames ||
        session.bytes > this.limits.bytes)
    ) {
      const oldestSequence = session.frames[0].frame.replay!.sequence;
      if (oldestSequence > minReader && session.bytes <= hardBytes) break;
      session.bytes -= session.frames.shift()!.bytes;
    }
    // Oversized audio/data cannot make the replay cache unbounded once live
    // readers have consumed it (or when no live reader is attached).
    if (
      session.bytes > this.limits.bytes &&
      (session.frames.length === 0 ||
        session.frames[0].frame.replay!.sequence <= minReader ||
        session.bytes > hardBytes)
    ) {
      session.frames = [];
      session.bytes = 0;
    }
  }
  private wake(session: Session<T>): void {
    for (const resolve of session.wake) resolve();
    session.wake.clear();
  }
}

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
type Session<T extends Frame> = {
  scope: string;
  frames: Array<{ frame: T; bytes: number }>;
  sequence: number;
  bytes: number;
  finished: boolean;
  touched: number;
  abort: AbortController;
  wake: Set<() => void>;
  readers: Set<{ sequence: number }>;
  checkpoint?: () => { objective_id: string; checkpoint: number };
};

/** Transport only: never starts/resumes an objective, authorizes a tool, or stores a prompt.
 * A worker restart/window miss fails closed and requires reading D1/transcript state.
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

  async *open(
    streamId: string,
    scope: ChatReplayScope,
    request: ChatReplayRequest,
    run: (
      signal: AbortSignal,
      checkpoint: (read: NonNullable<Session<T>['checkpoint']>) => void,
    ) => AsyncGenerator<T>,
    disconnected?: AbortSignal,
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
      if (session) throw new BadRequestException('AI_STREAM_CURSOR_REQUIRED');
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
        wake: new Set(),
        readers: new Set(),
      };
      this.sessions.set(streamId, session);
      const created = session;
      // One producer owns this intent. All reconnects only read its frames.
      void (async () => {
        try {
          this.append(streamId, created, { type: 'progress' } as T);
          for await (const frame of run(created.abort.signal, (read) => {
            created.checkpoint = read;
          }))
            this.append(streamId, created, frame);
        } catch (error) {
          this.append(
            streamId,
            created,
            replayFailureFrame(error, this.logger) as unknown as T,
          );
        } finally {
          created.finished = true;
          created.touched = this.now();
          this.wake(created);
        }
      })();
    }
    const active = session!;
    const abort = () => active.abort.abort();
    if (disconnected?.aborted) abort();
    else disconnected?.addEventListener('abort', abort, { once: true });
    const reader = { sequence: request.after_sequence ?? 0 };
    active.readers.add(reader);
    try {
      while (true) {
        const first =
          active.frames[0]?.frame.replay?.sequence ?? active.sequence + 1;
        if (reader.sequence < first - 1)
          throw new BadRequestException('AI_STREAM_RECONCILE_REQUIRED');
        for (const { frame } of active.frames.slice()) {
          if (frame.replay!.sequence > reader.sequence) {
            reader.sequence = frame.replay!.sequence;
            active.touched = this.now();
            yield frame;
            this.trim(active);
          }
        }
        if (active.finished && reader.sequence >= active.sequence) return;
        if (active.sequence > reader.sequence) continue;
        await new Promise<void>((resolve) => active.wake.add(resolve));
      }
    } finally {
      active.readers.delete(reader);
      this.trim(active);
      disconnected?.removeEventListener('abort', abort);
    }
  }

  private append(streamId: string, session: Session<T>, raw: T): void {
    const frame = {
      ...raw,
      replay: {
        stream_id: streamId,
        sequence: ++session.sequence,
        ...session.checkpoint?.(),
      },
    } as T;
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

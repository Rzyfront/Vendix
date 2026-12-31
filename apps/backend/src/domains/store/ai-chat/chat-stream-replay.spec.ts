import { ChatStreamReplay, ChatReplayCursor } from './chat-stream-replay';

type Frame = { type: string; content?: string; replay?: ChatReplayCursor };
const scope = {
  store_id: 1,
  organization_id: 2,
  user_id: 3,
  conversation_id: 7,
};
async function collect(stream: AsyncGenerator<Frame>): Promise<Frame[]> {
  const frames: Frame[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}
const run = () =>
  jest.fn(async function* () {
    yield { type: 'text', content: 'Consulté el registro.' };
    yield { type: 'done' };
  });

describe('H SSE replay is bounded transport, never an execution authority', () => {
  it('reattaches by sequence without running/consuming the original intent again', async () => {
    const replay = new ChatStreamReplay<Frame>();
    const execute = run();
    const first = await collect(replay.open('opaque', scope, {}, execute));
    const resumed = await collect(
      replay.open('opaque', scope, { after_sequence: 1 }, execute),
    );
    expect(first.map((frame) => frame.replay?.sequence)).toEqual([1, 2, 3]);
    expect(resumed.map((frame) => frame.replay?.sequence)).toEqual([2, 3]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects implicit retries without an explicit cursor', async () => {
    const replay = new ChatStreamReplay<Frame>();
    const execute = run();
    await collect(replay.open('opaque', scope, {}, execute));
    await expect(
      collect(replay.open('opaque', scope, {}, execute)),
    ).rejects.toThrow('AI_STREAM_CURSOR_REQUIRED');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    'store_id',
    'organization_id',
    'user_id',
    'conversation_id',
  ] as const)('never leaks cached frames across %s', async (key) => {
    const replay = new ChatStreamReplay<Frame>();
    const execute = run();
    await collect(replay.open('opaque', scope, {}, execute));
    await expect(
      collect(
        replay.open(
          'opaque',
          { ...scope, [key]: 99 },
          { after_sequence: 0 },
          execute,
        ),
      ),
    ).rejects.toThrow('AI_STREAM_NOT_FOUND');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('binds objective and checkpoint to the live D1 session without advancing it', async () => {
    const replay = new ChatStreamReplay<Frame>();
    let version = 4;
    const execute = jest.fn(async function* (
      _signal: AbortSignal,
      checkpoint: (
        read: () => { objective_id: string; checkpoint: number },
      ) => void,
    ) {
      checkpoint(() => ({ objective_id: 'objective', checkpoint: version }));
      yield { type: 'tool_result' };
      version = 5;
      yield { type: 'done' };
    });
    const first = await collect(replay.open('opaque', scope, {}, execute));
    expect(first.at(-1)?.replay).toMatchObject({
      objective_id: 'objective',
      checkpoint: 5,
    });
    expect(
      await collect(
        replay.open(
          'opaque',
          scope,
          { after_sequence: 2, objective_id: 'objective', checkpoint: 4 },
          execute,
        ),
      ),
    ).toHaveLength(1);
    for (const cursor of [
      { after_sequence: 0, objective_id: 'other' },
      { after_sequence: 0, checkpoint: 6 },
      { after_sequence: -1 },
      { after_sequence: 0.5 },
      { after_sequence: 999 },
    ])
      await expect(
        collect(replay.open('opaque', scope, cursor, execute)),
      ).rejects.toThrow();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(version).toBe(5);
  });

  it('lost worker/cache and expired buffers require reconciliation, never redispatch', async () => {
    let now = 0;
    const replay = new ChatStreamReplay<Frame>(
      { sessions: 2, frames: 8, bytes: 10000, ttlMs: 10 },
      () => now,
    );
    const execute = run();
    await expect(
      collect(replay.open('missing', scope, { after_sequence: 0 }, execute)),
    ).rejects.toThrow('AI_STREAM_RECONCILE_REQUIRED');
    await collect(replay.open('opaque', scope, {}, execute));
    now = 11;
    await expect(
      collect(replay.open('opaque', scope, { after_sequence: 0 }, execute)),
    ).rejects.toThrow('AI_STREAM_RECONCILE_REQUIRED');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('cursor outside a bounded replay window fails instead of silently omitting evidence', async () => {
    const replay = new ChatStreamReplay<Frame>({
      sessions: 2,
      frames: 2,
      bytes: 10000,
      ttlMs: 100,
    });
    const execute = run();
    await collect(replay.open('opaque', scope, {}, execute));
    await expect(
      collect(replay.open('opaque', scope, { after_sequence: 0 }, execute)),
    ).rejects.toThrow('AI_STREAM_RECONCILE_REQUIRED');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('disconnect aborts cooperative work but drains its uncertain-effect checkpoint to replay', async () => {
    const replay = new ChatStreamReplay<Frame>();
    const client = new AbortController();
    let persisted = false;
    const execute = jest.fn(async function* (signal: AbortSignal) {
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      persisted = true;
      yield {
        type: 'text',
        content: 'El efecto sigue pendiente de verificación.',
      };
      yield { type: 'done' };
    });
    const iterator = replay.open('opaque', scope, {}, execute, client.signal);
    await iterator.next();
    client.abort();
    await collect(iterator);
    const resumed = await collect(
      replay.open('opaque', scope, { after_sequence: 1 }, execute),
    );
    expect(persisted).toBe(true);
    expect(resumed[0].content).toContain('pendiente');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  describe('a turn that outlives its connection (`detach`)', () => {
    const gated = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const signals: { turn?: AbortSignal; speech?: AbortSignal } = {};
      const execute = jest.fn(async function* (
        turn: AbortSignal,
        _checkpoint: unknown,
        speech: AbortSignal,
      ) {
        Object.assign(signals, { turn, speech });
        yield { type: 'text', content: 'antes' };
        await gate;
        yield { type: 'text', content: 'después' };
        yield { type: 'done' };
      });
      return { release, signals, execute };
    };

    it('keeps working after the reader leaves and is read whole on return', async () => {
      const replay = new ChatStreamReplay<Frame>();
      const { release, signals, execute } = gated();
      const client = new AbortController();
      const reader = replay.open('t', scope, {}, execute, client.signal, {
        detach: true,
      });
      await reader.next();
      await reader.next();
      const left = reader.next();
      client.abort();
      expect((await left).done).toBe(true);
      expect(signals.turn?.aborted).toBe(false);
      release();
      const resumed = await collect(
        replay.open('t', scope, { after_sequence: 2 }, execute, undefined, {
          detach: true,
        }),
      );
      expect(resumed.map((frame) => frame.content ?? frame.type)).toEqual([
        'después',
        'done',
      ]);
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('silences the voice a moment after nobody listens, never the turn; coming back in time keeps it', async () => {
      jest.useFakeTimers();
      try {
        const replay = new ChatStreamReplay<Frame>();
        const { release, signals, execute } = gated();
        const leave = async (cursor?: number) => {
          const client = new AbortController();
          const reader = replay.open(
            't',
            scope,
            cursor === undefined ? {} : { after_sequence: cursor },
            execute,
            client.signal,
            { detach: true },
          );
          if (cursor === undefined) {
            await reader.next();
            await reader.next();
          }
          const pending = reader.next();
          client.abort();
          await pending;
        };
        await leave();
        jest.advanceTimersByTime(2_000);
        await leave(2);
        jest.advanceTimersByTime(2_000);
        expect(signals.speech?.aborted).toBe(false);
        jest.advanceTimersByTime(1_500);
        expect(signals.speech?.aborted).toBe(true);
        expect(signals.turn?.aborted).toBe(false);
        release();
      } finally {
        jest.useRealTimers();
      }
    });

    it('QUI-1541: silencing cuts the voice at once, also after the turn ended, only in its conversation', async () => {
      const replay = new ChatStreamReplay<Frame>();
      let speech!: AbortSignal;
      let turn!: AbortSignal;
      await collect(
        replay.open('opaque', scope, {}, async function* (signal, _checkpoint, voice) {
          turn = signal;
          speech = voice;
          yield { type: 'done' };
        }),
      );
      expect(replay.silence('opaque', 99)).toBe(false);
      expect(speech.aborted).toBe(false);
      expect(replay.silence('opaque', 7)).toBe(true);
      expect(speech.aborted).toBe(true);
      expect(turn.aborted).toBe(false);
    });

    it('a turn that started alone is attached from zero once, without running again', async () => {
      const replay = new ChatStreamReplay<Frame>();
      const execute = run();
      const nobody = new AbortController();
      nobody.abort();
      await collect(
        replay.open('t', scope, {}, execute, nobody.signal, {
          detach: true,
          unattended: true,
        }),
      );
      const frames = await collect(
        replay.open('t', scope, {}, execute, undefined, { detach: true }),
      );
      expect(frames.at(-1)?.type).toBe('done');
      await expect(
        collect(replay.open('t', scope, {}, execute)),
      ).rejects.toThrow('AI_STREAM_CURSOR_REQUIRED');
      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  it('delivers all audio frames to an active live reader even when total audio bytes exceed limits.bytes', async () => {
    const replay = new ChatStreamReplay<Frame & { audio_base64?: string }>({
      sessions: 2,
      frames: 16,
      bytes: 500,
      ttlMs: 1000,
    });
    const chunk = 'A'.repeat(220);
    const execute = jest.fn(async function* () {
      yield { type: 'audio', audio_base64: `${chunk}-0` };
      yield { type: 'audio', audio_base64: `${chunk}-1` };
      yield { type: 'audio', audio_base64: `${chunk}-2` };
      yield { type: 'audio', audio_base64: `${chunk}-3` };
      yield { type: 'done' };
    });

    const delivered = await collect(replay.open('audio-turn', scope, {}, execute));
    const audioFrames = delivered.filter((f) => f.type === 'audio');
    expect(audioFrames).toHaveLength(4);
    expect(delivered.at(-1)?.type).toBe('done');
  });
});

describe('a failed producer leaves a frame the browser can act on', () => {
  const failing = (error: unknown) =>
    // eslint-disable-next-line require-yield
    jest.fn(async function* (): AsyncGenerator<Frame> {
      throw error;
    });

  it('forwards an objective refusal with its code and human message', async () => {
    const { ConflictException } = await import('@nestjs/common');
    const replay = new ChatStreamReplay<Frame>();
    const frames = await collect(
      replay.open(
        'refused',
        scope,
        {},
        failing(
          new ConflictException({
            error_code: 'AI_OBJECTIVE_REQUIRES_RESUME',
            message:
              'No pude confirmar si el último cambio se aplicó. Revisa ese registro antes de pedir otro cambio, o inicia una conversación nueva.',
          }),
        ),
      ),
    );
    expect(frames.at(-1)).toMatchObject({
      type: 'error',
      error_code: 'AI_OBJECTIVE_REQUIRES_RESUME',
      error: expect.stringContaining('No pude confirmar'),
    });
  });

  it('shows the generic interruption for any other fault and logs it', async () => {
    const { Logger } = await import('@nestjs/common');
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const replay = new ChatStreamReplay<Frame>();
    const frames = await collect(
      replay.open(
        'fault',
        scope,
        {},
        failing(new Error('connect ECONNREFUSED 10.0.0.1:5432')),
      ),
    );
    const last = frames.at(-1) as Frame & {
      error?: string;
      error_code?: string;
    };
    expect(last.type).toBe('error');
    expect(last.error).toContain('La respuesta se interrumpió');
    expect(last.error).not.toContain('ECONNREFUSED');
    expect(last.error_code).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ECONNREFUSED'));
    log.mockRestore();
  });
});

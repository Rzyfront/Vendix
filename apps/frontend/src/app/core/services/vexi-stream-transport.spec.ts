import {
  replayEventSource,
  isPersistedStreamReply,
  replayStreamUrl,
  VexiReplayCursor,
  VexiStreamTransportError,
} from './vexi-stream-transport';

class Source {
  onerror: (() => void) | null = null;
  close = jasmine.createSpy('close');
  private listener?: (event: MessageEvent) => void;
  addEventListener(_type: string, listener: (event: MessageEvent) => void) {
    this.listener = listener;
  }
  frame(frame: unknown) {
    this.listener?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}
type Frame = { type: string; content?: string; replay?: VexiReplayCursor };
const replay = (sequence: number): VexiReplayCursor => ({
  stream_id: 'opaque',
  sequence,
  objective_id: 'objective',
  checkpoint: 4,
});
describe('H frontend SSE replay/cancellation', () => {
  beforeEach(() => jasmine.clock().install());
  afterEach(() => jasmine.clock().uninstall());
  function fixture(supported = false) {
    const sources: Source[] = [];
    const urls: string[] = [];
    const frames: Frame[] = [];
    const errors: unknown[] = [];
    const subscription = replayEventSource<Frame>(
      'opaque',
      (cursor) => replayStreamUrl('/stream?stream_id=opaque', cursor),
      supported,
      (url) => {
        urls.push(url);
        const source = new Source();
        sources.push(source);
        return source as unknown as EventSource;
      },
    ).subscribe({
      next: (frame) => frames.push(frame),
      error: (error) => errors.push(error),
    });
    return { sources, urls, frames, errors, subscription };
  }
  it('G invalidates a spoken challenge on drop and before transport reattach', () => {
    const sources: Source[] = [];
    const discontinuity = jasmine.createSpy('discontinuity');
    const subscription = replayEventSource<Frame>(
      'opaque',
      () => '/stream',
      true,
      () => {
        const source = new Source();
        sources.push(source);
        return source as unknown as EventSource;
      },
      discontinuity,
    ).subscribe();
    sources[0].onerror?.();
    expect(discontinuity).toHaveBeenCalledTimes(1);
    jasmine.clock().tick(150);
    expect(discontinuity).toHaveBeenCalledTimes(2);
    expect(sources).toHaveSize(2);
    subscription.unsubscribe();
  });
  it('reconnects only the same opaque stream with objective/checkpoint/sequence and drops duplicate frames', () => {
    const test = fixture();
    test.sources[0].frame({ type: 'progress', replay: replay(1) });
    test.sources[0].frame({ type: 'tool_call', replay: replay(2) });
    test.sources[0].onerror?.();
    expect(test.sources[0].close).toHaveBeenCalled();
    jasmine.clock().tick(150);
    expect(test.urls[1]).toContain(
      'stream_id=opaque&after_sequence=2&objective_id=objective&checkpoint=4',
    );
    test.sources[1].frame({ type: 'tool_call', replay: replay(2) });
    test.sources[1].frame({
      type: 'text',
      content: 'Verificado.',
      replay: replay(3),
    });
    test.sources[1].frame({ type: 'done', replay: replay(4) });
    expect(test.frames.map((frame) => frame.type)).toEqual([
      'progress',
      'tool_call',
      'text',
      'done',
    ]);
    expect(test.subscription.closed).toBe(true);
    expect(test.sources[1].close).toHaveBeenCalled();
  });
  it('attaches to a running turn and accepts a merged frame only when nothing is missing', () => {
    const urls: string[] = [];
    const source = new Source();
    const frames: Frame[] = [];
    const errors: unknown[] = [];
    replayEventSource<Frame>(
      'opaque',
      (cursor) => replayStreamUrl('/stream?stream_id=opaque', cursor),
      true,
      (url) => {
        urls.push(url);
        return source as unknown as EventSource;
      },
      undefined,
      { stream_id: 'opaque', sequence: 0 },
    ).subscribe({
      next: (frame) => frames.push(frame),
      error: (error) => errors.push(error),
    });
    expect(urls[0]).toContain('after_sequence=0');
    source.frame({ type: 'text', replay: { ...replay(5), from: 1 } });
    source.frame({ type: 'text', replay: { ...replay(9), from: 6 } });
    expect(frames).toHaveSize(2);
    source.frame({ type: 'text', replay: { ...replay(12), from: 11 } });
    expect(frames).toHaveSize(2);
    expect(errors).toHaveSize(1);
  });
  it('knows H from handshake even when the initial socket dies before its first frame', () => {
    const test = fixture(true);
    for (let attempt = 0; attempt < 3; attempt++) {
      test.sources[attempt].onerror?.();
      jasmine.clock().tick(150);
    }
    expect(test.sources).toHaveSize(3);
    expect(test.urls.slice(1)).toEqual([
      '/stream?stream_id=opaque&after_sequence=0',
      '/stream?stream_id=opaque&after_sequence=0',
    ]);
    expect(test.errors[0]).toBeInstanceOf(VexiStreamTransportError);
    expect((test.errors[0] as VexiStreamTransportError).replaySupported).toBe(
      true,
    );
  });
  it('leaves OFF legacy drops to reconciliation, never implicit EventSource retries', () => {
    const test = fixture();
    test.sources[0].onerror?.();
    jasmine.clock().tick(10000);
    expect(test.sources).toHaveSize(1);
    expect((test.errors[0] as VexiStreamTransportError).replaySupported).toBe(
      false,
    );
    expect(test.sources[0].close).toHaveBeenCalled();
  });
  it('unsubscribe closes the source, cancels reconnect timers and suppresses late frames', () => {
    const test = fixture(true);
    test.sources[0].onerror?.();
    test.subscription.unsubscribe();
    jasmine.clock().tick(10000);
    test.sources[0].frame({ type: 'tool_call', replay: replay(1) });
    expect(test.sources).toHaveSize(1);
    expect(test.frames).toEqual([]);
    expect(test.sources[0].close).toHaveBeenCalled();
  });
  [
    { ...replay(1), stream_id: 'other' },
    replay(3),
    { ...replay(1), sequence: 0.5 },
  ].forEach((cursor, index) => {
    it(
      'rejects alien/gapped/invalid cursor without rendering or dispatching' +
        ' (caso ' +
        index +
        ')',
      () => {
        const test = fixture(true);
        test.sources[0].frame({ type: 'tool_call', replay: cursor });
        expect(test.frames).toEqual([]);
        expect(test.errors).toHaveSize(1);
        expect(test.sources[0].close).toHaveBeenCalled();
      },
    );
  });
  it('tolerates a scoped replay reconciliation error without retrying inference', () => {
    const test = fixture(true);
    test.sources[0].frame({
      type: 'error',
      error: 'AI_STREAM_RECONCILE_REQUIRED',
    });
    expect(test.subscription.closed).toBe(true);
    expect(test.errors).toEqual([]);
    expect(test.frames).toHaveSize(1);
    expect(test.sources).toHaveSize(1);
  });
  it('never adds prompts, tool args or tokens from cursor metadata to stream URLs', () => {
    expect(
      replayStreamUrl('/stream?stream_id=opaque', {
        ...replay(2),
        content: 'private prompt',
        arguments: { password: 'secret' },
      } as VexiReplayCursor),
    ).toBe(
      '/stream?stream_id=opaque&after_sequence=2&objective_id=objective&checkpoint=4',
    );
  });
  it('reconciles only the exact H turn, never an older assistant message', () => {
    expect(
      isPersistedStreamReply(
        { role: 'assistant', metadata: { stream_id: 'old' } },
        'current',
      ),
    ).toBe(false);
    expect(isPersistedStreamReply({ role: 'assistant' }, 'current')).toBe(
      false,
    );
    expect(
      isPersistedStreamReply(
        { role: 'user', metadata: { stream_id: 'current' } },
        'current',
      ),
    ).toBe(false);
    expect(
      isPersistedStreamReply(
        { role: 'assistant', metadata: { stream_id: 'current' } },
        'current',
      ),
    ).toBe(true);
    expect(isPersistedStreamReply({ role: 'assistant' })).toBe(true);
  });
  it('supports async getUrl so each replay reconnect requests a fresh stream ticket', async () => {
    let ticket = 0;
    const sources: Source[] = [];
    const urls: string[] = [];
    const subscription = replayEventSource<Frame>(
      'opaque',
      async (cursor) =>
        replayStreamUrl(
          `/stream?stream_id=opaque&stream_ticket=ticket-${++ticket}`,
          cursor,
        ),
      true,
      (url) => {
        urls.push(url);
        const source = new Source();
        sources.push(source);
        return source as unknown as EventSource;
      },
    ).subscribe();

    await Promise.resolve();
    expect(urls).toEqual(['/stream?stream_id=opaque&stream_ticket=ticket-1']);

    sources[0].onerror?.();
    jasmine.clock().tick(150);
    await Promise.resolve();
    expect(urls[1]).toBe(
      '/stream?stream_id=opaque&stream_ticket=ticket-2&after_sequence=0',
    );
    subscription.unsubscribe();
  });
});

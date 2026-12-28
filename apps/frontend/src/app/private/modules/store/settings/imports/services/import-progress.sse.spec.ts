import { TestBed } from '@angular/core/testing';

import { ImportProgressSse, type ImportProgressSignal, parseImportProgress } from './import-progress.sse';
import { NotificationsApiService } from '../../../../../../core/services/notifications.service';

class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  close(): void {
    this.closed = true;
  }
}

describe('ImportProgressSse (u5-01, §13.1)', () => {
  it('solo deja pasar import.progress del import pedido', () => {
    expect(parseImportProgress({ type: 'import.progress', public_id: 'a', status: 'analyzing', percent: 58.4 }, 'a')?.percent).toBe(58);
    expect(parseImportProgress({ type: 'import.progress', public_id: 'b', status: 'analyzing' }, 'a')).toBeNull();
    expect(parseImportProgress({ type: 'order.created', public_id: 'a', status: 'analyzing' }, 'a')).toBeNull();
    expect(parseImportProgress({ type: 'import.progress', public_id: 'a', status: 'nope' }, 'a')).toBeNull();
  });

  it('abre el stream con ticket, emite eventos y cierra al desuscribirse', async () => {
    const sources: FakeEventSource[] = [];
    TestBed.configureTestingModule({
      providers: [{ provide: NotificationsApiService, useValue: { getSseUrl: () => Promise.resolve('/stream?t=1') } }],
    });
    const sse = TestBed.inject(ImportProgressSse);
    sse.useFactory(() => {
      const source = new FakeEventSource();
      sources.push(source);
      return source as unknown as EventSource;
    });
    const seen: ImportProgressSignal[] = [];
    const sub = sse.watch('a').subscribe((signal) => seen.push(signal));
    await Promise.resolve();
    await Promise.resolve();
    sources[0].onopen?.();
    sources[0].onmessage?.(
      new MessageEvent('message', { data: JSON.stringify({ type: 'import.progress', public_id: 'a', status: 'analyzing', percent: 10 }) }),
    );
    sources[0].onmessage?.(new MessageEvent('message', { data: '{"type":"notification"}' }));
    expect(seen.map((signal) => signal.kind)).toEqual(['open', 'event']);
    sources[0].onerror?.();
    expect(seen[2]).toEqual({ kind: 'error', failures: 1 });
    sub.unsubscribe();
    expect(sources[0].closed).toBeTrue();
  });

  describe('varios mirando (u5-42)', () => {
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };
    const setup = () => {
      const sources: FakeEventSource[] = [];
      TestBed.configureTestingModule({
        providers: [{ provide: NotificationsApiService, useValue: { getSseUrl: () => Promise.resolve('/stream?t=1') } }],
      });
      const sse = TestBed.inject(ImportProgressSse);
      sse.useFactory(() => {
        const source = new FakeEventSource();
        sources.push(source);
        return source as unknown as EventSource;
      });
      const watch = (id: string) => {
        const seen: ImportProgressSignal[] = [];
        return { seen, sub: sse.watch(id).subscribe((signal) => seen.push(signal)) };
      };
      return { sources, watch, open: () => sources.filter((s) => !s.closed).length };
    };

    it('la misma importación: una conexión para todos, y ninguna cuando nadie la usa', async () => {
      const { sources, watch, open } = setup();
      const first = watch('a');
      const second = watch('a');
      await settle();
      expect(sources.length).toBe(1);
      sources[0].onopen?.();
      const late = watch('a');
      // Not while subscribing: it may be inside an effect.
      expect(late.seen).toEqual([]);
      await settle();
      // Who joins later knows it is connected, or it would keep polling.
      expect(late.seen).toEqual([{ kind: 'open' }]);
      sources[0].onmessage?.(
        new MessageEvent('message', { data: JSON.stringify({ type: 'import.progress', public_id: 'a', status: 'applying', percent: 40 }) }),
      );
      for (const { seen } of [first, second, late]) expect(seen.map((signal) => signal.kind)).toEqual(['open', 'event']);

      first.sub.unsubscribe();
      first.sub.unsubscribe();
      second.sub.unsubscribe();
      expect(open()).toBe(1);
      late.sub.unsubscribe();
      expect(open()).toBe(0);

      const again = watch('a');
      await settle();
      expect(sources.length).toBe(2);
      expect(again.seen).toEqual([]);
      again.sub.unsubscribe();
      expect(open()).toBe(0);
    });

    it('otra importación tiene su propia conexión, y quien llega durante una caída lo sabe', async () => {
      const { sources, watch, open } = setup();
      const a = watch('a');
      const b = watch('b');
      await settle();
      expect(sources.length).toBe(2);
      sources[0].onerror?.();
      const late = watch('a');
      await settle();
      expect(late.seen).toEqual([{ kind: 'error', failures: 1 }]);
      expect(b.seen).toEqual([]);
      for (const { sub } of [a, b, late]) sub.unsubscribe();
      expect(open()).toBe(0);
    });
  });
});

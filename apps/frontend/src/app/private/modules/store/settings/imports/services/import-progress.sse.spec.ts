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
});

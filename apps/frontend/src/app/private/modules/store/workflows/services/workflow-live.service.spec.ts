import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import { WorkflowLiveEvent } from '../interfaces/workflow-board.interfaces';
import { LIVE_DEBOUNCE_MS, WorkflowLiveService } from './workflow-live.service';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, Array<(m: MessageEvent) => void>>();
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, cb: (m: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: unknown): void {
    (this.listeners.get(type) ?? []).forEach((cb) => cb({ data } as MessageEvent));
  }
}

describe('WorkflowLiveService', () => {
  let service: WorkflowLiveService;
  let ticketCounter: number;
  let streamUrlSpy: jasmine.Spy;
  const realEventSource = window.EventSource;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate();
    FakeEventSource.instances = [];
    ticketCounter = 0;
    (window as unknown as { EventSource: unknown }).EventSource = FakeEventSource;
    streamUrlSpy = jasmine
      .createSpy('streamUrl')
      .and.callFake((url: string) =>
        Promise.resolve(`${url}?stream_ticket=ticket-${++ticketCounter}`),
      );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: StreamTicketService,
          useValue: {
            streamUrl: streamUrlSpy,
            isAuthError: (err: unknown) =>
              typeof err === 'object' &&
              err !== null &&
              'status' in err &&
              ((err as { status?: unknown }).status === 401 ||
                (err as { status?: unknown }).status === 403),
          },
        },
      ],
    });
    service = TestBed.inject(WorkflowLiveService);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    (window as unknown as { EventSource: unknown }).EventSource = realEventSource;
  });

  it('abre un solo EventSource con stream_ticket efímero y lo cierra cuando no quedan suscriptores', async () => {
    const a = service.events$.subscribe();
    const b = service.events$.subscribe();
    await flush();
    expect(FakeEventSource.instances.length).toBe(1);
    expect(FakeEventSource.instances[0].url).toContain('/store/workflows/live/stream?stream_ticket=ticket-1');
    expect(FakeEventSource.instances[0].url).not.toContain('token=');
    a.unsubscribe();
    expect(FakeEventSource.instances[0].closed).toBeFalse();
    b.unsubscribe();
    expect(FakeEventSource.instances[0].closed).toBeTrue();
  });

  it('emite los eventos con ids y descarta los mal formados', async () => {
    const seen: WorkflowLiveEvent[] = [];
    const sub = service.events$.subscribe((e) => seen.push(e));
    await flush();
    const es = FakeEventSource.instances[0];
    es.emit('workflow', JSON.stringify({ instance_id: 5, task_id: 8, kind: 'task' }));
    es.emit('workflow', 'no json');
    es.emit('workflow', JSON.stringify({ instance_id: '5', kind: 'event' }));
    es.emit('workflow', JSON.stringify({ instance_id: 5, kind: 'otro' }));
    expect(seen).toEqual([{ kind: 'task', instance_id: 5, task_id: 8 }]);
    sub.unsubscribe();
  });

  it('reconecta con espera pidiendo ticket nuevo y avisa resync al reabrir', async () => {
    const seen: WorkflowLiveEvent[] = [];
    const sub = service.events$.subscribe((e) => seen.push(e));
    await flush();
    FakeEventSource.instances[0].onerror?.();
    expect(FakeEventSource.instances[0].closed).toBeTrue();
    expect(FakeEventSource.instances.length).toBe(1);
    jasmine.clock().tick(1000);
    await flush();
    expect(FakeEventSource.instances.length).toBe(2);
    expect(FakeEventSource.instances[1].url).toContain('stream_ticket=ticket-2');
    FakeEventSource.instances[1].onopen?.();
    expect(seen).toEqual([{ kind: 'resync', instance_id: null }]);
    sub.unsubscribe();
  });

  it('changes() filtra por la solicitud y junta ráfagas en una sola lectura', async () => {
    const seen: WorkflowLiveEvent[] = [];
    const sub = service.changes((e) => e.instance_id === 5).subscribe((e) => seen.push(e));
    await flush();
    const es = FakeEventSource.instances[0];
    es.emit('workflow', JSON.stringify({ instance_id: 9, kind: 'event' }));
    es.emit('workflow', JSON.stringify({ instance_id: 5, kind: 'event' }));
    es.emit('workflow', JSON.stringify({ instance_id: 5, kind: 'task', task_id: 1 }));
    jasmine.clock().tick(LIVE_DEBOUNCE_MS);
    expect(seen.length).toBe(1);
    expect(seen[0].instance_id).toBe(5);
    sub.unsubscribe();
  });
});

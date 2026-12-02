import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { StreamTicketService } from '../../../../../core/services/stream-ticket.service';
import {
  VexDesignChatService,
  VexDesignStreamChunk,
  supportsVexDesignChat,
} from './vex-design-chat.service';

class FakeEventSource {
  private readonly listeners = new Map<string, Array<(event: MessageEvent) => void>>();
  onerror: ((event: Event) => void) | null = null;
  closed = false;
  closeCalls = 0;

  constructor(public readonly url: string) {}

  addEventListener(type: string, listener: (event: MessageEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, data: unknown): void {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data: payload } as MessageEvent);
    }
  }

  triggerError(): void {
    this.onerror?.(new Event('error'));
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }
}

describe('VexDesignChatService · ciclo de vida de EventSource (F4)', () => {
  let service: VexDesignChatService;
  let streamUrlSpy: jasmine.Spy;

  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  beforeEach(() => {
    streamUrlSpy = jasmine
      .createSpy('streamUrl')
      .and.callFake(
        (path: string, extra?: Record<string, string | number>) => {
          const params = new URLSearchParams();
          if (extra) {
            for (const [k, v] of Object.entries(extra)) {
              params.set(k, String(v));
            }
          }
          params.set('stream_ticket', 'ticket-test-123');
          return Promise.resolve(`${path}?${params.toString()}`);
        },
      );

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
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
    service = TestBed.inject(VexDesignChatService);
  });

  it('emite frames y cierra EventSource y completa el stream al recibir done', async () => {
    let fakeSource!: FakeEventSource;
    const chunks: VexDesignStreamChunk[] = [];
    let completed = false;

    service
      .streamDesign('product_page', 42, 'stream-done', (url) => {
        fakeSource = new FakeEventSource(url);
        return fakeSource as unknown as EventSource;
      })
      .subscribe({
        next: (c) => chunks.push(c),
        complete: () => (completed = true),
      });

    await flush();

    expect(fakeSource.url).toContain('/store/apps/design-chat/product_page/stream');
    expect(fakeSource.url).toContain('conversation_id=42');
    expect(fakeSource.url).toContain('stream_id=stream-done');
    expect(fakeSource.url).toContain('stream_ticket=ticket-test-123');
    expect(fakeSource.url).not.toContain('token=');

    fakeSource.emit('ai-chunk', { type: 'text', content: 'Listo' });
    fakeSource.emit('ai-chunk', { type: 'done' });
    // Un evento posterior tras el cierre no debe re-emitirse.
    fakeSource.emit('ai-chunk', { type: 'text', content: 'tardío' });

    expect(chunks.map((c) => c.type)).toEqual(['text', 'done']);
    expect(completed).toBe(true);
    expect(fakeSource.closed).toBe(true);
    expect(fakeSource.closeCalls).toBe(1);
  });

  it('emite el frame error, cierra EventSource y completa el observable', async () => {
    let fakeSource!: FakeEventSource;
    const chunks: VexDesignStreamChunk[] = [];
    let completed = false;

    service
      .streamDesign('booking', 9, 'stream-err-frame', (url) => {
        fakeSource = new FakeEventSource(url);
        return fakeSource as unknown as EventSource;
      })
      .subscribe({
        next: (c) => chunks.push(c),
        complete: () => (completed = true),
      });

    await flush();

    fakeSource.emit('ai-chunk', {
      type: 'error',
      error: 'El stream no corresponde a esta app.',
    });

    expect(chunks).toEqual([
      { type: 'error', error: 'El stream no corresponde a esta app.' },
    ]);
    expect(completed).toBe(true);
    expect(fakeSource.closed).toBe(true);
    expect(fakeSource.closeCalls).toBe(1);
  });

  it('cierra EventSource y propaga error cuando dispara source.onerror', async () => {
    let fakeSource!: FakeEventSource;
    const errors: Error[] = [];

    service
      .streamDesign('service_page', 12, 'stream-net-err', (url) => {
        fakeSource = new FakeEventSource(url);
        return fakeSource as unknown as EventSource;
      })
      .subscribe({
        error: (err: Error) => errors.push(err),
      });

    await flush();

    fakeSource.triggerError();
    // Un segundo onerror tras cerrar no debe volver a cerrar ni fallar.
    fakeSource.triggerError();

    expect(errors.length).toBe(1);
    expect(errors[0].message).toContain('interrumpió la conexión');
    expect(fakeSource.closed).toBe(true);
    expect(fakeSource.closeCalls).toBe(1);
  });

  it('cierra EventSource al desuscribirse (botón Detener / destrucción)', async () => {
    let fakeSource!: FakeEventSource;
    const chunks: VexDesignStreamChunk[] = [];

    const sub = service
      .streamDesign('product_page', 55, 'stream-unsub', (url) => {
        fakeSource = new FakeEventSource(url);
        return fakeSource as unknown as EventSource;
      })
      .subscribe({
        next: (c) => chunks.push(c),
      });

    await flush();

    fakeSource.emit('ai-chunk', { type: 'text', content: 'Parcial' });
    sub.unsubscribe();
    fakeSource.emit('ai-chunk', { type: 'text', content: 'Después de detener' });

    expect(chunks).toEqual([{ type: 'text', content: 'Parcial' }]);
    expect(fakeSource.closed).toBe(true);
    expect(fakeSource.closeCalls).toBe(1);
  });

  it('cierra EventSource y falla si el servidor envía JSON malformado', async () => {
    let fakeSource!: FakeEventSource;
    const errors: Error[] = [];

    service
      .streamDesign('product_page', 55, 'stream-bad-json', (url) => {
        fakeSource = new FakeEventSource(url);
        return fakeSource as unknown as EventSource;
      })
      .subscribe({
        error: (err: Error) => errors.push(err),
      });

    await flush();

    fakeSource.emit('ai-chunk', '{no-es-json');

    expect(errors[0]?.message).toContain('no válida');
    expect(fakeSource.closed).toBe(true);
  });

  it('falla sin abrir EventSource cuando el ticket responde 401', async () => {
    streamUrlSpy.and.returnValue(Promise.reject({ status: 401 }));
    const createSpy = jasmine.createSpy('createSource');
    const errors: Error[] = [];

    service
      .streamDesign('product_page', 55, 'stream-no-auth', createSpy)
      .subscribe({
        error: (err: Error) => errors.push(err),
      });

    await flush();

    expect(createSpy).not.toHaveBeenCalled();
    expect(errors[0]?.message).toContain('Sesión no válida');
  });
});

describe('VexDesignChatService · stream-intent con fotos (S8)', () => {
  let service: VexDesignChatService;
  let http: HttpTestingController;
  const draft = { schema_version: 1, hero: { title: 'x' }, blocks: [] } as never;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: StreamTicketService, useValue: { streamUrl: () => Promise.resolve('') } },
      ],
    });
    service = TestBed.inject(VexDesignChatService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const intentRequest = () => http.expectOne((r) => r.url.endsWith('/product_page/stream-intent'));

  it('envía media_ids solo cuando hay fotos', () => {
    service.createStreamIntent('product_page', { content: 'hola', draft, mediaIds: [4, 9] }).subscribe();
    const req = intentRequest();
    expect(req.request.body.media_ids).toEqual([4, 9]);
    req.flush({ data: {} });
  });

  it('no incluye media_ids si no hay fotos o la lista está vacía', () => {
    service.createStreamIntent('product_page', { content: 'hola', draft }).subscribe();
    const a = intentRequest();
    expect('media_ids' in a.request.body).toBeFalse();
    a.flush({ data: {} });

    service.createStreamIntent('product_page', { content: 'hola', draft, mediaIds: [] }).subscribe();
    const b = intentRequest();
    expect('media_ids' in b.request.body).toBeFalse();
    b.flush({ data: {} });
  });
});

describe('supportsVexDesignChat', () => {
  it('admits landing, the page apps and the store home, never the online store', () => {
    expect(supportsVexDesignChat('landing')).toBeTrue();
    expect(supportsVexDesignChat('product_page')).toBeTrue();
    expect(supportsVexDesignChat('service_page')).toBeTrue();
    expect(supportsVexDesignChat('booking')).toBeTrue();
    expect(supportsVexDesignChat('store_home')).toBeTrue();
    expect(supportsVexDesignChat('ecommerce')).toBeFalse();
  });
});

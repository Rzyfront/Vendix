import { TestBed } from '@angular/core/testing';
import { StreamTicketService } from '../../../../../../core/services/stream-ticket.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  PRODUCTION_RECONNECT_WINDOW_MS,
  ProductionSseService,
  ProductionStreamSignal,
} from './production-sse.service';

/**
 * S21 (release #1134): el stream de producción no insiste sin permiso.
 *  - `canStream` sigue el permiso dual del backend (OR);
 *  - un 401/403 lo detiene sin reconectar ni pasar a polling;
 *  - un fallo de red sí reconecta;
 *  - en modo manual vuelve a vivo al recuperar la red o el foco.
 * `EventSource` y el sondeo de estado se sustituyen: no hay red real.
 */
describe('ProductionSseService — S21', () => {
  let service: ProductionSseService;
  let instances: EventSourceStub[];
  let permissions: string[];
  let ticketCounter: number;
  let streamUrlSpy: jasmine.Spy;

  class EventSourceStub {
    onopen: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: unknown) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    close = jasmine.createSpy('close');
    constructor(public url: string) {
      instances.push(this);
    }
  }

  /** Deja correr las promesas pendientes (ticket y sondeo de estado son asíncronos). */
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  const probe = (status: number | null) =>
    spyOn(service as unknown as { probeStatus: () => Promise<number | null> }, 'probeStatus').and.resolveTo(status);

  beforeEach(() => {
    instances = [];
    permissions = [];
    ticketCounter = 0;
    (globalThis as unknown as { EventSource: unknown }).EventSource = EventSourceStub;
    streamUrlSpy = jasmine
      .createSpy('streamUrl')
      .and.callFake((url: string) =>
        Promise.resolve(`${url}?stream_ticket=ticket-${++ticketCounter}`),
      );
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthFacade,
          useValue: {
            hasAnyPermission: (list: string[]) => list.some((p) => permissions.includes(p)),
          },
        },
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
    service = TestBed.inject(ProductionSseService);
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(0));
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    service.ngOnDestroy();
    delete (globalThis as unknown as { EventSource?: unknown }).EventSource;
  });

  it('canStream: sin permisos de producción no se debe abrir el stream', () => {
    expect(service.canStream()).toBeFalse();
    expect(service.canStream('manufacturing')).toBeFalse();
  });

  it('canStream: cualquiera de los dos permisos de lectura abre el stream de restaurante', () => {
    permissions = ['store:production_orders:read'];
    expect(service.canStream()).toBeTrue();
    permissions = ['store:manufacturing:orders:read'];
    expect(service.canStream()).toBeTrue();
    expect(service.canStream('manufacturing')).toBeTrue();
    permissions = ['store:production_orders:read'];
    expect(service.canStream('manufacturing')).toBeFalse();
  });

  it('un 403 detiene el stream: no reconecta ni pasa a polling', async () => {
    probe(403);
    const signals: ProductionStreamSignal[] = [];
    service.signals$.subscribe((s) => signals.push(s));
    const release = service.acquire();
    await flush();
    expect(instances.length).toBe(1);
    expect(instances[0].url).toContain('stream_ticket=ticket-1');
    expect(instances[0].url).not.toContain('token=');

    instances[0].onerror?.();
    await flush();

    expect(service.forbidden()).toBeTrue();
    expect(service.connectionState()).toBe('closed');
    jasmine.clock().tick(PRODUCTION_RECONNECT_WINDOW_MS + 60_000);
    await flush();
    expect(instances.length).toBe(1);
    expect(service.mode()).toBe('live');
    expect(signals.filter((s) => s.type === 'refresh').length).toBe(0);
    release();
  });

  it('un 401 también lo detiene', async () => {
    probe(401);
    const release = service.acquire();
    await flush();
    instances[0].onerror?.();
    await flush();
    jasmine.clock().tick(60_000);
    await flush();
    expect(service.forbidden()).toBeTrue();
    expect(instances.length).toBe(1);
    release();
  });

  it('un 401 al pedir el ticket también lo detiene sin abrir EventSource', async () => {
    streamUrlSpy.and.returnValue(Promise.reject({ status: 401 }));
    const release = service.acquire();
    await flush();
    expect(service.forbidden()).toBeTrue();
    expect(service.connectionState()).toBe('closed');
    expect(instances.length).toBe(0);
    release();
  });

  it('un fallo de red (sin status) sí reconecta con backoff pidiendo ticket nuevo', async () => {
    probe(null);
    const release = service.acquire();
    await flush();
    instances[0].onerror?.();
    await flush();
    expect(service.forbidden()).toBeFalse();
    jasmine.clock().tick(1_000);
    await flush();
    expect(instances.length).toBe(2);
    expect(instances[1].url).toContain('stream_ticket=ticket-2');
    release();
  });

  it('en modo manual vuelve a vivo al recuperar la red', async () => {
    probe(null);
    const signals: ProductionStreamSignal[] = [];
    service.signals$.subscribe((s) => signals.push(s));
    const release = service.acquire();
    await flush();
    instances[0].onerror?.();
    await flush();
    jasmine.clock().tick(1_000);
    await flush();
    expect(instances.length).toBe(2);

    // Pasada la ventana de reconexión, el siguiente fallo cae a polling.
    jasmine.clock().mockDate(new Date(PRODUCTION_RECONNECT_WINDOW_MS + 2_000));
    instances[1].onerror?.();
    await flush();
    expect(service.mode()).toBe('manual');
    expect(signals.some((s) => s.type === 'refresh')).toBeTrue();

    window.dispatchEvent(new Event('online'));
    await flush();
    expect(instances.length).toBe(3);
    instances[2].onopen?.();
    expect(service.mode()).toBe('live');
    expect(service.connectionState()).toBe('open');
    release();
  });

  it('en modo manual también vuelve a vivo al recuperar el foco', async () => {
    probe(null);
    const release = service.acquire();
    await flush();
    instances[0].onerror?.();
    await flush();
    jasmine.clock().tick(1_000);
    await flush();
    jasmine.clock().mockDate(new Date(PRODUCTION_RECONNECT_WINDOW_MS + 2_000));
    instances[1].onerror?.();
    await flush();
    expect(service.mode()).toBe('manual');

    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(instances.length).toBe(3);
    release();
  });
});

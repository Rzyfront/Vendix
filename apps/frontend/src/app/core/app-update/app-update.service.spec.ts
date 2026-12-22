import { TestBed } from '@angular/core/testing';
import { NavigationError, Router } from '@angular/router';
import { Subject } from 'rxjs';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AppUpdateService, NOTICE_VISIBLE_MS } from './app-update.service';
import { UnsavedWorkService } from './unsaved-work.service';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const MIN = 60_000;
const shell = (version: string) =>
  `<html><head><meta name="vendix-app-version" content="${version}"></head><body><script src="main-X.js"></script></body></html>`;
const chunkError = () => new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js');

/** Sin `Response` real: su `text()` no se resuelve con el reloj simulado. */
const response = (reply: NonNullable<Reply>) =>
  ({
    status: reply.status ?? 200,
    redirected: false,
    headers: new Headers({ 'content-type': reply.type }),
    text: async () => reply.body,
  }) as Response;

/** Servidor de mentira: cada URL responde lo que se le ponga; null = sin conexión. */
type Reply = { body: string; type: string; status?: number } | null;

describe('AppUpdateService (QUI-1332)', () => {
  let service: AppUpdateService;
  let work: UnsavedWorkService;
  let replies: { version: Reply; shell: Reply; asset: Reply };
  let requests: string[];
  let events: Subject<unknown>;
  let navigate: jasmine.Spy;
  let meta: HTMLMetaElement;

  const json = (version: string): Reply => ({ body: JSON.stringify({ app: 'vendix-web', version }), type: 'application/json' });
  const publish = (version: string) => {
    replies.version = json(version);
    replies.shell = { body: shell(version), type: 'text/html' };
  };
  /** Avanza el reloj y deja correr las promesas entre pasos. */
  async function advance(ms: number, step = 1000): Promise<void> {
    for (let done = 0; done < ms; done += step) {
      jasmine.clock().tick(Math.min(step, ms - done));
      for (let i = 0; i < 25; i++) await Promise.resolve();
    }
  }
  const kind = () => service.notice()?.kind ?? null;

  function start(): void {
    service = TestBed.inject(AppUpdateService);
    navigate = spyOn(service as unknown as { navigate(url: string | null): void }, 'navigate');
    service.start();
  }

  beforeEach(() => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-22T10:00:00Z'));
    localStorage.removeItem('vendix:update-reminder');
    sessionStorage.removeItem('vendix:update-attempt');
    sessionStorage.removeItem('vendix:update-auto-reloaded');
    meta = document.head.appendChild(document.createElement('meta'));
    meta.name = 'vendix-app-version';
    meta.content = A;
    // Karma corre dentro de un iframe; en producción eso es una vista previa y no avisa.
    spyOn(AppUpdateService.prototype as unknown as { isEmbedded(): boolean }, 'isEmbedded').and.returnValue(false);
    spyOnProperty(document, 'hidden').and.returnValue(false);
    spyOnProperty(navigator, 'locks').and.returnValue(undefined as unknown as LockManager);
    requests = [];
    replies = { version: null, shell: null, asset: { body: '', type: 'text/javascript' } };
    publish(A);
    spyOn(window, 'fetch').and.callFake(async (input) => {
      const url = String(input);
      requests.push(url);
      const reply = url === '/app-version.json' ? replies.version : url === '/index.html' ? replies.shell : replies.asset;
      if (!reply) throw new TypeError('Failed to fetch');
      return response(reply);
    });
    events = new Subject();
    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: { events, navigateByUrl: async () => true } }],
    });
    work = TestBed.inject(UnsavedWorkService);
    spyOn(work, 'hasWork').and.returnValue(false);
    spyOn(work, 'preserve').and.returnValue([]);
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    meta.remove();
    TestBed.resetTestingModule();
  });

  it('avisa a los pocos minutos de publicar una versión nueva', async () => {
    start();
    publish(B);
    await advance(8 * MIN);
    expect(requests.filter((url) => url === '/app-version.json').length).toBeGreaterThanOrEqual(2);
    expect(service.notice()).toBeNull(); // ya salió y se retiró solo
    expect(JSON.parse(localStorage.getItem('vendix:update-reminder')!)[A].count).toBe(1);
  });

  it('con un diálogo a la vista espera sin consultar; uno oculto (carrito móvil del POS) no estorba', async () => {
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('aria-modal', 'true');
    dialog.textContent = 'Cobro';
    try {
      start();
      publish(B);
      await advance(8 * MIN);
      expect(requests).toEqual([]);
      expect(localStorage.getItem('vendix:update-reminder')).toBeNull();
      dialog.style.pointerEvents = 'none';
      await advance(MIN);
      expect(JSON.parse(localStorage.getItem('vendix:update-reminder')!)[A].count).toBe(1);
    } finally {
      dialog.remove();
    }
  });

  it('ignorado vuelve a los 5, 10, 20, 40 y 80 minutos, aunque salga otra versión en el medio', async () => {
    start();
    publish(B);
    const until = async (shown: boolean, maxMs: number) => {
      const from = Date.now();
      while ((kind() === 'available') !== shown) {
        if (Date.now() - from > maxMs) throw new Error('no cambió a tiempo');
        await advance(1000);
      }
      return Date.now() - from;
    };
    await until(true, 8 * MIN);
    for (const minutes of [5, 10, 20, 40, 80]) {
      expect(await until(false, MIN)).toBeLessThanOrEqual(NOTICE_VISIBLE_MS + 1000);
      if (minutes === 20) publish('c'.repeat(32));
      const waited = await until(true, minutes * MIN + 30_000);
      expect(waited).withContext(`${minutes} min`).toBeGreaterThanOrEqual(minutes * MIN);
      expect(waited).withContext(`${minutes} min`).toBeLessThan(minutes * MIN + 15_000);
    }
  });

  it('nunca avisa ante respuestas dudosas', async () => {
    start();
    const cases: Array<[string, () => void]> = [
      ['misma versión', () => publish(A)],
      ['sin conexión', () => { replies.version = null; }],
      ['404', () => { replies.version = { body: shell(A), type: 'text/html', status: 404 }; }],
      ['HTML con 200', () => { replies.version = { body: shell(B), type: 'text/html' }; }],
      ['JSON roto', () => { replies.version = { body: '{"app":', type: 'application/json' }; }],
      ['JSON válido pero servido como HTML', () => { replies.version = { ...json(B)!, type: 'text/html' }; }],
      ['index todavía viejo', () => { publish(A); replies.version = json(B); }],
      ['index caído', () => { publish(B); replies.shell = null; }],
    ];
    for (const [name, setup] of cases) {
      publish(A);
      setup();
      await advance(8 * MIN);
      expect(service.notice()).withContext(name).toBeNull();
      expect(localStorage.getItem('vendix:update-reminder')).withContext(name).toBeNull();
    }
  });

  it('no avisa si la segunda consulta no confirma la primera', async () => {
    start();
    let calls = 0;
    (window.fetch as jasmine.Spy).and.callFake(async (input: RequestInfo) => {
      if (String(input) === '/index.html') return response(replies.shell!);
      return response(json(++calls % 2 ? B : A)!);
    });
    publish(B);
    await advance(30 * MIN);
    expect(localStorage.getItem('vendix:update-reminder')).toBeNull();
  });

  it('sin versión en el HTML (portada comercial, local) ni siquiera consulta', async () => {
    meta.remove();
    start();
    publish(B);
    await advance(20 * MIN);
    expect(requests).toEqual([]);
  });

  it('«Actualizar» baja la versión nueva antes de recargar en la misma pantalla', async () => {
    start();
    publish(B);
    void service.update();
    await advance(3000);
    expect(requests).toContain('/main-X.js');
    expect(navigate).toHaveBeenCalledOnceWith(null);
    expect(JSON.parse(sessionStorage.getItem('vendix:update-attempt')!)).toEqual(jasmine.objectContaining({ from: A, to: B }));
  });

  it('no recarga si no hay conexión para bajar la versión nueva', async () => {
    start();
    publish(B);
    replies.asset = null;
    void service.update();
    await advance(3000);
    expect(navigate).not.toHaveBeenCalled();
    expect(kind()).toBe('message');
  });

  it('avisa lo que se pierde antes de recargar y respeta la decisión', async () => {
    (work.preserve as jasmine.Spy).and.returnValue(['el cobro que tienes abierto']);
    start();
    publish(B);
    void service.update();
    await advance(1000);
    expect(service.notice()).toEqual({ kind: 'confirm', lost: ['el cobro que tienes abierto'], url: null, update: true });
    expect(navigate).not.toHaveBeenCalled();
    void service.acceptLoss();
    await advance(3000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('si abren un diálogo durante la descarga, avisa antes de recargar', async () => {
    const karmaUnload = window.onbeforeunload;
    window.onbeforeunload = null; // Karma toma cualquier `beforeunload` como una recarga.
    (work.preserve as jasmine.Spy).and.callThrough();
    let finish!: () => void;
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    dialog.textContent = 'Agregar a la cuenta';
    try {
      start();
      publish(B);
      const reply = (window.fetch as jasmine.Spy).and;
      const assetReady = new Promise<void>((resolve) => (finish = resolve));
      reply.callFake(async (input: RequestInfo) => {
        const url = String(input);
        if (url === '/app-version.json') return response(replies.version!);
        if (url === '/index.html') return response(replies.shell!);
        await assetReady;
        return response(replies.asset!);
      });
      void service.update();
      await advance(3000);
      expect(kind()).toBe('updating');
      document.body.appendChild(dialog);
      finish();
      await advance(1000);
      expect(kind()).toBe('confirm');
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
      window.onbeforeunload = karmaUnload;
    }
  });

  describe('copia para cruzar la recarga', () => {
    let copy: boolean;
    let lost: string | null;
    const karmaUnload = window.onbeforeunload;
    beforeEach(() => {
      window.onbeforeunload = null;
      copy = false;
      lost = null;
      (work.preserve as jasmine.Spy).and.callThrough();
      work.register({
        hasWork: () => true,
        preserve: () => ((copy = true), lost),
        discard: () => (copy = false),
      });
      start();
      publish(B);
    });
    afterEach(() => (window.onbeforeunload = karmaUnload));

    it('queda escrita al recargar y se borra si la recarga no ocurre', async () => {
      void service.update();
      await advance(3000);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(copy).toBeTrue();
      await advance(16_000);
      expect(kind()).toBe('message');
      expect(copy).toBeFalse();
    });

    it('no queda si falla la descarga', async () => {
      replies.asset = null;
      void service.update();
      await advance(3000);
      expect(kind()).toBe('message');
      expect(copy).toBeFalse();
    });

    it('no queda con «Volver y guardar» y sí al continuar sin guardar', async () => {
      lost = 'el cobro que tienes abierto';
      void service.update();
      await advance(1000);
      expect(kind()).toBe('confirm');
      expect(copy).toBeFalse();
      void service.acceptLoss();
      await advance(3000);
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(copy).toBeTrue();
    });
  });

  it('un mensaje se retira solo aunque el mouse vuelva a pasar por encima', async () => {
    start();
    replies.version = null;
    void service.update();
    await advance(3000);
    expect(kind()).toBe('message');
    service.hold(true);
    await advance(MIN);
    expect(kind()).toBe('message');
    service.hold(false);
    await advance(NOTICE_VISIBLE_MS + 1000);
    expect(service.notice()).toBeNull();
  });

  it('dentro de un iframe no avisa, pero recarga una sola vez si falta una parte', () => {
    (AppUpdateService.prototype as unknown as { isEmbedded: jasmine.Spy }).isEmbedded.and.returnValue(true);
    sessionStorage.removeItem('vendix:chunk-reload-attempted');
    // El evento real haría fallar a Jasmine, que también escucha los rechazos sin atender.
    const listen = spyOn(window, 'addEventListener').and.callThrough();
    start();
    const handler = listen.calls.allArgs().find(([type]) => (type as string) === 'unhandledrejection')![1] as (e: unknown) => void;
    handler({ reason: new Error('otro error') });
    expect(navigate).not.toHaveBeenCalled();
    handler({ reason: chunkError() });
    handler({ reason: chunkError() });
    expect(navigate).toHaveBeenCalledOnceWith(null);
    expect(service.notice()).toBeNull();
    sessionStorage.removeItem('vendix:chunk-reload-attempted');
  });

  it('no recarga mientras se está guardando algo', async () => {
    start();
    publish(B);
    work.mutationStarted();
    void service.update();
    await advance(12_000);
    expect(navigate).not.toHaveBeenCalled();
    expect(kind()).toBe('message');
  });

  it('si la recarga no trajo la versión nueva lo dice y no vuelve a recargar', async () => {
    sessionStorage.setItem('vendix:update-attempt', JSON.stringify({ from: A, to: B, at: Date.now() }));
    start();
    expect(kind()).toBe('message');
    await advance(2 * MIN);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('confirma cuando ya cargó la versión nueva', () => {
    const toast = spyOn(TestBed.inject(ToastService), 'success');
    sessionStorage.setItem('vendix:update-attempt', JSON.stringify({ from: B, to: A, at: Date.now() }));
    start();
    expect(toast).toHaveBeenCalled();
    expect(service.notice()).toBeNull();
  });

  describe('una pantalla no carga', () => {
    const fail = () => events.next(new NavigationError(1, '/admin/nueva', chunkError()));

    it('versión vieja sin trabajo pendiente: una sola recarga automática, a la pantalla pedida', async () => {
      start();
      publish(B);
      fail();
      await advance(3000);
      expect(navigate).toHaveBeenCalledOnceWith('/admin/nueva');
    });

    it('si vuelve a fallar con la misma versión, avisa y no recarga', async () => {
      sessionStorage.setItem('vendix:update-auto-reloaded', JSON.stringify([B]));
      start();
      publish(B);
      fail();
      await advance(3000);
      expect(navigate).not.toHaveBeenCalled();
      expect(service.notice()).toEqual({ kind: 'section-updated', url: '/admin/nueva' });
      await advance(5 * MIN);
      expect(kind()).toBe('section-updated');
    });

    it('con trabajo pendiente nunca recarga sola', async () => {
      (work.hasWork as jasmine.Spy).and.returnValue(true);
      start();
      publish(B);
      fail();
      await advance(3000);
      expect(navigate).not.toHaveBeenCalled();
      expect(kind()).toBe('section-updated');
    });

    it('cerrar un fallo de conexión no gasta el primer recordatorio', async () => {
      start();
      fail();
      await advance(3000);
      expect(kind()).toBe('section-failed');
      service.later();
      expect(localStorage.getItem('vendix:update-reminder')).toBeNull();
    });

    it('sin versión nueva habla de la conexión, no de una actualización', async () => {
      start();
      fail();
      await advance(3000);
      expect(service.notice()).toEqual({ kind: 'section-failed', url: '/admin/nueva', retried: false });
      void service.retrySection();
      await advance(1000);
      fail();
      await advance(3000);
      expect(service.notice()).toEqual({ kind: 'section-failed', url: '/admin/nueva', retried: true });
    });
  });
});

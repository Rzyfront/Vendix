import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { unsavedWorkInterceptor } from './unsaved-work.interceptor';
import { UnsavedWorkService } from './unsaved-work.service';

describe('UnsavedWorkService (QUI-1332)', () => {
  let work: UnsavedWorkService;
  let host: HTMLElement;

  // Karma toma cualquier `beforeunload` como una recarga de la página de pruebas.
  const karmaUnload = window.onbeforeunload;

  beforeEach(() => {
    window.onbeforeunload = null;
    TestBed.configureTestingModule({
      providers: [provideHttpClient(withInterceptors([unsavedWorkInterceptor])), provideHttpClientTesting()],
    });
    work = TestBed.inject(UnsavedWorkService);
    work.startTracking(document);
    host = document.body.appendChild(document.createElement('div'));
  });
  afterEach(() => {
    host.remove();
    window.onbeforeunload = karmaUnload;
  });

  function type(html: string, value: string): HTMLInputElement {
    host.innerHTML = html;
    const field = host.querySelector<HTMLInputElement>('input, textarea')!;
    field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return field;
  }

  it('detecta un campo escrito y deja de contarlo si vuelve a su valor inicial', () => {
    expect(work.hasWork()).toBeFalse();
    const field = type('<textarea>hola</textarea>', 'hola y más');
    expect(work.hasWork()).toBeTrue();
    expect(work.preserve()).toEqual(['los datos que escribiste en esta pantalla']);
    field.value = 'hola';
    expect(work.hasWork()).toBeFalse();
  });

  it('no cuenta buscadores ni cantidades del carrito', () => {
    for (const html of ['<input type="search">', '<input placeholder="Buscar producto">',
      '<app-inputsearch><input></app-inputsearch>', '<app-quantity-control><input></app-quantity-control>']) {
      type(html, '3');
      expect(work.hasWork()).withContext(html).toBeFalse();
    }
  });

  it('deja de contar un campo cuando su formulario lo marca como guardado', () => {
    type('<app-input class="ng-dirty"><div><input></div></app-input>', 'x');
    expect(work.hasWork()).toBeTrue();
    host.querySelector('app-input')!.className = 'ng-pristine';
    expect(work.hasWork()).toBeFalse();
  });

  it('un paso de asistente que ya no está en pantalla cuenta hasta que algo se guarde', () => {
    type('<input>', 'dato').remove();
    expect(work.hasWork()).toBeTrue();
    work.mutationStarted();
    work.mutationFinished(true);
    expect(work.hasWork()).toBeFalse();
  });

  it('respeta las pantallas que ya preguntan al cerrar la pestaña', () => {
    const listener = (event: Event) => event.preventDefault();
    window.addEventListener('beforeunload', listener);
    expect(work.hasWork()).toBeTrue();
    window.removeEventListener('beforeunload', listener);
    expect(work.hasWork()).toBeFalse();
  });

  it('junta lo que cada pantalla no puede conservar', () => {
    const off = work.register({ hasWork: () => true, preserve: () => 'el cobro que tienes abierto' });
    work.register({ hasWork: () => false, preserve: () => null });
    expect(work.preserve()).toEqual(['el cobro que tienes abierto']);
    off();
    expect(work.preserve()).toEqual([]);
  });

  it('un diálogo abierto cuenta aunque solo tenga cantidades; cerrado, no', () => {
    host.innerHTML = '<div aria-modal="true">Platos<app-quantity-control><input></app-quantity-control></div>';
    expect(work.hasWork()).toBeTrue();
    expect(work.preserve()).toEqual(['lo que tienes en la ventana abierta']);
    const off = work.register({ hasWork: () => true, preserve: () => 'el cobro que tienes abierto' });
    expect(work.preserve()).toEqual(['el cobro que tienes abierto']);
    off();
    host.innerHTML = '';
    expect(work.hasWork()).toBeFalse();
  });

  it('el carrito móvil del POS no se anuncia como pérdida, pero sí un diálogo abierto dentro de él', () => {
    host.innerHTML = '<app-pos-cart-modal><div aria-modal="true">Carrito<p></p></div></app-pos-cart-modal>';
    expect(work.openDialogs().length).toBe(1);
    expect(work.preserve()).toEqual([]);
    host.querySelector('p')!.innerHTML = '<span aria-modal="true">Precio</span>';
    expect(work.preserve()).toEqual(['lo que tienes en la ventana abierta']);
  });

  it('cuenta lo que se está guardando, pero no las consultas', async () => {
    const http = TestBed.inject(HttpClient);
    const backend = TestBed.inject(HttpTestingController);
    http.get('/lista').subscribe();
    expect(work.hasMutationInFlight()).toBeFalse();
    http.post('/ventas', {}).subscribe();
    expect(work.hasWork()).toBeTrue();
    expect(await work.waitForMutations(0)).toBeFalse();
    backend.expectOne('/ventas').flush({});
    expect(await work.waitForMutations(0)).toBeTrue();
    http.put('/ventas/1', {}).subscribe({ error: () => undefined });
    backend.expectOne('/ventas/1').flush('x', { status: 500, statusText: 'x' });
    expect(work.hasMutationInFlight()).toBeFalse();
    backend.expectOne('/lista');
  });

  it('validar o previsualizar no cuenta como guardar (QUI-1374)', () => {
    const http = TestBed.inject(HttpClient);
    const backend = TestBed.inject(HttpTestingController);
    const post = (url: string) => {
      http.post(url, {}).subscribe();
      backend.expectOne(url).flush({});
    };
    for (const url of ['/store/invoicing/validate-draft', '/store/orders/5/split/preview',
      '/store/service-plans/3/quote', '/store/shipping/calculate?store_id=7',
      '/store/orders/purchase-orders/new-item-conflicts', '/store/orders/purchase-orders/scan/match',
      '/store/orders/purchase-orders/scan/async?orderType=retail', '/store/orders/purchase-orders/resolve-lines']) {
      post(url);
      expect(work.savedAt).withContext(url).toBe(0);
      expect(work.hasMutationInFlight()).withContext(url).toBeFalse();
    }
    // Validar una factura ya creada sí cambia su estado.
    post('/store/invoicing/9/validate');
    expect(work.savedAt).toBeGreaterThan(0);
  });

  it('los envíos de fondo no cuentan como guardar, ni en curso ni al terminar (QUI-1374)', () => {
    const http = TestBed.inject(HttpClient);
    const backend = TestBed.inject(HttpTestingController);
    const send = (method: string, url: string, saving: boolean) => {
      http.request(method, url, { body: {} }).subscribe();
      expect(work.hasMutationInFlight()).withContext(url).toBeTrue();
      expect(work.hasSaveInFlight()).withContext(url).toBe(saving);
      backend.expectOne(url).flush({});
      expect(work.hasSaveInFlight()).withContext(url).toBeFalse();
    };
    for (const [method, url] of [
      ['POST', '/auth/stream-ticket'],
      ['POST', '/auth/refresh'],
      ['PATCH', '/store/notifications/12/read'],
      ['PATCH', '/store/notifications/read-all'],
      ['PATCH', '/store/notifications/push/subscribe'],
      ['POST', '/store/access-gate/audit'],
      ['POST', '/store/kds-sessions/4/heartbeat'],
      ['POST', '/store/ai-chat/conversations/3/stream-intent'],
    ]) {
      send(method, url, false);
      expect(work.savedAt).withContext(url).toBe(0);
    }
    // Las preferencias de notificaciones sí las guarda la persona.
    send('PATCH', '/store/notifications/subscriptions', true);
    expect(work.savedAt).toBeGreaterThan(0);
  });
});

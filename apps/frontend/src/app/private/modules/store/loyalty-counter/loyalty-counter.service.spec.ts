import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { LoyaltyCounterService } from './loyalty-counter.service';

describe('LoyaltyCounterService (QUI-1492)', () => {
  const permissions = signal<string[]>([]);
  const store = signal({ id: 1 });
  let http: HttpTestingController;
  let service: LoyaltyCounterService;

  beforeEach(() => {
    permissions.set(['store:loyalty:read']);
    store.set({ id: 1 });
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { userPermissions: permissions, userRoles: () => [], userStore: store } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(LoyaltyCounterService);
  });
  afterEach(() => http.verify());

  const answer = (open: boolean) =>
    http
      .expectOne((request) => request.url.endsWith('/store/loyalty/counter'))
      .flush({ data: { open, requires_card: false, offer: null } });

  it('sin permiso no pregunta nada', () => {
    permissions.set([]);
    service.load();
    expect(service.open()).toBeFalse();
  });

  it('ver los sellos no alcanza para escanear', () => {
    service.load();
    answer(true);
    expect([service.open(), service.canScan()]).toEqual([true, false]);
    permissions.set(['store:loyalty:read', 'store:loyalty:enroll']);
    expect(service.canScan()).toBeTrue();
  });

  it('sigue cerrada mientras no responde, si está apagada o si falla', () => {
    service.load();
    expect(service.open()).toBeFalse();
    answer(false);
    expect(service.open()).toBeFalse();
    service.load(true);
    http.expectOne((request) => request.url.endsWith('/counter')).flush(null, { status: 500, statusText: 'x' });
    expect(service.open()).toBeFalse();
  });

  it('al cambiar de tienda vuelve a preguntar y queda cerrada', () => {
    service.load();
    answer(true);
    expect(service.open()).toBeTrue();
    service.load();
    store.set({ id: 2 });
    service.load();
    expect(service.open()).toBeFalse();
    answer(false);
    expect(service.open()).toBeFalse();
  });

  it('el carrito y el cobro preguntan una sola vez por la misma venta', () => {
    const request = { customer_id: 5, items: [], discounts: 0 };
    service.preview(request).subscribe();
    service.preview({ ...request }).subscribe();
    http.expectOne((call) => call.url.endsWith('/preview')).flush({ data: { stamps: 0 } });
    service.preview({ ...request, discounts: 100 }).subscribe();
    http.expectOne((call) => call.url.endsWith('/preview')).flush({ data: { stamps: 0 } });
  });

  it('la tarjeta mostrada acompaña al premio hasta que termina la venta', () => {
    const sent = () => {
      service.prepare(7, 5).subscribe();
      const call = http.expectOne((request) => request.url.endsWith('/rewards/7/prepare'));
      call.flush({ data: {} });
      return call.request.body.card_code;
    };
    service.remember(5, 'VXF0123456789ABCDEF');
    expect(sent()).toBe('VXF0123456789ABCDEF');
    service.forget(5);
    expect(sent()).toBeUndefined();
  });

  it('el tiquete no espera una venta sin tarjeta', async () => {
    const ready = service.saleReady(9);
    await new Promise((resolve) => setTimeout(resolve, 10));
    http.expectOne((call) => call.url.endsWith('/orders/9')).flush({ data: { has_card: false, status: 'pending' } });
    await ready;
  });

  it('el tiquete espera los sellos, y no más de un momento', async () => {
    const started = Date.now();
    const ready = service.saleReady(9);
    await new Promise((resolve) => setTimeout(resolve, 10));
    http.expectOne((call) => call.url.endsWith('/orders/9')).flush({ data: { has_card: true, status: 'pending' } });
    await ready;
    expect(Date.now() - started).toBeGreaterThan(250);
    expect(Date.now() - started).toBeLessThan(1500);
    http.match((call) => call.url.endsWith('/orders/9')).forEach((call) =>
      call.flush({ data: { has_card: true, status: 'done' } }),
    );
  });
});

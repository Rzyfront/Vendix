import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';

import { PosApiService } from './pos-api.service';

/**
 * QUI-1396 — Como cajero, quiero que el Punto de Venta abra rápido y muestre
 * siempre las promociones vigentes.
 */
describe('PosApiService · promociones activas', () => {
  let service: PosApiService;
  let http: HttpTestingController;
  const active = () => http.expectOne((r) => r.url.endsWith('/store/promotions/active'));

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PosApiService);
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('el carrito y la lista de productos comparten la petición en curso', () => {
    const seen: unknown[] = [];
    service.getActivePromotions().subscribe((r) => seen.push(r));
    service.getActivePromotions().subscribe((r) => seen.push(r));
    active().flush({ data: [{ id: 1 }] });
    expect(seen).toEqual([{ data: [{ id: 1 }] }, { data: [{ id: 1 }] }]);
  });

  it('no guarda la respuesta: la siguiente consulta ve lo que cambió', () => {
    service.getActivePromotions().subscribe();
    active().flush({ data: [{ id: 1 }] });
    let last: unknown;
    service.getActivePromotions().subscribe((r) => (last = r));
    active().flush({ data: [] });
    expect(last).toEqual({ data: [] });
  });

  it('pide las agotadas del cliente sin contar la orden abierta', () => {
    const next = jasmine.createSpy('next');
    service.getExhaustedPromotions(99, 700).subscribe(next);
    const request = http.expectOne((r) => r.url.endsWith('/store/promotions/customer-exhausted'));
    expect(request.request.params.toString()).toBe('customer_id=99&exclude_order_id=700');
    request.flush({ data: [5] });
    expect(next).toHaveBeenCalledOnceWith({ data: [5] });
  });

  it('valida el código sin contar el uso de la orden abierta', () => {
    service.validateCoupon('DIEZ', 100, 99, [], [], [], 700).subscribe();
    const saved = http.expectOne((r) => r.url.endsWith('/store/promotions/discount-code/validate'));
    expect(saved.request.params.toString()).toBe('exclude_order_id=700');
    saved.flush({ data: null });

    service.validateCoupon('DIEZ', 100, 99, [], [], [], null).subscribe();
    const fresh = http.expectOne((r) => r.url.endsWith('/store/promotions/discount-code/validate'));
    expect(fresh.request.params.toString()).toBe('');
    fresh.flush({ data: null });
  });

  it('un fallo no queda pegado: se puede volver a pedir', () => {
    const failed = jasmine.createSpy('error');
    service.getActivePromotions().subscribe({ error: failed });
    active().flush(null, { status: 500, statusText: 'Error' });
    expect(failed).toHaveBeenCalledTimes(1);
    service.getActivePromotions().subscribe();
    active().flush({ data: [] });
  });

  it('si solo uno se va, el otro recibe la respuesta', () => {
    const next = jasmine.createSpy('next');
    const gone = service.getActivePromotions().subscribe();
    service.getActivePromotions().subscribe(next);
    gone.unsubscribe();
    active().flush({ data: [] });
    expect(next).toHaveBeenCalledTimes(1);
  });
});

import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { PosFiscalService, PosFiscalStatus } from './pos-fiscal.service';

/**
 * pos-venta-completada R4 — `POST /emit` puede quedarse abierto mientras el
 * backend espera a la DIAN. Sin tiempo límite el botón «Factura» cargaba para
 * siempre. Vencerlo responde `pending` (puede seguir en camino), nunca `failed`.
 */
describe('PosFiscalService — tiempo límite (R4)', () => {
  let service: PosFiscalService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(PosFiscalService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => jasmine.clock().uninstall());

  it('emit sin respuesta sale por tiempo límite con pending y un mensaje claro', () => {
    jasmine.clock().install();
    const results: PosFiscalStatus[] = [];
    service.emit(42).subscribe((status) => results.push(status));
    const request = http.expectOne((req) => req.url.endsWith('/store/invoicing/pos/orders/42/emit'));
    expect(request.request.method).toBe('POST');

    jasmine.clock().tick(PosFiscalService.EMIT_TIMEOUT_MS);

    expect(results.length).toBe(1);
    expect(results[0].state).toBe('pending');
    expect(results[0].message).toContain('La DIAN está tardando en responder');
    expect(request.cancelled).toBe(true);
  });

  it('getFiscalStatus sin respuesta también sale por tiempo límite', () => {
    jasmine.clock().install();
    const results: PosFiscalStatus[] = [];
    service.getFiscalStatus(42).subscribe((status) => results.push(status));
    http.expectOne((req) => req.url.endsWith('/orders/42/fiscal-status'));

    jasmine.clock().tick(PosFiscalService.STATUS_TIMEOUT_MS);

    expect(results.length).toBe(1);
    expect(results[0].state).toBe('pending');
  });

  it('emit con respuesta a tiempo devuelve el estado del backend (sin cambios)', () => {
    const results: PosFiscalStatus[] = [];
    service.emit(42).subscribe((status) => results.push(status));
    http
      .expectOne((req) => req.url.endsWith('/orders/42/emit'))
      .flush({ data: { order_id: 42, state: 'issued', message: 'ok', invoice_number: 'FE-1' } });

    expect(results[0].state).toBe('issued');
    expect(results[0].invoice_number).toBe('FE-1');
    http.verify();
  });
});

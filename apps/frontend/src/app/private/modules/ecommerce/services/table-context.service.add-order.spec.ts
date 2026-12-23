import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { TableContextService } from './table-context.service';

/** Mesa por QR: un toque = un POST, y un intento perdido no bloquea los siguientes. */
describe('TableContextService.addOrder — freno de doble clic (QUI-1290)', () => {
  let service: TableContextService;
  let http: HttpTestingController;
  const ITEMS = [{ product_id: 7, quantity: 1 }];
  const OK = { success: true, data: { session_id: 3 } };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 1 }) } },
      ],
    });
    service = TestBed.inject(TableContextService);
    service.tableToken.set('mesa-prueba');
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    service.clear();
  });

  const posts = () => http.match((r) => r.method === 'POST' && r.url.endsWith('/mesa-prueba/order'));

  it('un toque = un POST', () => {
    service.addOrder(ITEMS).subscribe();
    const sent = posts();
    expect(sent.length).toBe(1);
    expect(sent[0].request.body).toEqual({ items: ITEMS });
    expect(service.isAddingOrder()).toBeTrue();
    sent[0].flush(OK);
    expect(service.isAddingOrder()).toBeFalse();
  });

  it('dos toques rápidos = un POST; el segundo termina sin emitir', () => {
    const next = jasmine.createSpy('next');
    const complete = jasmine.createSpy('complete');
    service.addOrder(ITEMS).subscribe();
    service.addOrder(ITEMS).subscribe({ next, complete });
    expect(next).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalled();
    const sent = posts();
    expect(sent.length).toBe(1);
    sent[0].flush(OK);
  });

  it('tras un error se puede volver a agregar', () => {
    service.addOrder(ITEMS).subscribe({ error: () => undefined });
    posts()[0].flush({}, { status: 500, statusText: 'Error' });
    expect(service.isAddingOrder()).toBeFalse();
    service.addOrder(ITEMS).subscribe();
    const sent = posts();
    expect(sent.length).toBe(1);
    sent[0].flush(OK);
  });

  it('una llamada sin suscripción no envía nada ni deja el freno puesto', () => {
    service.addOrder(ITEMS);
    expect(posts().length).toBe(0);
    expect(service.isAddingOrder()).toBeFalse();
    service.addOrder(ITEMS).subscribe();
    const sent = posts();
    expect(sent.length).toBe(1);
    sent[0].flush(OK);
  });
});

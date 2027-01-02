import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';

import { StoreContextService } from '../../../../../core/services/store-context.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import { StoreOrdersService } from './store-orders.service';

/** Las órdenes se piden por el día (o la hora) de la tienda, sin perder el último día. */
describe('StoreOrdersService — período de la lista', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    jasmine.clock().install();
    // 23-dic a las 22:00 en Bogotá; en UTC ya es 24.
    jasmine.clock().mockDate(new Date('2026-12-24T03:00:00Z'));
    TestBed.configureTestingModule({
      providers: [
        StoreOrdersService,
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
        { provide: StoreContextService, useValue: { getStoreId: () => 1, storeId: () => 1 } },
        { provide: AuthFacade, useValue: { userStore: () => ({ id: 1 }) } },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => jasmine.clock().uninstall());

  const sent = (date_range: string) => {
    TestBed.inject(StoreOrdersService)
      .getOrders({ page: 1, limit: 10, date_range } as Parameters<StoreOrdersService['getOrders']>[0])
      .subscribe();
    const { request } = http.expectOne((req) => req.url.includes('/orders'));
    const url = new URL(request.urlWithParams, 'http://localhost');
    return [url.searchParams.get('date_from'), url.searchParams.get('date_to')];
  };

  it('«Hoy» es el día de la tienda', () => {
    expect(sent('today')).toEqual(['2026-12-23', '2026-12-23']);
  });

  it('«Mes pasado» incluye su último día y «Semana pasada» no incluye el domingo actual', () => {
    expect(sent('lastMonth')).toEqual(['2026-11-01', '2026-11-30']);
    expect(sent('lastWeek')).toEqual(['2026-12-13', '2026-12-19']);
  });

  it('un rango con hora llega con hora', () => {
    expect(sent('2026-12-01T08:00~2026-12-05T17:30')).toEqual(['2026-12-01T08:00', '2026-12-05T17:30']);
  });

  it('un solo extremo viaja solo', () => {
    expect(sent('2026-12-01T08:00~')).toEqual(['2026-12-01T08:00', null]);
    expect(sent('~2026-12-05')).toEqual([null, '2026-12-05']);
  });

  it('«Exportar» envía los mismos filtros y el mismo período que la lista', () => {
    const service = TestBed.inject(StoreOrdersService);
    const query = {
      status: ['finished'],
      search: 'ana',
      date_range: '2026-12-01T08:00~2026-12-05T17:30',
    } as Parameters<StoreOrdersService['getOrders']>[0];
    service.getOrders(query).subscribe();
    service.exportOrders(query).subscribe();
    const [list, file] = http.match((req) => req.url.includes('/store/orders')).map(
      ({ request }) => new URL(request.urlWithParams, 'http://localhost'),
    );
    expect(file.pathname.endsWith('/store/orders/export')).toBeTrue();
    expect(file.search).toBe(list.search);
    expect(file.searchParams.get('date_to')).toBe('2026-12-05T17:30');
  });

  it('«24H» a las 02:00 incluye la noche anterior y se recalcula en cada consulta; «Hoy» no', () => {
    // 2-ene 02:00 en Bogotá: la ventana arranca el 1-ene a las 02:00.
    jasmine.clock().mockDate(new Date('2027-01-02T07:00:00Z'));
    expect(sent('last24h')).toEqual(['2027-01-01T02:00', null]);
    expect(sent('today')).toEqual(['2027-01-02', '2027-01-02']);
    jasmine.clock().mockDate(new Date('2027-01-02T07:30:00Z'));
    expect(sent('last24h')).toEqual(['2027-01-01T02:30', null]);
  });

  it('«Exportar» con «24H» lleva el mismo período que la lista', () => {
    const service = TestBed.inject(StoreOrdersService);
    service.getOrders({ date_range: 'last24h' }).subscribe();
    service.exportOrders({ date_range: 'last24h' }).subscribe();
    const [list, file] = http.match((req) => req.url.includes('/store/orders')).map(
      ({ request }) => new URL(request.urlWithParams, 'http://localhost').search,
    );
    expect(list).toContain('date_from=');
    expect(file).toBe(list);
  });

  it('un período desconocido no filtra', () => {
    expect(sent('otro')).toEqual([null, null]);
  });
});

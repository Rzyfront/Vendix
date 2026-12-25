import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

/**
 * V8 — Órdenes en español. Los padres se buscan por título: «Órdenes» existe en
 * el panel de tienda y en el de organización, y cada uno conserva su ruta.
 */
describe('BreadcrumbService · Órdenes', () => {
  let service: BreadcrumbService;
  let routerEvents$: Subject<Event>;

  beforeEach(() => {
    routerEvents$ = new Subject<Event>();
    const routerStub: Partial<Router> = {
      url: '/dashboard',
      events: routerEvents$.asObservable(),
    };
    spyOn(Title.prototype, 'setTitle');

    TestBed.configureTestingModule({
      providers: [{ provide: Router, useValue: routerStub }, BreadcrumbService],
    });

    service = TestBed.inject(BreadcrumbService);
  });

  function navigate(url: string) {
    routerEvents$.next(new NavigationEnd(1, url, url));
    return service.breadcrumb();
  }

  const labels = (url: string) => {
    const crumb = navigate(url);
    return [...(crumb.parents ?? []).map((p) => p.label), crumb.current.label];
  };

  it('el detalle de la orden se lee en español y vuelve a Órdenes', () => {
    expect(labels('/admin/orders/682')).toEqual(['Tienda', 'Órdenes', 'Detalles de la orden']);
    expect(service.breadcrumb().title).toBe('Detalles de la orden');
  });

  it('ventas y compras llevan tilde y conservan su ruta', () => {
    expect(labels('/admin/orders/sales')).toEqual(['Tienda', 'Órdenes', 'Órdenes de Venta']);
    expect(labels('/admin/orders/purchase-orders')).toEqual(['Tienda', 'Órdenes', 'Órdenes de Compra']);
  });

  it('las órdenes de la organización siguen bajo «Organización»', () => {
    expect(labels('/admin/orders')).toEqual(['Organización', 'Órdenes']);
  });
});

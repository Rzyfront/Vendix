import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

/**
 * QUI-1471: «Comparar» caía al valor por defecto «Panel Principal / Dashboard».
 * Separado de `breadcrumb.service.spec.ts`, que no está en la lista Karma del CI.
 */
describe('BreadcrumbService · comparar una importación con el sistema anterior', () => {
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

  it('dice «Importación inteligente / Comparar con tu sistema anterior»', () => {
    const url = '/admin/settings/imports/3f1c0e7a-9d52-4c7b-8a11-5b0d6f2e9c10/reconciliation';
    routerEvents$.next(new NavigationEnd(1, url, url));
    const crumb = service.breadcrumb();
    expect(crumb.current.label).toBe('Comparar con tu sistema anterior');
    expect(crumb.parent?.label).toBe('Importación inteligente');
  });
});

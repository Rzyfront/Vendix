import { TestBed } from '@angular/core/testing';
import { Router, NavigationEnd, Event } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { BreadcrumbService } from './breadcrumb.service';

/**
 * QUI-1074: el listado de tiendas del panel de organización vive en
 * `/admin/stores` y caía al valor por defecto «Panel Principal / Dashboard».
 * Separado de `breadcrumb.service.spec.ts`, que no está en la lista Karma del CI.
 */
describe('BreadcrumbService · listado de tiendas del panel de organización', () => {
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

  it('nombra /admin/stores «Panel Administrativo > Tiendas», no «Panel Principal»', () => {
    const crumb = navigate('/admin/stores');

    expect(crumb.title).toBe('Tiendas');
    expect(crumb.current.label).toBe('Tiendas');
    expect(crumb.parent?.label).toBe('Panel Administrativo');
  });

  it('mantiene el mismo padre que las demás páginas /admin/... del panel de organización', () => {
    const users = navigate('/admin/users');
    const stores = navigate('/admin/stores');

    expect(stores.parents).toEqual(users.parents);
  });

  it('conserva /super-admin/stores y su ficha bajo «Super Admin > Tiendas»', () => {
    const list = navigate('/super-admin/stores');
    expect(list.current.label).toBe('Tiendas');
    expect(list.parent?.label).toBe('Super Admin');

    const detail = navigate('/super-admin/stores/42');
    expect((detail.parents ?? []).map((p) => p.label)).toEqual(['Tiendas']);
  });

  it('conserva /stores y /stores/:id sin padre de panel', () => {
    const list = navigate('/stores');
    expect(list.current.label).toBe('Tiendas');
    expect(list.parents).toEqual([]);

    const detail = navigate('/stores/7');
    expect(detail.current.label).toBe('Detalles');
    expect(detail.parent?.label).toBe('Tiendas');
  });
});

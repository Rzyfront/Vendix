import { TestBed } from '@angular/core/testing';
import { Router, UrlTree, provideRouter } from '@angular/router';
import { MenuFilterService } from '../../../../core/services/menu-filter.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { agendaAccessGuard, agendaTabRedirect } from './agenda-access.guard';

describe('Agenda unificada F1 — agendaAccessGuard', () => {
  let open: string[];
  let toast: jasmine.SpyObj<ToastService>;
  let menuFilter: { openAnyOfKeys: jasmine.Spy; firstActiveModuleRoute: jasmine.Spy; currentMenuTree: jasmine.Spy };

  beforeEach(() => {
    open = [];
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['info']);
    menuFilter = {
      openAnyOfKeys: jasmine.createSpy('openAnyOfKeys').and.callFake((keys: string[]) =>
        keys.filter((k) => open.includes(k)),
      ),
      firstActiveModuleRoute: jasmine.createSpy('firstActiveModuleRoute').and.returnValue('/admin/dashboard'),
      currentMenuTree: jasmine.createSpy('currentMenuTree').and.returnValue([]),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: MenuFilterService, useValue: menuFilter },
        { provide: ToastService, useValue: toast },
      ],
    });
  });

  const run = () =>
    TestBed.runInInjectionContext(() => agendaAccessGuard({} as any, { url: '/admin/orders/agenda' } as any));

  it('ninguna de las dos keys abierta → fuera (al primer módulo activo) con aviso', () => {
    const result = run();
    expect(menuFilter.openAnyOfKeys).toHaveBeenCalledWith(['orders_reservations', 'orders_scheduled'], 'url');
    expect(result instanceof UrlTree).toBeTrue();
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree)).toBe('/admin/dashboard');
    expect(toast.info).toHaveBeenCalled();
  });

  it('una key abierta → entra (dentro solo ve su parte)', () => {
    open = ['orders_scheduled'];
    expect(run()).toBeTrue();
    open = ['orders_reservations'];
    expect(run()).toBeTrue();
  });

  it('las URLs viejas de configuración de Reservas solo abren su sección con Reservas abierto', () => {
    const router = TestBed.inject(Router);
    const redirect = (section: 'equipo') =>
      router.serializeUrl(TestBed.runInInjectionContext(() => agendaTabRedirect('configuracion', section)));
    open = ['orders_reservations'];
    expect(redirect('equipo')).toBe('/admin/orders/agenda?tab=configuracion&seccion=equipo');
    open = ['orders_scheduled'];
    expect(redirect('equipo')).toBe('/admin/orders/agenda?tab=calendario');
    // Las pestañas sin sección no dependen de Reservas.
    expect(
      router.serializeUrl(TestBed.runInInjectionContext(() => agendaTabRedirect('programacion'))),
    ).toBe('/admin/orders/agenda?tab=programacion');
  });

  it('QUI-1092: ningún plan cierra la Agenda; cerrada solo por panel o industria da el aviso', () => {
    run();
    expect(toast.info).toHaveBeenCalledTimes(1);
    expect(toast.info.calls.mostRecent().args[0]).toContain('La Agenda no está disponible para tu usuario');
  });
});

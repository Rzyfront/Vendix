import { Location } from '@angular/common';
import { Component, DestroyRef, inject, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router, RouterOutlet, provideRouter } from '@angular/router';

import { UnsavedWorkService } from '../../core/app-update/unsaved-work.service';
import { AuthFacade } from '../../core/store/auth/auth.facade';
import { StickyHeaderComponent } from '../components/sticky-header/sticky-header.component';
import { PanelHistoryService } from './panel-history.service';

let storeId = 7;
let mayLeave = true;
let mayEnterReport = true;

@Component({
  standalone: true,
  imports: [RouterOutlet],
  template: `<main style="display:block;height:100px;overflow-y:auto"><router-outlet /></main>`,
})
class PanelLayout {
  constructor() {
    inject(PanelHistoryService).attach('store', inject(DestroyRef));
  }
}

@Component({ standalone: true, template: `<div style="height:900px"></div>` })
class Page {}

/** Pantalla con el encabezado compartido; su módulo padre es /admin/mesas. */
@Component({
  standalone: true,
  imports: [StickyHeaderComponent],
  template: `<app-sticky-header title="Mesa" [showBackButton]="true" backRoute="/admin/mesas" />`,
})
class TablePage {}

@Component({ standalone: true, imports: [RouterOutlet], template: `<router-outlet />` })
class App {}

describe('PanelHistoryService (QUI-1374)', () => {
  let router: Router;
  let location: Location;
  let history: PanelHistoryService;

  const settle = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const touch = () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));

  /** Navegación hecha por la persona: toca algo y la pantalla cambia. */
  async function open(url: string, extras = {}): Promise<void> {
    await settle(2);
    touch();
    await router.navigateByUrl(url, extras);
    await settle();
  }

  async function back(fallback = '/admin/padre', options = {}): Promise<string> {
    touch();
    history.back(fallback, options);
    await settle(60);
    return router.url;
  }

  async function browser(delta: number): Promise<string> {
    touch();
    location.historyGo(delta);
    await settle(60);
    return router.url;
  }

  function saveSomething(): void {
    const work = TestBed.inject(UnsavedWorkService);
    work.mutationStarted();
    work.mutationFinished(true);
  }

  function setup(): void {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: AuthFacade,
          useValue: {
            userId: () => 1,
            userOrganization: () => ({ id: 2 }),
            userStore: () => ({ id: storeId }),
          },
        },
        provideRouter([
          { path: 'auth/login', component: Page },
          {
            path: 'admin',
            component: PanelLayout,
            children: [
              { path: 'mesas/:id', component: TablePage },
              { path: 'reporte', component: Page, canActivate: [() => mayEnterReport || inject(Router).parseUrl('/admin/sin-acceso')] },
              { path: 'productos/:id/edit', component: Page, canDeactivate: [() => mayLeave] },
              { path: '**', component: Page },
            ],
          },
        ]),
      ],
    });
    router = TestBed.inject(Router);
    location = TestBed.inject(Location);
    history = TestBed.inject(PanelHistoryService);
    TestBed.createComponent(App);
    router.setUpLocationChangeListener();
  }

  beforeEach(() => {
    sessionStorage.removeItem('vendix_panel_history');
    storeId = 7;
    mayLeave = true;
    mayEnterReport = true;
    setup();
  });

  afterEach(() => sessionStorage.removeItem('vendix_panel_history'));

  it('el botón del encabezado vuelve al Panel principal si la mesa se abrió desde ahí', async () => {
    await open('/admin/dashboard');
    await open('/admin/mesas/4');
    const fixture = TestBed.createComponent(TablePage);
    await fixture.whenStable();
    touch();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('app-button button')!.click();
    await settle(60);
    expect(router.url).toBe('/admin/dashboard');
  });

  it('Mesas → mesa → «Atrás» vuelve a Mesas', async () => {
    await open('/admin/dashboard');
    await open('/admin/mesas');
    await open('/admin/mesas/4');
    expect(await back()).toBe('/admin/mesas');
  });

  it('recorre el camino hacia atrás con los filtros del reporte y sin dar vueltas', async () => {
    await open('/admin/reporte');
    await open('/admin/reporte?desde=2026-12-01', { replaceUrl: true });
    await open('/admin/ordenes/5');
    await open('/admin/clientes/9');
    expect(await back()).toBe('/admin/ordenes/5');
    expect(await back()).toBe('/admin/reporte?desde=2026-12-01');
    expect(await back('/admin/informes')).toBe('/admin/informes');
    expect(await back('/admin/informes')).toBe('/admin/informes');
  });

  it('filtrar o cambiar de pestaña en la misma pantalla no cuenta como otra', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes');
    await open('/admin/ordenes?estado=pagada');
    await open('/admin/ordenes?estado=pagada&page=2');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('una pestaña con su propia dirección es la misma pantalla', async () => {
    const tab = document.createElement('button');
    tab.setAttribute('role', 'tab');
    document.body.append(tab);
    await open('/admin/dashboard');
    await open('/admin/contabilidad/asientos');
    tab.click();
    await open('/admin/contabilidad/cuentas');
    await open('/admin/ordenes/5');
    expect(await back()).toBe('/admin/contabilidad/cuentas');
    expect(await back()).toBe('/admin/dashboard');
    tab.remove();
  });

  it('módulo con pestañas → pestaña → formulario → guardar → un solo «Atrás» sale del módulo', async () => {
    const tab = document.createElement('button');
    tab.setAttribute('role', 'tab');
    document.body.append(tab);
    await open('/admin/dashboard');
    await open('/admin/facturacion');
    tab.click();
    await open('/admin/facturacion/perfiles');
    await open('/admin/facturacion/perfiles/new');
    saveSomething();
    await open('/admin/facturacion/perfiles');
    expect(await back()).toBe('/admin/dashboard');
    tab.remove();
  });

  it('lista → detalle → editar → guardar → «Atrás» vuelve a la lista', async () => {
    await open('/admin/productos');
    await open('/admin/productos/3');
    await open('/admin/productos/3/edit');
    saveSomething();
    await open('/admin/productos/3');
    expect(await back()).toBe('/admin/productos');
  });

  it('después de guardar, no reabre el formulario aunque se salga a otra pantalla', async () => {
    await open('/admin/productos');
    await open('/admin/productos/3/edit');
    saveSomething();
    await open('/admin/dashboard');
    expect(await back()).toBe('/admin/productos');
  });

  it('un formulario sin guardar sí es la pantalla anterior', async () => {
    await open('/admin/productos');
    await open('/admin/productos/3/edit');
    await open('/admin/dashboard');
    expect(await back()).toBe('/admin/productos/3/edit');
  });

  it('cancelar un formulario no lo vuelve a abrir', async () => {
    await open('/admin/dashboard');
    await open('/admin/productos/3');
    await open('/admin/productos/3/edit');
    await open('/admin/productos/3');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('una pantalla que redirige sola no atrapa el «Atrás»', async () => {
    await open('/admin/dashboard');
    await open('/admin/inicio-modulo');
    await router.navigateByUrl('/admin/modulo/seccion');
    await settle();
    expect(await back()).toBe('/admin/dashboard');
  });

  it('sin pantalla anterior va al módulo padre con sus parámetros y no se queda dando vueltas', async () => {
    await open('/admin/mesas/4');
    expect(await back('/admin/mesas', { queryParams: { page: 2 } })).toBe('/admin/mesas?page=2');
    expect(await back('/admin')).toBe('/admin');
  });

  it('un destino explícito manda, y si es la pantalla anterior vuelve a ella', async () => {
    await open('/admin/caja?session=8');
    await open('/admin/clientes/9');
    await open('/admin/ordenes/5');
    expect(await back('/admin/caja', { queryParams: { session: '8' }, explicit: true })).toBe('/admin/caja?session=8');

    await open('/admin/ordenes/6');
    const before = (location.getState() as { vxPanel: string }).vxPanel;
    await back('/admin/caja', { queryParams: { session: '8' }, explicit: true });
    expect(router.url).toBe('/admin/caja?session=8');
    expect(await browser(1)).toBe('/admin/ordenes/6');
    expect((location.getState() as { vxPanel: string }).vxPanel).toBe(before);
  });

  it('se combina con el «atrás» y el «adelante» del navegador', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes');
    await open('/admin/ordenes/5');
    await open('/admin/clientes/9');
    expect(await browser(-1)).toBe('/admin/ordenes/5');
    expect(await back()).toBe('/admin/ordenes');
    expect(await browser(1)).toBe('/admin/ordenes/5');
    expect(await browser(1)).toBe('/admin/clientes/9');
    expect(await back()).toBe('/admin/ordenes/5');
    await open('/admin/mesas');
    expect(await back()).toBe('/admin/ordenes/5');
    expect(await back()).toBe('/admin/ordenes');
    expect(await browser(-1)).toBe('/admin/dashboard');
  });

  it('un doble toque no salta una pantalla de más', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes');
    await open('/admin/ordenes/5');
    history.back('/admin/padre');
    history.back('/admin/padre');
    await settle(60);
    expect(router.url).toBe('/admin/ordenes');
  });

  it('con cambios sin guardar, quedarse conserva la pantalla y el camino', async () => {
    await open('/admin/dashboard');
    await open('/admin/productos');
    await open('/admin/productos/3/edit');
    mayLeave = false;
    expect(await back()).toBe('/admin/productos/3/edit');
    expect(location.path()).toBe('/admin/productos/3/edit');
    expect(await browser(-1)).toBe('/admin/productos/3/edit');
    expect(location.path()).toBe('/admin/productos/3/edit');
    mayLeave = true;
    expect(await back()).toBe('/admin/productos');
    expect(await browser(-1)).toBe('/admin/dashboard');
  });

  it('quedarse tras tocar un enlace con cambios sin guardar conserva el camino, también al recargar', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes');
    await open('/admin/productos/3/edit');
    const mark = (location.getState() as { vxPanel: string }).vxPanel;
    mayLeave = false;
    await open('/admin/clientes');
    expect(router.url).toBe('/admin/productos/3/edit');
    expect((location.getState() as { vxPanel: string }).vxPanel).toBe(mark);
    mayLeave = true;
    await open('/admin/clientes');
    expect(await back()).toBe('/admin/productos/3/edit');
    expect(await back()).toBe('/admin/ordenes');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('Panel → Fiscal → asistente terminado → Fiscal → «Atrás» vuelve al Panel', async () => {
    await open('/admin/dashboard');
    await open('/admin/fiscal');
    await open('/admin/fiscal/wizard');
    history.finish();
    await open('/admin/fiscal');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('Panel → Mesas → mesa cobrada y cerrada → Mesas → «Atrás» vuelve al Panel', async () => {
    await open('/admin/dashboard');
    await open('/admin/mesas');
    await open('/admin/mesas/4');
    history.finish();
    await open('/admin/mesas');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('una mesa cerrada no se reabre en ninguna de las veces que se pasó por ella', async () => {
    await open('/admin/dashboard');
    await open('/admin/mesas');
    await open('/admin/mesas/4');
    await open('/admin/ordenes/5');
    await open('/admin/mesas/4');
    history.finish();
    await open('/admin/mesas');
    expect(await back()).toBe('/admin/ordenes/5');
    expect(await back()).toBe('/admin/mesas');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('una mesa que sigue abierta sí se vuelve a abrir', async () => {
    await open('/admin/dashboard');
    await open('/admin/mesas');
    await open('/admin/mesas/4');
    await open('/admin/mesas');
    expect(await back()).toBe('/admin/mesas/4');
  });

  it('un envío de fondo, terminado o en curso, no hace pasar por guardado un formulario', async () => {
    const work = TestBed.inject(UnsavedWorkService);
    await open('/admin/productos/3/edit');
    work.mutationStarted(false);
    work.mutationFinished(false, false);
    work.mutationStarted(false);
    await open('/admin/dashboard');
    expect(await back()).toBe('/admin/productos/3/edit');
  });

  it('una pantalla que ya no se puede ver pasa por su guarda', async () => {
    await open('/admin/dashboard');
    await open('/admin/reporte');
    await open('/admin/ordenes/5');
    mayEnterReport = false;
    expect(await back()).toBe('/admin/sin-acceso');
    expect(await back()).toBe('/admin/dashboard');
  });

  it('al cambiar de tienda o salir del panel el camino se borra', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes');
    storeId = 8;
    expect(await back('/admin/padre')).toBe('/admin/padre');

    await open('/admin/ordenes');
    await open('/auth/login');
    await open('/admin/mesas');
    expect(await back('/admin/padre')).toBe('/admin/padre');
  });

  it('recargar conserva el camino; una pestaña nueva empieza sin camino', async () => {
    await open('/admin/dashboard');
    await open('/admin/ordenes/5');
    const state = location.getState();
    const saved = sessionStorage.getItem('vendix_panel_history')!;

    const reload = async (kept: unknown): Promise<void> => {
      TestBed.resetTestingModule();
      sessionStorage.setItem('vendix_panel_history', saved);
      setup();
      location.replaceState('/admin/ordenes/5', '', kept);
      router.initialNavigation();
      await settle(60);
    };

    await reload(state);
    // En la prueba el navegador simulado no guarda la entrada anterior: se abre en el lugar de esta.
    expect(await back()).toBe('/admin/dashboard');

    await reload(null);
    expect(await back('/admin/padre')).toBe('/admin/padre');
  });

  it('devuelve la posición de la pantalla anterior', async () => {
    const fixture = TestBed.createComponent(App);
    // El servicio usa el primer <main> de la página: el de esta prueba, aunque otra dejara uno suelto.
    document.body.prepend(fixture.nativeElement);
    await open('/admin/ordenes');
    const main = document.querySelector('main')!;
    main.scrollTop = 320;
    await open('/admin/ordenes/5');
    main.scrollTop = 0;
    await back();
    expect(document.querySelector('main')!.scrollTop).toBe(320);
    fixture.nativeElement.remove();
  });

  it('no guarda más de 50 pantallas', async () => {
    await open('/admin/dashboard');
    let ends = 0;
    router.events.subscribe((event) => event instanceof NavigationEnd && ends++);
    for (let i = 0; i < 60; i++) {
      await settle(2);
      touch();
      await router.navigateByUrl(`/admin/ordenes/${i}`);
    }
    expect(ends).toBe(60);
    expect(JSON.parse(sessionStorage.getItem('vendix_panel_history')!).entries.length).toBe(50);
    expect(await back()).toBe('/admin/ordenes/58');
  });
});

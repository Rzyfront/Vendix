import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import {
  Component,
  EnvironmentInjector,
  createEnvironmentInjector,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NavigationEnd, Router, RouterOutlet, provideRouter } from '@angular/router';
import { filter, firstValueFrom } from 'rxjs';

import { StoreScrollMemoryService } from './store-scroll-memory.service';

/** Alto de la lista; simula el contenido que llega por partes (API, «Ver más»). */
const listHeight = signal(4000);

@Component({
  selector: 'app-test-list',
  template: `<div class="list" [style.height.px]="listHeight()"></div>`,
})
class ListPageComponent {
  readonly listHeight = listHeight;
}

@Component({
  selector: 'app-test-detail',
  template: `<div style="height: 300px"></div>`,
})
class DetailPageComponent {}

@Component({
  selector: 'app-test-host',
  imports: [RouterOutlet],
  template: `<router-outlet />`,
})
class HostComponent {}

/**
 * Hotfix 21-dic (Rafael): al agregar desde el detalle (o con «atrás» del
 * navegador) la tienda vuelve a la MISMA vista (misma URL con sus query
 * params) y a la MISMA altura, aunque la lista se vuelva a cargar por partes.
 */
describe('StoreScrollMemoryService — volver al mismo lugar', () => {
  let router: Router;
  let location: Location;
  let memory: StoreScrollMemoryService;
  let scope: EnvironmentInjector;

  const settle = async (): Promise<void> => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  };

  /** Navega como el layout: avisa al servicio en cada `NavigationEnd`. */
  let restoredOnLastEnd = false;

  beforeEach(async () => {
    listHeight.set(4000);
    scopeDestroyed = false;
    history.scrollRestoration = 'auto';
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideLocationMocks(),
        provideRouter([
          { path: '', component: ListPageComponent },
          { path: 'catalog', component: ListPageComponent },
          { path: 'products/:slug', component: DetailPageComponent },
        ]),
      ],
    });
    router = TestBed.inject(Router);
    location = TestBed.inject(Location);
    scope = createEnvironmentInjector(
      [StoreScrollMemoryService],
      TestBed.inject(EnvironmentInjector),
    );
    memory = scope.get(StoreScrollMemoryService);
    router.events
      .pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd))
      .subscribe((e) => {
        restoredOnLastEnd = memory.restoreOnNavigationEnd(e.urlAfterRedirects);
      });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.autoDetectChanges();
    // Como en la app: la navegación inicial activa el escucha de «atrás».
    router.initialNavigation();
    await router.navigateByUrl('/');
    await settle();
  });

  let scopeDestroyed = false;
  const destroyScope = (): void => {
    if (scopeDestroyed) return;
    scopeDestroyed = true;
    scope.destroy();
  };

  afterEach(() => {
    destroyScope();
    window.scrollTo({ top: 0, behavior: 'instant' });
  });

  const back = async (): Promise<void> => {
    const done = firstValueFrom(
      router.events.pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd)),
    );
    location.back();
    await done;
    await settle();
  };

  it('vuelve a la misma URL (con query params) y a la misma altura', async () => {
    const listUrl = '/catalog?category_ids=3&sort=price_asc&page=2';
    await router.navigateByUrl(listUrl);
    await settle();
    window.scrollTo({ top: 1500, behavior: 'instant' });

    await router.navigateByUrl('/products/samsung-galaxy-s24-ultra');
    await settle();
    expect(memory.savedPosition(listUrl)).toBe(1500);
    window.scrollTo({ top: 0, behavior: 'instant' });

    // «Agregar a la orden» / «atrás» del navegador.
    await back();
    expect(router.url).toBe(listUrl);
    expect(restoredOnLastEnd).toBeTrue();
    expect(window.scrollY).toBe(1500);
  });

  it('si la lista vuelve corta y crece después (carga diferida), llega a la altura guardada', async () => {
    await router.navigateByUrl('/catalog?page=3');
    await settle();
    window.scrollTo({ top: 2500, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();

    listHeight.set(600); // la lista recién recreada aún no tiene productos
    await back();
    expect(window.scrollY).toBeLessThan(2500);

    listHeight.set(4000); // llegan los productos
    await settle();
    expect(window.scrollY).toBe(2500);
  });

  it('si la persona desplaza mientras carga, no se le fuerza la altura', async () => {
    await router.navigateByUrl('/catalog');
    await settle();
    window.scrollTo({ top: 2000, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();

    listHeight.set(600);
    await back();
    window.dispatchEvent(new Event('wheel'));
    window.scrollTo({ top: 0, behavior: 'instant' });
    listHeight.set(4000);
    await settle();
    expect(window.scrollY).toBe(0);
  });

  it('una navegación hacia adelante no restaura (sube al inicio como siempre)', async () => {
    await router.navigateByUrl('/catalog');
    await settle();
    window.scrollTo({ top: 900, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();
    await router.navigateByUrl('/catalog');
    expect(restoredOnLastEnd).toBeFalse();
  });

  it('pone el navegador en restauración manual y la devuelve al salir de la tienda', () => {
    expect(history.scrollRestoration).toBe('manual');
    destroyScope();
    expect(history.scrollRestoration).toBe('auto');
  });
});

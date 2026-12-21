import { Location } from '@angular/common';
import { provideLocationMocks } from '@angular/common/testing';
import {
  Component,
  DestroyRef,
  ElementRef,
  EnvironmentInjector,
  afterNextRender,
  inject,
  viewChild,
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
/** Alto de lo que va sobre la rejilla (barra de orden/página, esqueleto). */
const headHeight = signal(0);

@Component({
  selector: 'app-test-list',
  template: `
    <div class="head" [style.height.px]="headHeight()"></div>
    <div class="list" [style.height.px]="listHeight()"></div>
  `,
})
class ListPageComponent {
  readonly listHeight = listHeight;
  readonly headHeight = headHeight;
}

/** Alto del contenido de la columna desplazable (catálogo en computador). */
const columnContentHeight = signal(4000);
/** Servicio del alcance de la prueba (lo provee el layout en la app). */
let activeMemory: StoreScrollMemoryService | null = null;

@Component({
  selector: 'app-test-column-list',
  template: `
    <div #column class="column" style="height: 300px; overflow-y: auto">
      <div [style.height.px]="columnContentHeight()"></div>
    </div>
  `,
})
class ColumnListPageComponent {
  readonly columnContentHeight = columnContentHeight;
  readonly column = viewChild.required<ElementRef<HTMLElement>>('column');
  private readonly destroyRef = inject(DestroyRef);
  private readonly register = afterNextRender(() => {
    const unregister = activeMemory?.registerScrollContainer(this.column().nativeElement);
    if (unregister) this.destroyRef.onDestroy(unregister);
  });
}

/** Columna desplazable visible en la pantalla actual. */
const column = (): HTMLElement => document.querySelector('.column') as HTMLElement;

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
 * Al agregar desde el detalle (o con «atrás» del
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
    headHeight.set(0);
    columnContentHeight.set(4000);
    scopeDestroyed = false;
    history.scrollRestoration = 'auto';
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideLocationMocks(),
        provideRouter([
          { path: '', component: ListPageComponent },
          { path: 'catalog', component: ListPageComponent },
          { path: 'column', component: ColumnListPageComponent },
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
    activeMemory = memory;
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
    activeMemory = null;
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

  it('al llegar a la altura suelta la restauración: un cambio de alto posterior no devuelve la página', async () => {
    await router.navigateByUrl('/catalog');
    await settle();
    window.scrollTo({ top: 1200, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();

    await back();
    expect(window.scrollY).toBe(1200);

    // La persona arrastra la barra de scroll (sin wheel ni pointerdown).
    window.scrollTo({ top: 0, behavior: 'instant' });
    listHeight.set(5000); // carga una imagen o el pie
    await settle();
    expect(window.scrollY).toBe(0);
  });

  it('página 2 con orden: si la rejilla se sigue acomodando tras llegar a la altura, la ventana no se corre', async () => {
    const listUrl = '/catalog?sort=name_asc&page=2';
    await router.navigateByUrl(listUrl);
    await settle();
    window.scrollTo({ top: 641, behavior: 'instant' });
    await router.navigateByUrl('/products/l-uht-entera-colanta');
    await settle();

    // Vuelve con la rejilla a medias: ya alcanza la altura guardada…
    listHeight.set(3953);
    await back();
    expect(window.scrollY).toBe(641);

    // …y después se acomoda: aparece la barra de arriba (+47 px; el anclaje del
    // navegador correría la ventana) y la rejilla queda con su alto final.
    headHeight.set(47);
    await settle();
    expect(window.scrollY).toBe(641);
    listHeight.set(3906);
    await settle();
    expect(window.scrollY).toBe(641);
  });

  it('página 2 con orden («atrás»): la lista vuelve corta, crece antes del evento scroll y luego se acomoda; no se suelta ni se corre', async () => {
    const listUrl = '/catalog?sort=name&page=2';
    await router.navigateByUrl(listUrl);
    await settle();
    window.scrollTo({ top: 641, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();

    listHeight.set(600); // esqueleto: la ventana queda recortada
    const done = firstValueFrom(
      router.events.pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd)),
    );
    location.back();
    await done;
    expect(window.scrollY).toBeLessThan(641);
    // Llegan las tarjetas en el mismo cuadro, antes de que se despache el
    // `scroll` del recorte: no es la persona arrastrando la barra.
    // (El estilo directo adelanta el alto; la señal evita que la detección de
    // cambios lo devuelva a 600.)
    listHeight.set(3953);
    (document.querySelector('.list') as HTMLElement).style.height = '3953px';
    await settle();
    headHeight.set(47); // aparece la barra de arriba
    await settle();
    expect(window.scrollY).toBe(641);
  });

  it('cuando el contenido queda quieto en la altura, suelta: un cambio posterior no devuelve la página', async () => {
    await router.navigateByUrl('/catalog?sort=name_asc&page=2');
    await settle();
    window.scrollTo({ top: 900, behavior: 'instant' });
    await router.navigateByUrl('/products/x');
    await settle();

    await back();
    expect(window.scrollY).toBe(900);
    await new Promise<void>((resolve) => setTimeout(resolve, 800));
    expect(document.documentElement.style.overflowAnchor).toBe('');

    window.scrollTo({ top: 300, behavior: 'instant' });
    headHeight.set(47); // carga una imagen arriba
    await settle();
    expect(window.scrollY).not.toBe(900);
  });

  describe('lista que desplaza en su propia columna (catálogo en computador)', () => {
    it('guarda la altura de la columna con la misma clave y la restaura al volver, aunque cargue por partes', async () => {
      const listUrl = '/column?sort=name&page=2';
      await router.navigateByUrl(listUrl);
      await settle();
      column().scrollTop = 1100;

      await router.navigateByUrl('/products/x');
      await settle();
      expect(memory.savedContainerPosition(listUrl)).toBe(1100);

      columnContentHeight.set(500); // la lista recién recreada aún sin productos
      await back();
      expect(router.url).toBe(listUrl);
      expect(restoredOnLastEnd).toBeTrue();
      expect(column().scrollTop).toBeLessThan(1100);

      columnContentHeight.set(4000); // llegan los productos
      await settle();
      expect(column().scrollTop).toBe(1100);
    });

    it('si la persona desplaza mientras carga, no se le fuerza la altura de la columna', async () => {
      await router.navigateByUrl('/column');
      await settle();
      column().scrollTop = 900;
      await router.navigateByUrl('/products/x');
      await settle();

      columnContentHeight.set(500);
      await back();
      window.dispatchEvent(new Event('wheel'));
      const where_user_left_it = column().scrollTop;
      expect(where_user_left_it).toBeLessThan(900);
      columnContentHeight.set(4000);
      await settle();
      expect(column().scrollTop).toBe(where_user_left_it);
    });

    it('una navegación hacia adelante no restaura la columna', async () => {
      await router.navigateByUrl('/column');
      await settle();
      column().scrollTop = 700;
      await router.navigateByUrl('/products/x');
      await settle();
      await router.navigateByUrl('/column');
      await settle();
      expect(restoredOnLastEnd).toBeFalse();
      expect(column().scrollTop).toBe(0);
    });
  });
});

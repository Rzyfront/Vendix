import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, PLATFORM_ID, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationStart, Router } from '@angular/router';

/** Gestos con los que la persona toma el control del desplazamiento. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Hotfix 21-dic (Rafael): memoria de desplazamiento de la tienda por URL.
 *
 * Al salir de una pantalla guarda su altura (clave = URL completa, con query
 * params). Al volver con «atrás» (el del navegador o el `location.back()` de
 * «Agregar a la orden» en el detalle) la pantalla se recrea y su contenido
 * llega por partes (productos de la API, bloques `@defer`, imágenes), así que
 * la altura guardada se vuelve a aplicar cada vez que el documento cambia de
 * alto (`ResizeObserver`) hasta que la persona desplaza, toca o teclea, o hasta
 * la siguiente navegación. Sin temporizadores: la altura se alcanza en cuanto
 * el contenido la permite.
 *
 * Se provee en el layout de la tienda (`StoreEcommerceLayoutComponent`) y vive
 * con él: no toca el router global ni las demás apps. Mientras vive pone
 * `history.scrollRestoration = 'manual'` para que el navegador no salte a una
 * altura propia antes de que la pantalla tenga contenido.
 */
@Injectable()
export class StoreScrollMemoryService {
  private readonly router = inject(Router);
  private readonly document = inject(DOCUMENT);
  private readonly is_browser = isPlatformBrowser(inject(PLATFORM_ID));

  private readonly positions = new Map<string, number>();
  private current_url: string = this.router.url;
  private popstate_pending = false;
  private stop_current: (() => void) | null = null;

  constructor() {
    const win = this.document.defaultView;
    if (!this.is_browser || !win) return;

    const destroy_ref = inject(DestroyRef);
    const history = win.history;
    const previous_restoration = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    destroy_ref.onDestroy(() => {
      this.stopRestore();
      history.scrollRestoration = previous_restoration;
    });

    this.router.events
      .pipe(takeUntilDestroyed(destroy_ref))
      .subscribe((event) => {
        if (event instanceof NavigationStart) {
          this.stopRestore();
          this.positions.set(this.current_url, win.scrollY);
          this.popstate_pending = event.navigationTrigger === 'popstate';
        } else if (event instanceof NavigationEnd) {
          this.current_url = event.urlAfterRedirects;
        }
      });
  }

  /**
   * Llamar en `NavigationEnd`. Si la navegación fue «atrás/adelante» y la URL
   * tiene altura guardada, la restaura y devuelve `true` (quien llama no debe
   * subir al inicio). En cualquier otro caso devuelve `false`.
   */
  restoreOnNavigationEnd(url: string): boolean {
    const was_popstate = this.popstate_pending;
    this.popstate_pending = false;
    const top = this.positions.get(url);
    if (!this.is_browser || !was_popstate || top === undefined) return false;
    this.restore(top);
    return true;
  }

  /** Altura guardada de una URL (para pruebas y diagnóstico). */
  savedPosition(url: string): number | undefined {
    return this.positions.get(url);
  }

  private restore(top: number): void {
    const win = this.document.defaultView;
    const body = this.document.body;
    if (!win || !body) return;
    this.stopRestore();

    const apply = (): void => {
      win.scrollTo({ top, left: 0, behavior: 'instant' });
    };
    const release = (): void => this.stopRestore();
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    observer?.observe(body);
    for (const type of USER_SCROLL_EVENTS) {
      win.addEventListener(type, release, { capture: true, passive: true });
    }
    this.stop_current = () => {
      observer?.disconnect();
      for (const type of USER_SCROLL_EVENTS) {
        win.removeEventListener(type, release, { capture: true });
      }
    };
    apply();
  }

  private stopRestore(): void {
    this.stop_current?.();
    this.stop_current = null;
  }
}

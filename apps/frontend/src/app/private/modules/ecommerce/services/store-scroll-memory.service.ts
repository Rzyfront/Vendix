import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, PLATFORM_ID, inject } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationStart, Router } from '@angular/router';

/** Gestos con los que la persona toma el control del desplazamiento. */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * La ventana se da por asentada cuando ya está en su altura y el documento
 * lleva este tiempo sin cambiar de alto (esqueleto → tarjetas, imágenes).
 */
const WINDOW_SETTLE_MS = 600;
/** Tope de la restauración de la ventana aunque el contenido siga cambiando. */
const WINDOW_RESTORE_MAX_MS = 4000;

/** Altura guardada de una pantalla: la de la ventana y la de su contenedor. */
interface SavedScroll {
  window: number;
  container: number;
}

/**
 * Memoria de desplazamiento de la tienda por URL.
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
 * En computador el catálogo no desplaza la ventana sino su propia columna
 * (`.catalog-main` con `overflow-y: auto`). Esa pantalla registra el contenedor
 * con `registerScrollContainer()` y su altura se guarda y restaura igual que la
 * de la ventana, con la misma clave. En celular la columna no desplaza
 * (`overflow: visible`), su altura es 0 y solo cuenta la de la ventana.
 *
 * La ventana no se suelta al primer acierto: tras llegar a la altura la
 * rejilla se sigue acomodando (página y orden en celular) y el anclaje de
 * scroll del navegador la correría. Mientras restaura se apaga ese anclaje
 * (`overflow-anchor: none`) y la altura se vuelve a aplicar en cada cambio de
 * alto hasta que el documento queda quieto `WINDOW_SETTLE_MS` en la altura, con
 * tope `WINDOW_RESTORE_MAX_MS`. Si la ventana se mueve sola sin que sea un
 * recorte por falta de alto (la persona arrastra la barra), se suelta. La
 * columna del computador se suelta al llegar a la altura.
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

  private readonly positions = new Map<string, SavedScroll>();
  private current_url: string = this.router.url;
  private popstate_pending = false;
  private container: HTMLElement | null = null;
  /** Altura del contenedor pendiente de aplicar cuando la pantalla lo registre. */
  private pending_container_top: number | null = null;
  private stop_window: (() => void) | null = null;
  private stop_container: (() => void) | null = null;

  constructor() {
    const win = this.document.defaultView;
    if (!this.is_browser || !win) return;

    const destroy_ref = inject(DestroyRef);
    const history = win.history;
    const previous_restoration = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    destroy_ref.onDestroy(() => {
      this.stopRestore();
      this.container = null;
      history.scrollRestoration = previous_restoration;
    });

    this.router.events
      .pipe(takeUntilDestroyed(destroy_ref))
      .subscribe((event) => {
        if (event instanceof NavigationStart) {
          this.stopRestore();
          this.positions.set(this.current_url, {
            window: win.scrollY,
            container: this.container?.scrollTop ?? 0,
          });
          this.popstate_pending = event.navigationTrigger === 'popstate';
        } else if (event instanceof NavigationEnd) {
          this.current_url = event.urlAfterRedirects;
        }
      });
  }

  /**
   * Registra el contenedor que desplaza la lista cuando no es la ventana.
   * Devuelve la función que lo da de baja (llamarla al destruir la pantalla).
   * Si hay una altura pendiente para la URL actual, se aplica en ese momento.
   */
  registerScrollContainer(element: HTMLElement): () => void {
    if (!this.is_browser) return () => undefined;
    this.container = element;
    const pending = this.pending_container_top;
    this.pending_container_top = null;
    if (pending !== null) this.restoreContainer(element, pending);
    return () => {
      if (this.container !== element) return;
      this.stopContainerRestore();
      this.container = null;
    };
  }

  /**
   * Llamar en `NavigationEnd`. Si la navegación fue «atrás/adelante» y la URL
   * tiene altura guardada, la restaura y devuelve `true` (quien llama no debe
   * subir al inicio). En cualquier otro caso devuelve `false`.
   */
  restoreOnNavigationEnd(url: string): boolean {
    const was_popstate = this.popstate_pending;
    this.popstate_pending = false;
    const saved = this.positions.get(url);
    if (!this.is_browser || !was_popstate || saved === undefined) return false;
    this.restoreWindow(saved.window);
    if (saved.container > 0) {
      if (this.container) this.restoreContainer(this.container, saved.container);
      else this.pending_container_top = saved.container;
    }
    return true;
  }

  /** Altura de ventana guardada de una URL (para pruebas y diagnóstico). */
  savedPosition(url: string): number | undefined {
    return this.positions.get(url)?.window;
  }

  /** Altura del contenedor guardada de una URL (para pruebas y diagnóstico). */
  savedContainerPosition(url: string): number | undefined {
    return this.positions.get(url)?.container;
  }

  private restoreWindow(top: number): void {
    const win = this.document.defaultView;
    const body = this.document.body;
    if (!win || !body) return;
    this.stopWindowRestore();

    const root = this.document.documentElement;
    const previous_anchor = root.style.overflowAnchor;
    root.style.overflowAnchor = 'none';

    let settle_timer: ReturnType<typeof setTimeout> | undefined;
    /** Altura en que quedó la ventana tras el último `scrollTo` propio (con recorte). */
    let applied_y = win.scrollY;
    const reached = (): boolean => Math.abs(win.scrollY - top) < 2;
    const scheduleSettle = (): void => {
      clearTimeout(settle_timer);
      if (reached()) settle_timer = setTimeout(() => this.stopWindowRestore(), WINDOW_SETTLE_MS);
    };
    const apply = (): void => {
      win.scrollTo({ top, left: 0, behavior: 'instant' });
      applied_y = win.scrollY;
      scheduleSettle();
    };
    /**
     * El evento `scroll` llega un cuadro después: se compara con la altura que
     * dejó el último `scrollTo` propio, no con la meta (el contenido pudo crecer
     * entretanto). Si la ventana se movió a otro lado y no es un recorte porque
     * el documento se acortó, la persona tomó el control (arrastró la barra).
     */
    const onScroll = (): void => {
      if (Math.abs(win.scrollY - applied_y) < 2) return;
      const max_top = Math.max(0, root.scrollHeight - win.innerHeight);
      const clamped = win.scrollY >= max_top - 1 && max_top < top;
      if (clamped) applied_y = win.scrollY;
      else this.stopWindowRestore();
    };
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    observer?.observe(body);
    win.addEventListener('scroll', onScroll, { passive: true });
    const max_timer = setTimeout(() => this.stopWindowRestore(), WINDOW_RESTORE_MAX_MS);
    this.stop_window = this.withUserRelease(win, () => {
      observer?.disconnect();
      win.removeEventListener('scroll', onScroll);
      clearTimeout(settle_timer);
      clearTimeout(max_timer);
      root.style.overflowAnchor = previous_anchor;
    });
    apply();
  }

  /**
   * El contenedor tiene alto fijo: lo que crece es su contenido, que además
   * cambia de nodos (esqueleto → rejilla). Se observan sus hijos directos y se
   * vuelven a observar cuando cambian.
   */
  private restoreContainer(element: HTMLElement, top: number): void {
    const win = this.document.defaultView;
    if (!win) return;
    this.stopContainerRestore();

    const apply = (): void => {
      element.scrollTop = top;
      if (Math.abs(element.scrollTop - top) < 2) this.stopContainerRestore();
    };
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    const observeChildren = (): void => {
      resize?.disconnect();
      resize?.observe(element);
      for (const child of Array.from(element.children)) resize?.observe(child);
    };
    const mutation =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            observeChildren();
            apply();
          });
    observeChildren();
    mutation?.observe(element, { childList: true });
    this.stop_container = this.withUserRelease(win, () => {
      resize?.disconnect();
      mutation?.disconnect();
    });
    apply();
  }

  /**
   * Suelta la restauración en cuanto la persona desplaza, toca o teclea.
   * Devuelve la función que desconecta todo (observadores y escuchas).
   */
  private withUserRelease(win: Window, disconnect: () => void): () => void {
    const release = (): void => this.stopRestore();
    for (const type of USER_SCROLL_EVENTS) {
      win.addEventListener(type, release, { capture: true, passive: true });
    }
    return () => {
      disconnect();
      for (const type of USER_SCROLL_EVENTS) {
        win.removeEventListener(type, release, { capture: true });
      }
    };
  }

  private stopWindowRestore(): void {
    const stop = this.stop_window;
    this.stop_window = null;
    stop?.();
  }

  private stopContainerRestore(): void {
    const stop = this.stop_container;
    this.stop_container = null;
    stop?.();
  }

  private stopRestore(): void {
    this.stopWindowRestore();
    this.stopContainerRestore();
    this.pending_container_top = null;
  }
}

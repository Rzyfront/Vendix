import {
  DestroyRef,
  Directive,
  ElementRef,
  Injectable,
  PLATFORM_ID,
  inject,
  signal,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';

/** Pantallas táctiles: sin hover real. No se decide por ancho de pantalla. */
export const TOUCH_MEDIA_QUERY = '(hover: none), (pointer: coarse)';
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/**
 * Franja central del viewport (10 % del alto). Es angosta a propósito: en la
 * cuadrícula de 2 columnas del celular solo la fila que cruza el centro queda
 * dentro, no toda la pantalla.
 */
export const VIEW_FOCUS_ROOT_MARGIN = '-45% 0px -45% 0px';

/**
 * QUI-1290: UN solo IntersectionObserver para todas las tarjetas. Avisa a cada
 * tarjeta cuando entra o sale de la franja central; no escucha el scroll.
 */
@Injectable({ providedIn: 'root' })
export class ViewFocusObserverService {
  private readonly platformId = inject(PLATFORM_ID);
  private observer: IntersectionObserver | null = null;
  private readonly listeners = new Map<Element, (inFocus: boolean) => void>();

  /** Solo táctil, sin reducción de movimiento y con IntersectionObserver. */
  isEnabled(): boolean {
    if (!isPlatformBrowser(this.platformId)) return false;
    if (typeof window.matchMedia !== 'function') return false;
    if (typeof IntersectionObserver === 'undefined') return false;
    if (!window.matchMedia(TOUCH_MEDIA_QUERY).matches) return false;
    // Con movimiento reducido el CSS deja la píldora visible directo.
    return !window.matchMedia(REDUCED_MOTION_QUERY).matches;
  }

  observe(el: Element, listener: (inFocus: boolean) => void): void {
    this.observer ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          this.listeners.get(entry.target)?.(entry.isIntersecting);
        }
      },
      { rootMargin: VIEW_FOCUS_ROOT_MARGIN, threshold: 0 },
    );
    this.listeners.set(el, listener);
    this.observer.observe(el);
  }

  unobserve(el: Element): void {
    this.listeners.delete(el);
    this.observer?.unobserve(el);
    if (this.listeners.size === 0) {
      this.observer?.disconnect();
      this.observer = null;
    }
  }
}

/**
 * Marca la tarjeta con `is-view-focus` mientras está en el foco de la pantalla
 * en celular. El CSS expande ahí la píldora de «Agregar»; en computador no hace
 * nada (allá manda el hover y el foco de teclado).
 */
@Directive({
  selector: '[appViewFocus]',
  standalone: true,
  host: { '[class.is-view-focus]': 'inFocus()' },
})
export class ViewFocusDirective {
  readonly inFocus = signal(false);

  constructor() {
    const service = inject(ViewFocusObserverService);
    if (!service.isEnabled()) return;
    const el = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
    service.observe(el, (value) => this.inFocus.set(value));
    inject(DestroyRef).onDestroy(() => service.unobserve(el));
  }
}

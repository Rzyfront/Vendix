import {
  DestroyRef,
  Directive,
  ElementRef,
  afterNextRender,
  inject,
  signal,
} from '@angular/core';

/** What is read from `visualViewport` to know where the keyboard starts. */
export type ScreenViewport = Pick<VisualViewport, 'height' | 'offsetTop' | 'scale'>;

/** Below this height the panes stop shrinking and the page scrolls instead. */
export const FILL_SCREEN_MIN_PX = 320;
/** Browser bars also move the viewport: a keyboard is taller than this. */
const KEYBOARD_MIN_PX = 120;

/**
 * Pixels at the bottom of the scroller hidden by the on-screen keyboard, or
 * `null` while it is closed. iOS and Android keep the layout size and only
 * shrink the visual viewport; iOS also slides it (`offsetTop`), which uncovers
 * part of the bottom with the keyboard still open. With pinch zoom the
 * difference is the zoom, not a keyboard.
 */
export function coveredByKeyboard(
  bottom: number,
  viewport: ScreenViewport | null,
): number | null {
  if (!viewport || Math.abs(viewport.scale - 1) > 0.01) return null;
  if (bottom - viewport.height <= KEYBOARD_MIN_PX) return null;
  return Math.max(0, Math.round(bottom - viewport.offsetTop - viewport.height));
}

/**
 * QUI-1338 · The Bandeja reaches the bottom of the screen, whatever banners the
 * layout shows above it, and ends where the keyboard starts while it is open,
 * so the reply box is never behind it. Its panes scroll inside. Used as a host
 * directive of the two views.
 */
@Directive({
  selector: '[appCrmFillScreen]',
  standalone: true,
})
export class FillScreenDirective {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly destroyRef = inject(DestroyRef);

  /** The on-screen keyboard is open. */
  readonly keyboardOpen = signal(false);

  constructor() {
    afterNextRender(() => {
      const scroller = this.host.parentElement?.closest('main') ?? document.documentElement;
      const viewport = this.readViewport();
      const update = () => this.fit(scroller, viewport);
      const observer = new ResizeObserver(update);
      observer.observe(scroller);
      window.addEventListener('resize', update);
      viewport?.addEventListener('resize', update);
      viewport?.addEventListener('scroll', update);
      update();
      this.destroyRef.onDestroy(() => {
        observer.disconnect();
        window.removeEventListener('resize', update);
        viewport?.removeEventListener('resize', update);
        viewport?.removeEventListener('scroll', update);
      });
    });
  }

  /** Single reading point (the spec replaces it). */
  protected readViewport(): VisualViewport | null {
    return window.visualViewport ?? null;
  }

  private fit(scroller: HTMLElement, viewport: VisualViewport | null): void {
    const box = scroller.getBoundingClientRect();
    const isPage = scroller === document.documentElement;
    const bottom = isPage ? window.innerHeight : box.bottom;
    // Where the host starts with the scroller at its top.
    const top = this.host.getBoundingClientRect().top + scroller.scrollTop;
    const keyboard = coveredByKeyboard(bottom, viewport);
    const covered = keyboard ?? 0;
    const height = Math.max(Math.floor(bottom - covered - top), FILL_SCREEN_MIN_PX);

    this.host.style.height = `${height}px`;
    // Room behind the keyboard, so a very short screen (a phone on its side)
    // can still scroll the reply box above it.
    this.host.style.marginBottom = covered ? `${covered}px` : '';
    this.keyboardOpen.set(keyboard !== null);

    const field = document.activeElement;
    if (covered && field && this.host.contains(field)) {
      const hidden = field.getBoundingClientRect().bottom - (bottom - covered);
      if (hidden > 0) scroller.scrollTop += hidden + 8;
    }
  }
}

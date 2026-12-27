import { Injectable, computed, signal } from '@angular/core';

/** Steps at which a bar entering or leaving the screen is measured again. */
const VISIBILITY_STEPS = Array.from({ length: 21 }, (_, step) => step / 20);

/**
 * QUI-1446 · Bars with a page's main buttons that the floating Vex must not
 * cover, fixed at the bottom or scrolling with the page. Apart from the
 * position service so a page that only declares its bar does not pull in the
 * preferences.
 */
@Injectable({ providedIn: 'root' })
export class VexFabClearanceService {
  private readonly bars = signal<ReadonlyMap<HTMLElement, number>>(new Map());

  /** Pixels taken from the bottom of the screen, 0 while no bar is in sight. */
  readonly height = computed(() => Math.max(0, ...this.bars().values()));

  /** Tracks a bar until the returned function is called. */
  keepClear(bar: HTMLElement): () => void {
    if (typeof ResizeObserver === 'undefined') return () => undefined;
    const measure = () => this.set(bar, this.taken(bar));
    // Also fires when a breakpoint shows or hides the bar (0 when hidden).
    const resized = new ResizeObserver(measure);
    resized.observe(bar);
    // Content growing above the bar moves it without resizing or scrolling.
    const moved =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(measure, { threshold: VISIBILITY_STEPS });
    moved?.observe(bar);
    // Scroll does not bubble: captured, whichever container scrolls.
    const onScroll = { capture: true, passive: true };
    document.addEventListener('scroll', measure, onScroll);
    window.addEventListener('resize', measure);
    return () => {
      resized.disconnect();
      moved?.disconnect();
      document.removeEventListener('scroll', measure, onScroll);
      window.removeEventListener('resize', measure);
      this.set(bar, 0);
    };
  }

  /** From the top of the bar to the bottom of the screen: it may not be flush. */
  private taken(bar: HTMLElement): number {
    const { top, bottom, height } = bar.getBoundingClientRect();
    if (height === 0 || bottom <= 0) return 0;
    return Math.max(0, Math.ceil(window.innerHeight - top));
  }

  private set(bar: HTMLElement, height: number): void {
    if ((this.bars().get(bar) ?? 0) === height) return;
    this.bars.update((bars) => {
      const next = new Map(bars);
      if (height > 0) next.set(bar, height);
      else next.delete(bar);
      return next;
    });
  }
}

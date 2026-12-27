import { Injectable, computed, signal } from '@angular/core';

/**
 * QUI-1446 · Payment bars fixed at the bottom of a page that the floating Vex
 * must not cover. Apart from the position service so a page that only declares
 * its bar does not pull in the preferences.
 */
@Injectable({ providedIn: 'root' })
export class VexFabClearanceService {
  private readonly bars = signal<ReadonlyMap<HTMLElement, number>>(new Map());

  /** Pixels taken from the bottom of the screen, 0 while no bar is painted. */
  readonly height = computed(() => Math.max(0, ...this.bars().values()));

  /** Tracks a bar until the returned function is called. */
  keepClear(bar: HTMLElement): () => void {
    if (typeof ResizeObserver === 'undefined') return () => undefined;
    // Also fires when a breakpoint shows or hides the bar (0 when hidden).
    const observer = new ResizeObserver(() => this.set(bar, bar.offsetHeight));
    observer.observe(bar);
    return () => {
      observer.disconnect();
      this.set(bar, 0);
    };
  }

  private set(bar: HTMLElement, height: number): void {
    this.bars.update((bars) => {
      const next = new Map(bars);
      if (height > 0) next.set(bar, height);
      else next.delete(bar);
      return next;
    });
  }
}

import { Injectable, computed, signal } from '@angular/core';

/**
 * Tracks Vex chat panels embedded in other admin screens (workflow editor,
 * page and landing builders) while they are open, so the floating Vex button
 * can fade out instead of sitting on top of an open Vex.
 *
 * Panels call `register()` when they open and the returned release callback
 * when they close or are destroyed. A counter (not a boolean) keeps two panels
 * from releasing each other.
 */
@Injectable({ providedIn: 'root' })
export class VexPanelPresenceService {
  private readonly openCount = signal(0);

  /** True while at least one embedded Vex panel is open. */
  readonly anyOpen = computed(() => this.openCount() > 0);

  /** Marks one panel as open; call the returned function exactly once to release it. */
  register(): () => void {
    this.openCount.update((count) => count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.openCount.update((count) => Math.max(0, count - 1));
    };
  }
}

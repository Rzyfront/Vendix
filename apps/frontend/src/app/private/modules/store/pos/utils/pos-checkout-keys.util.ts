/**
 * Keyboard helpers of the POS checkout panel (S11).
 *
 * Pure and framework-free so they can be unit tested with an injectable clock:
 * the shell only feeds them key presses and acts on their answer.
 */

/** Keys that mean "accept the preselected option and move on". */
export const ADVANCE_KEYS: ReadonlySet<string> = new Set(['Enter', 'ArrowRight']);

/** Window within which three consecutive presses count as the quick-sale shortcut. */
export const TRIPLE_PRESS_WINDOW_MS = 1500;

/** Presses needed (inside the window) to fire the quick sale. */
export const TRIPLE_PRESS_COUNT = 3;

/** True when the focused element is a text-entry control (keys must stay with it). */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el?.isContentEditable;
}

/**
 * Counts consecutive advance presses inside a sliding window.
 *
 * `press()` returns the running count (1, 2, 3). On the third press inside the
 * window it returns {@link TRIPLE_PRESS_COUNT} and resets, so one burst fires
 * once. A press older than the window starts a new burst; `reset()` drops it
 * (any other key, focus in a text field, a closed panel).
 */
export class TriplePressDetector {
  private count = 0;
  private lastAt = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly windowMs: number = TRIPLE_PRESS_WINDOW_MS,
  ) {}

  press(): number {
    const t = this.now();
    this.count = this.count > 0 && t - this.lastAt <= this.windowMs ? this.count + 1 : 1;
    this.lastAt = t;
    if (this.count >= TRIPLE_PRESS_COUNT) {
      this.count = 0;
      return TRIPLE_PRESS_COUNT;
    }
    return this.count;
  }

  reset(): void {
    this.count = 0;
    this.lastAt = 0;
  }
}

/** What the sale carries that forbids the zero-decision quick sale. */
export interface QuickSaleFacts {
  hasReservation: boolean;
  hasTable: boolean;
  creditMode: boolean;
  scheduled: boolean;
  /** Delivery, alias, customer, edit or draft mode: anything but the defaults. */
  isDefaultSale: boolean;
  /** The payment CTA is the plain "Cobrar" one and is enabled. */
  canChargeDefault: boolean;
}

/** The triple press only fires the plain default sale; every other case just advances. */
export function canFireQuickSale(f: QuickSaleFacts): boolean {
  return (
    !f.hasReservation &&
    !f.hasTable &&
    !f.creditMode &&
    !f.scheduled &&
    f.isDefaultSale &&
    f.canChargeDefault
  );
}

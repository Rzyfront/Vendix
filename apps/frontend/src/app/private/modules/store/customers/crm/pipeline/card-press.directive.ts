import { DestroyRef, Directive, ElementRef, inject, input, signal } from '@angular/core';

/** Hold before a board card picks up, with the mouse and with a finger alike (QUI-1253). */
export const CARD_HOLD_MS = 350;

/** Same slop as CDK's `dragStartThreshold` (x + y): moving this much before the hold is a swipe. */
const CARD_PRESS_SLOP_PX = 5;

/** The click that ends a press arrives right after the release; later clicks are new ones. */
const TRAILING_CLICK_WINDOW_MS = 300;

/**
 * Long press on a board card (QUI-1253). It pairs with `cdkDragStartDelay`
 * set to the same `CARD_HOLD_MS` on the element: CDK only picks the card up
 * when the pointer stayed still for the hold, and a swipe before it scrolls
 * the board natively (CDK 20 leaves `touch-action` alone until it drags). This
 * directive adds what CDK does not:
 * - the `is-armed` class once the hold is reached, so the card lifts before it moves;
 * - the click that ends a long press or a swipe opens nothing; a short tap or
 *   click still opens the opportunity;
 * - the touch long-press menu stays closed while the card is lifted;
 * - the touch moves of a held card never reach the page pull-to-refresh.
 * Controls that must not start a press stop `pointerdown` themselves.
 */
@Directive({
  selector: '[appCrmCardPress]',
  standalone: true,
  host: {
    '[class.is-armed]': 'armed()',
    '(pointerdown)': 'onPointerDown($event)',
    '(contextmenu)': 'onContextMenu($event)',
  },
})
export class CardPressDirective {
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /** The card cannot move (no pipeline permission): presses do nothing special. */
  readonly disabled = input(false, { alias: 'cardPressDisabled' });

  /** True from the end of the hold until the press is released. */
  readonly armed = signal(false);

  private start: { x: number; y: number } | null = null;
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private clickTimer: ReturnType<typeof setTimeout> | null = null;
  private stopFollowing: (() => void) | null = null;
  /** The current press reached the hold (its touches belong to the drag). */
  private held = false;
  private swallowClick = false;

  constructor() {
    // Capture: runs before the card's own click and before any control inside it.
    const onClick = (event: MouseEvent) => {
      if (!this.swallowClick) return;
      this.swallowClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    // Passive: stopping the propagation never delays the native scroll.
    const shieldTouch = (event: TouchEvent) => {
      if (this.held) event.stopPropagation();
    };
    this.element.addEventListener('click', onClick, true);
    this.element.addEventListener('touchmove', shieldTouch, { passive: true });
    this.element.addEventListener('touchend', shieldTouch, { passive: true });
    inject(DestroyRef).onDestroy(() => {
      this.element.removeEventListener('click', onClick, true);
      this.element.removeEventListener('touchmove', shieldTouch);
      this.element.removeEventListener('touchend', shieldTouch);
      this.endPress();
      this.clearClickTimer();
    });
  }

  protected onPointerDown(event: PointerEvent): void {
    this.endPress();
    this.clearClickTimer();
    this.held = false;
    this.swallowClick = false;
    if (this.disabled() || !event.isPrimary || event.button !== 0) return;
    this.start = { x: event.clientX, y: event.clientY };
    this.holdTimer = setTimeout(() => this.arm(), CARD_HOLD_MS);
    this.follow();
  }

  protected onContextMenu(event: Event): void {
    if (this.armed()) event.preventDefault();
  }

  private arm(): void {
    this.holdTimer = null;
    this.held = true;
    this.swallowClick = true;
    this.armed.set(true);
  }

  /** Follows the press at the document level: the pointer may leave the card. */
  private follow(): void {
    const document = this.element.ownerDocument;
    const move = (event: PointerEvent) => this.onPointerMove(event);
    const end = () => this.release();
    document.addEventListener('pointermove', move, true);
    document.addEventListener('pointerup', end, true);
    document.addEventListener('pointercancel', end, true);
    this.stopFollowing = () => {
      document.removeEventListener('pointermove', move, true);
      document.removeEventListener('pointerup', end, true);
      document.removeEventListener('pointercancel', end, true);
    };
  }

  private onPointerMove(event: PointerEvent): void {
    if (!this.start || this.armed()) return;
    const distance = Math.abs(event.clientX - this.start.x) + Math.abs(event.clientY - this.start.y);
    if (distance < CARD_PRESS_SLOP_PX) return;
    // A swipe (or a quick mouse drag): no hold, and the click that ends it opens nothing.
    if (this.holdTimer !== null) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.start = null;
    this.swallowClick = true;
  }

  private release(): void {
    this.endPress();
    if (this.swallowClick) {
      this.clickTimer = setTimeout(() => {
        this.clickTimer = null;
        this.swallowClick = false;
      }, TRAILING_CLICK_WINDOW_MS);
    }
  }

  private endPress(): void {
    if (this.holdTimer !== null) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this.stopFollowing?.();
    this.stopFollowing = null;
    this.start = null;
    this.armed.set(false);
  }

  private clearClickTimer(): void {
    if (this.clickTimer !== null) clearTimeout(this.clickTimer);
    this.clickTimer = null;
  }
}

/**
 * QUI-977 — initial vertical position of the week/day grids.
 *
 * The grid lives inside a height-capped scroll container
 * (`.calendar-content` in the calendar container), so on open the user
 * would otherwise land at the first row. `CalendarGridAutoScroll` scrolls
 * that container once per "anchor key" (the visible week or day) and never
 * fights the user: when the grid geometry changes later (bookings, store
 * settings or provider schedules arrive and widen the range) it re-anchors
 * only if the user has not scrolled since the last automatic scroll.
 */

/** Nearest element (the start one included) that actually scrolls vertically. */
export function findVerticalScroller(start: HTMLElement | null): HTMLElement | null {
  let node = start;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

export class CalendarGridAutoScroll {
  private anchoredKey: string | null = null;
  private lastAutoTop: number | null = null;

  /**
   * @param host     the view's host element.
   * @param key      identity of the visible period (week start or day).
   * @param fraction position of the target time within the grid body, 0–1
   *                 (same convention as the booking blocks' `top %`).
   * @param bodySelector   grid body whose height maps the time range.
   * @param headerSelector sticky header that covers the top of the scroller.
   */
  apply(
    host: HTMLElement,
    key: string,
    fraction: number,
    bodySelector: string,
    headerSelector: string,
  ): void {
    const body = host.querySelector<HTMLElement>(bodySelector);
    const scroller = findVerticalScroller(host);
    if (!body || !scroller) return;

    const sameKey = key === this.anchoredKey;
    if (sameKey && scroller.scrollTop !== this.lastAutoTop) return; // user scrolled

    const header = host.querySelector<HTMLElement>(headerSelector);
    const bodyTop =
      body.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const clamped = Math.min(Math.max(fraction, 0), 1);
    const target = bodyTop + clamped * body.offsetHeight - (header?.offsetHeight ?? 0);

    scroller.scrollTop = Math.max(0, target);
    this.anchoredKey = key;
    this.lastAutoTop = scroller.scrollTop;
  }
}

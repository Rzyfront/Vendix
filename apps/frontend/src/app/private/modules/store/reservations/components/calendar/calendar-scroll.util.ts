import type { BusinessHours } from '../../../../../../core/models/store-settings.interface';
import {
  CalendarRange,
  DEFAULT_CALENDAR_RANGE,
  initialScrollMinute,
  storeRangeForDates,
} from './calendar-range.util';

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

/**
 * The agenda's only vertical scroll container. The week/day views must not
 * scroll themselves in the agenda: their sticky headers pin to it.
 */
export const CALENDAR_SCROLLER_SELECTOR = '.calendar-content';

/**
 * The `.calendar-content` around `host`, only when it actually overflows
 * vertically. The search never goes past it, so neither the page (`main`)
 * nor the view's own host is ever scrolled; when the whole range fits,
 * there is nothing to do.
 */
export function findVerticalScroller(host: HTMLElement | null): HTMLElement | null {
  const scroller = host?.closest<HTMLElement>(CALENDAR_SCROLLER_SELECTOR) ?? null;
  return scroller && scroller.scrollHeight > scroller.clientHeight ? scroller : null;
}

/** Inputs to place a week/day grid at its opening position. */
export interface CalendarGridAnchor {
  /** Identity of the visible period (week start or day). */
  key: string;
  range: CalendarRange;
  dates: Date[];
  businessHours: Record<string, BusinessHours> | null | undefined;
  stepMinutes: number;
  /** Grid body whose height maps the time range. */
  bodySelector: string;
  /** Sticky header that covers the top of the scroller. */
  headerSelector: string;
  now?: Date;
}

export class CalendarGridAutoScroll {
  private anchoredKey: string | null = null;
  private lastAutoTop: number | null = null;

  /**
   * Shared by the week and day views: the current time (when the period
   * includes today and the time is inside the range) or the store opening.
   */
  anchor(host: HTMLElement, grid: CalendarGridAnchor): void {
    const { range, dates } = grid;
    const opening =
      storeRangeForDates(grid.businessHours, dates)?.start ?? DEFAULT_CALENDAR_RANGE.start;
    const minute = initialScrollMinute(range, opening, dates, grid.now ?? new Date(), grid.stepMinutes);
    this.apply(
      host,
      grid.key,
      (minute - range.start) / (range.end - range.start),
      grid.bodySelector,
      grid.headerSelector,
    );
  }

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

    // Content offset of the body inside the scroller. The header stays
    // pinned at the scroller's top (sticky), so the target row goes right
    // below it: content y of the row minus the header height.
    const header = host.querySelector<HTMLElement>(headerSelector);
    const scrollerTop = scroller.getBoundingClientRect().top + scroller.clientTop;
    const bodyTop = body.getBoundingClientRect().top - scrollerTop + scroller.scrollTop;
    const clamped = Math.min(Math.max(fraction, 0), 1);
    const target = Math.max(0, bodyTop + clamped * body.offsetHeight - (header?.offsetHeight ?? 0));

    if (key === this.anchoredKey && this.userScrolled(scroller, target)) return;

    scroller.scrollTop = target;
    this.anchoredKey = key;
    this.lastAutoTop = scroller.scrollTop;
  }

  /**
   * True when the user moved the scroller since the last automatic scroll.
   * Two browser corrections are not the user: the clamp when the grid
   * shrinks (fewer rows → `scrollTop` cut to the new maximum) and scroll
   * anchoring, which keeps the visible row in place when rows are inserted
   * above it (the position then already equals the new target).
   */
  private userScrolled(scroller: HTMLElement, target: number): boolean {
    const top = scroller.scrollTop;
    if (this.lastAutoTop == null || Math.abs(top - this.lastAutoTop) < 1) return false;
    const maxTop = scroller.scrollHeight - scroller.clientHeight;
    const clampedByShrink = top < this.lastAutoTop && top >= maxTop - 1;
    const keptByAnchoring = Math.abs(top - Math.min(target, maxTop)) < 1;
    return !clampedByShrink && !keptByAnchoring;
  }
}

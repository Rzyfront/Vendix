import {
  Injectable,
  PLATFORM_ID,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import {
  VEX_AVATAR_SCALES,
  VexPreferencesService,
} from '../../../core/services/vex-preferences.service';
import { VexFabClearanceService } from './vex-fab-clearance.service';
import {
  VEX_FAB_DEFAULT_OFFSET_PX,
  VEX_FAB_DESKTOP_MIN_WIDTH_PX,
  VEX_FAB_EDGE_MARGIN_PX,
  VEX_FAB_FIGURE_HEIGHT_PX,
  VEX_FAB_FIGURE_WIDTH_PX,
  VEX_FAB_POSITION_STORAGE_KEY,
  VEX_FAB_SIZE_PX,
  VexFabFigureSize,
  vexFabFigureFor,
  vexFabSizeFor,
} from './vex-floating-avatar.constants';

export interface VexFabPosition {
  /** Distance from the viewport left edge, in CSS pixels. */
  x: number;
  /** Distance from the viewport top edge, in CSS pixels. */
  y: number;
}

/** Side of the viewport the button is parked against. */
export type VexFabSide = 'left' | 'right';

/**
 * What is remembered after a drag. `side` is the source of truth for the
 * horizontal placement; `x` is kept so a value written before `side` existed
 * (and an older build reading this one) still works.
 */
interface StoredVexFabPosition extends VexFabPosition {
  side?: VexFabSide;
}

/**
 * Where the floating Vex button sits. A copy of `VexiDockPositionService` (the
 * old Vexi dock, still used outside the admin) with Vex's own storage key and
 * size, kept apart on purpose so moving Vex can never change how Vexi moves.
 *
 * Same rules as Vexi: the position is always clamped inside the viewport with
 * a 12px margin, a drag ends snapped to the nearest side (only the horizontal
 * axis snaps; the height is whatever the user chose) and only that snapped
 * position is remembered.
 *
 * One rule stricter than Vexi: the button is ALWAYS flush with a side, never
 * left floating mid-screen. The side it parked on is remembered (in memory and
 * in storage) and every placement after a drag (restore, resize, rotation,
 * crossing the desktop breakpoint) puts it back against that side, computed
 * from the current width; only the height is clamped. An `x` re-used against
 * a different width would float (phone rotated, window maximized) or flip
 * sides (Vexi's re-snap compares the old `x` with the new width). Until the
 * first drag the button follows the bottom-right corner instead, as it did
 * while it was fixed.
 *
 * Like the Vexi dock, the size depends on the breakpoint (`vexFabSizeFor()`:
 * 56px on phones and tablets, 62px on desktop) and every bound is computed
 * from the current `size()`, never from a constant: a magnet that reserved 56px
 * for a 62px button would park it 6px short of the edge.
 */
@Injectable({ providedIn: 'root' })
export class VexFabPositionService {
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly preferences = inject(VexPreferencesService).preferences;
  /** Height of the payment bar fixed at the bottom, 0 without one. */
  private readonly clearance = inject(VexFabClearanceService).height;

  readonly position = signal<VexFabPosition>({ x: 0, y: 0 });

  /**
   * Side of the button's box; the geometry every bound is computed from and
   * the size the component paints. Phone/tablet size until the viewport is
   * measured, which cannot happen before the browser has laid out — same
   * constraint as `position`.
   */
  readonly size = signal(VEX_FAB_SIZE_PX);

  /** Figure inside the box, synced with `size` (same breakpoint and scale). */
  readonly figure = signal<VexFabFigureSize>({
    width: VEX_FAB_FIGURE_WIDTH_PX,
    height: VEX_FAB_FIGURE_HEIGHT_PX,
  });

  /** How much the person made Vex grow in this kind of device. */
  readonly factor = signal(1);

  /** Nothing is placed before the browser has laid out the page. */
  private placed = false;

  /** Height to go back to once the bar that pushed the button up is gone. */
  private heightBeforeBar: number | null = null;

  constructor() {
    // Another size (or the account's, once it arrives) is seen at once and
    // never leaves the button outside the screen.
    effect(() => {
      this.preferences();
      untracked(() => {
        if (this.placed) this.reclamp();
      });
    });
    // Sits on top of a payment bar while there is one, then goes back.
    effect(() => {
      const covered = this.clearance() > 0;
      untracked(() => {
        if (!this.placed) return;
        const y = this.heightBeforeBar ?? this.position().y;
        this.heightBeforeBar = covered ? y : null;
        this.reclamp(y);
      });
    });
  }

  /**
   * Side the button was parked on by the last drag, or `null` while it was
   * never dragged (it then follows the bottom-right corner). Set by
   * `snapToEdge()` and by `restore()`; read by every later placement.
   */
  private parkedSide: VexFabSide | null = null;

  /**
   * Restores the stored spot against its side, or drops the button at the
   * bottom-right default. The side wins over the stored `x`: a spot saved in a
   * narrower window would otherwise come back floating away from the edge. The
   * height is clamped: a window that shrank since the last visit (phone
   * rotated, browser resized) would otherwise restore the button off-screen
   * where it can never be dragged back.
   */
  restore(): void {
    if (!this.isBrowser) return;
    this.placed = true;

    // Before the clamp, never after: every bound below is computed from the
    // size, so a stale one would clamp against the previous breakpoint's box.
    this.syncSize();

    const stored = this.read();
    if (!stored) {
      this.parkedSide = null;
      this.position.set(this.clamp(this.defaultPosition()));
      return;
    }

    // Saved before the side was stored: deduced from the center, the same
    // test the magnet uses.
    const side = stored.side ?? this.sideOf(stored.x);
    this.parkedSide = side;
    this.heightBeforeBar = this.clearance() > 0 ? stored.y : null;
    this.position.set(this.parked(side, stored.y));
  }

  moveTo(x: number, y: number): void {
    this.position.set(this.clamp({ x, y }));
  }

  /**
   * Snaps to the nearest horizontal edge after a drag and remembers the
   * result, side included. Vertical placement is whatever the user chose: only
   * the horizontal axis snaps, so the button always parks against a side
   * instead of floating over page content.
   */
  snapToEdge(): void {
    if (!this.isBrowser) return;

    const { x, y } = this.position();
    const side = this.sideOf(x);
    this.parkedSide = side;
    this.heightBeforeBar = null;

    const next = this.parked(side, y);
    this.position.set(next);
    this.persist({ ...next, side });
  }

  /**
   * Re-places the button after a viewport change (resize, rotation) without
   * touching the stored preference. A fresh object every time, so whatever
   * derives from the position (the side the bubble opens to) is re-evaluated
   * too.
   *
   * Always flush with the side it parked on, whether the size changed or not:
   * the `x` of the old width would leave it floating once the window grows
   * (phone rotated to landscape, window maximized) or, when it crosses the
   * desktop breakpoint, on the opposite side. Re-aligning never takes away a
   * spot the user chose, because every drag ends snapped to a side. Never
   * dragged, it follows the bottom-right corner.
   *
   * Also where the button crosses the desktop breakpoint: a resize or a
   * rotation is the only way the size changes after the first paint, and the
   * new bounds have to be applied in the same pass that publishes the new size
   * (same as the Vexi dock's `reclamp()`).
   */
  reclamp(y = this.position().y): void {
    if (!this.isBrowser) return;

    this.syncSize();

    const side = this.parkedSide;
    if (side === null) {
      this.position.set(this.clamp(this.defaultPosition()));
      return;
    }
    this.position.set(this.parked(side, y));
  }

  // ------------------------------------------------------------------

  /**
   * Flush with `side` for the current width and size, at height `y`
   * (clamped).
   */
  private parked(side: VexFabSide, y: number): VexFabPosition {
    const x =
      side === 'left'
        ? VEX_FAB_EDGE_MARGIN_PX
        : window.innerWidth - this.size() - VEX_FAB_EDGE_MARGIN_PX;
    return this.clamp({ x, y });
  }

  /** The magnet's test: which half of the viewport the button's center is on. */
  private sideOf(x: number): VexFabSide {
    return x + this.size() / 2 < window.innerWidth / 2 ? 'left' : 'right';
  }

  private syncSize(): void {
    const width = window.innerWidth;
    const { size_desktop, size_mobile } = this.preferences();
    // A tablet lying down is as wide as a computer, but it is used by touch.
    const desktop =
      width >= VEX_FAB_DESKTOP_MIN_WIDTH_PX &&
      !window.matchMedia?.('(pointer: coarse)').matches;
    const factor = VEX_AVATAR_SCALES[desktop ? size_desktop : size_mobile];
    this.factor.set(factor);
    this.size.set(vexFabSizeFor(width, factor));
    this.figure.set(vexFabFigureFor(width, factor));
  }

  private defaultPosition(): VexFabPosition {
    const size = this.size();
    return {
      x: window.innerWidth - size - VEX_FAB_DEFAULT_OFFSET_PX,
      y: window.innerHeight - size - VEX_FAB_DEFAULT_OFFSET_PX,
    };
  }

  private clamp({ x, y }: VexFabPosition): VexFabPosition {
    const size = this.size();
    const maxX = Math.max(
      VEX_FAB_EDGE_MARGIN_PX,
      window.innerWidth - size - VEX_FAB_EDGE_MARGIN_PX,
    );
    const maxY = Math.max(
      VEX_FAB_EDGE_MARGIN_PX,
      window.innerHeight - this.clearance() - size - VEX_FAB_EDGE_MARGIN_PX,
    );
    return {
      x: Math.min(Math.max(x, VEX_FAB_EDGE_MARGIN_PX), maxX),
      y: Math.min(Math.max(y, VEX_FAB_EDGE_MARGIN_PX), maxY),
    };
  }

  /**
   * Tolerant read: an unreadable value is no value (default spot) and a
   * missing or unknown `side` is left out, so `restore()` deduces it.
   */
  private read(): StoredVexFabPosition | null {
    try {
      const raw = localStorage.getItem(VEX_FAB_POSITION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<
        Record<keyof StoredVexFabPosition, unknown>
      > | null;
      if (typeof parsed?.x !== 'number' || typeof parsed?.y !== 'number') {
        return null;
      }
      const side =
        parsed.side === 'left' || parsed.side === 'right'
          ? parsed.side
          : undefined;
      return { x: parsed.x, y: parsed.y, side };
    } catch {
      return null;
    }
  }

  private persist(pos: StoredVexFabPosition): void {
    try {
      localStorage.setItem(VEX_FAB_POSITION_STORAGE_KEY, JSON.stringify(pos));
    } catch {
      // Private browsing / quota exceeded — position just won't survive a reload.
    }
  }
}

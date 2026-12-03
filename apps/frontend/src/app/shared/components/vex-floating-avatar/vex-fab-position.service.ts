import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import {
  VEX_FAB_DEFAULT_OFFSET_PX,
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
 * Like the Vexi dock, the size depends on the breakpoint (`vexFabSizeFor()`:
 * 56px on phones and tablets, 62px on desktop) and every bound is computed
 * from the current `size()`, never from a constant: a magnet that reserved 56px
 * for a 62px button would park it 6px short of the edge.
 */
@Injectable({ providedIn: 'root' })
export class VexFabPositionService {
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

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

  /**
   * Restores the stored position, or drops the button at the bottom-right
   * default. Always clamped: a window that shrank since the last visit (phone
   * rotated, browser resized) would otherwise restore the button off-screen
   * where it can never be dragged back.
   */
  restore(): void {
    if (!this.isBrowser) return;

    // Before the clamp, never after: every bound below is computed from the
    // size, so a stale one would clamp against the previous breakpoint's box.
    this.syncSize();

    const stored = this.read();
    this.position.set(this.clamp(stored ?? this.defaultPosition()));
  }

  moveTo(x: number, y: number): void {
    this.position.set(this.clamp({ x, y }));
  }

  /**
   * Snaps to the nearest horizontal edge after a drag and remembers the
   * result. Vertical placement is whatever the user chose: only the horizontal
   * axis snaps, so the button always parks against a side instead of floating
   * over page content.
   */
  snapToEdge(): void {
    if (!this.isBrowser) return;

    const { x, y } = this.position();
    const size = this.size();
    const centerX = x + size / 2;
    const snappedX =
      centerX < window.innerWidth / 2
        ? VEX_FAB_EDGE_MARGIN_PX
        : window.innerWidth - size - VEX_FAB_EDGE_MARGIN_PX;

    const next = this.clamp({ x: snappedX, y });
    this.position.set(next);
    this.persist(next);
  }

  /**
   * Re-clamps after a viewport change (resize, rotation) without touching the
   * stored preference. A fresh object every time, so whatever derives from the
   * position (the side the bubble opens to) is re-evaluated too.
   *
   * Also where the button crosses the desktop breakpoint: a resize or a
   * rotation is the only way the size changes after the first paint, and the
   * new bounds have to be applied in the same pass that publishes the new size
   * (same as the Vexi dock's `reclamp()`).
   */
  reclamp(): void {
    if (!this.isBrowser) return;

    const previous = this.size();
    this.syncSize();
    const next = this.size();

    // Crossing the breakpoint is not only a clamp: the button parks flush with
    // a side, and an x computed with the previous size would leave a gap of the
    // difference (6px) with the button floating over the content. Only when the
    // size changed, because re-aligning on every resize would move a button the
    // user left where they wanted. The clamp covers the other case (the window
    // shrinks) by pushing it against the edge on its own.
    if (next !== previous) {
      const { x, y } = this.position();
      const onLeft = x + previous / 2 < window.innerWidth / 2;
      const realignedX = onLeft
        ? VEX_FAB_EDGE_MARGIN_PX
        : window.innerWidth - next - VEX_FAB_EDGE_MARGIN_PX;
      this.position.set(this.clamp({ x: realignedX, y }));
      return;
    }

    this.position.set(this.clamp(this.position()));
  }

  // ------------------------------------------------------------------

  private syncSize(): void {
    const width = window.innerWidth;
    this.size.set(vexFabSizeFor(width));
    this.figure.set(vexFabFigureFor(width));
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
      window.innerHeight - size - VEX_FAB_EDGE_MARGIN_PX,
    );
    return {
      x: Math.min(Math.max(x, VEX_FAB_EDGE_MARGIN_PX), maxX),
      y: Math.min(Math.max(y, VEX_FAB_EDGE_MARGIN_PX), maxY),
    };
  }

  private read(): VexFabPosition | null {
    try {
      const raw = localStorage.getItem(VEX_FAB_POSITION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<VexFabPosition>;
      if (typeof parsed?.x !== 'number' || typeof parsed?.y !== 'number') {
        return null;
      }
      return { x: parsed.x, y: parsed.y };
    } catch {
      return null;
    }
  }

  private persist(pos: VexFabPosition): void {
    try {
      localStorage.setItem(VEX_FAB_POSITION_STORAGE_KEY, JSON.stringify(pos));
    } catch {
      // Private browsing / quota exceeded — position just won't survive a reload.
    }
  }
}

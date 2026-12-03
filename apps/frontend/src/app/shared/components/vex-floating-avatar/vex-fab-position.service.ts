import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import {
  VEX_FAB_DEFAULT_OFFSET_PX,
  VEX_FAB_EDGE_MARGIN_PX,
  VEX_FAB_POSITION_STORAGE_KEY,
  VEX_FAB_SIZE_PX,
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
 * One difference: the Vexi dock changes diameter per breakpoint, Vex keeps its
 * `3.5rem` box everywhere (#1524/#1525), so the breakpoint re-alignment of
 * Vexi's `reclamp()` has nothing to do here.
 */
@Injectable({ providedIn: 'root' })
export class VexFabPositionService {
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));

  readonly position = signal<VexFabPosition>({ x: 0, y: 0 });

  /** Side of the button's box; the geometry every bound is computed from. */
  readonly size = VEX_FAB_SIZE_PX;

  /**
   * Restores the stored position, or drops the button at the bottom-right
   * default. Always clamped: a window that shrank since the last visit (phone
   * rotated, browser resized) would otherwise restore the button off-screen
   * where it can never be dragged back.
   */
  restore(): void {
    if (!this.isBrowser) return;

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
    const centerX = x + this.size / 2;
    const snappedX =
      centerX < window.innerWidth / 2
        ? VEX_FAB_EDGE_MARGIN_PX
        : window.innerWidth - this.size - VEX_FAB_EDGE_MARGIN_PX;

    const next = this.clamp({ x: snappedX, y });
    this.position.set(next);
    this.persist(next);
  }

  /**
   * Re-clamps after a viewport change (resize, rotation) without touching the
   * stored preference. A fresh object every time, so whatever derives from the
   * position (the side the bubble opens to) is re-evaluated too.
   */
  reclamp(): void {
    if (!this.isBrowser) return;
    this.position.set(this.clamp(this.position()));
  }

  // ------------------------------------------------------------------

  private defaultPosition(): VexFabPosition {
    return {
      x: window.innerWidth - this.size - VEX_FAB_DEFAULT_OFFSET_PX,
      y: window.innerHeight - this.size - VEX_FAB_DEFAULT_OFFSET_PX,
    };
  }

  private clamp({ x, y }: VexFabPosition): VexFabPosition {
    const maxX = Math.max(
      VEX_FAB_EDGE_MARGIN_PX,
      window.innerWidth - this.size - VEX_FAB_EDGE_MARGIN_PX,
    );
    const maxY = Math.max(
      VEX_FAB_EDGE_MARGIN_PX,
      window.innerHeight - this.size - VEX_FAB_EDGE_MARGIN_PX,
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

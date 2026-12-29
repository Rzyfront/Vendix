import { DestroyRef, ElementRef, Injectable, afterNextRender, inject, signal } from '@angular/core';

/** Between what takes the focus, with its ring, and the edge: in pixels. */
const FOCUS_AIR = 8;

/** What stays stuck over the content of the importer, in pixels: the header above and the bar below. */
@Injectable({ providedIn: 'root' })
export class ImportScreenRoom {
  readonly top = signal(0);
  readonly bottom = signal(0);
}

/** The box that scrolls the screen: `main` of the panel, or the page. */
export function importScroller(element: HTMLElement): HTMLElement {
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return document.scrollingElement as HTMLElement;
}

/**
 * For the host of a component stuck to an edge of the screen: says how tall it
 * is, also when it grows to two lines, and keeps that room free in the box that
 * scrolls, so the browser never leaves what takes the focus under it.
 */
export function keepImportRoom(edge: 'top' | 'bottom'): void {
  const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  const room = inject(ImportScreenRoom)[edge];
  const padding = edge === 'top' ? 'scrollPaddingTop' : 'scrollPaddingBottom';
  let release = (): void => undefined;
  let destroyed = false;
  inject(DestroyRef).onDestroy(() => {
    destroyed = true;
    release();
  });
  afterNextRender(() => {
    if (destroyed) return;
    const scroller = importScroller(host);
    const observer = new ResizeObserver(() => {
      room.set(host.offsetHeight);
      scroller.style[padding] = `${host.offsetHeight + FOCUS_AIR}px`;
    });
    observer.observe(host);
    release = () => {
      observer.disconnect();
      room.set(0);
      scroller.style[padding] = '';
    };
  });
}

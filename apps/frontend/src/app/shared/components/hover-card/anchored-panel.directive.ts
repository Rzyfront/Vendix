import { DestroyRef, Directive, ElementRef, afterNextRender, inject, input } from '@angular/core';

export type AnchoredPlacement = 'above-start' | 'above-end' | 'beside-end';

const GAP = 8;

/**
 * Puts a floating panel next to `appAnchoredPanel` (its trigger) on the
 * browser's top layer, so no sidebar or `overflow: hidden` cuts it. Render it
 * only while it is open. Without `popover` support it stays `position: fixed`.
 */
@Directive({
  selector: '[appAnchoredPanel]',
  standalone: true,
  host: {
    popover: 'manual',
    style: 'position: fixed; inset: auto; margin: 0; overflow: auto; max-height: calc(100dvh - 1rem); max-width: calc(100vw - 1rem)',
  },
})
export class AnchoredPanelDirective {
  readonly anchor = input.required<HTMLElement>({ alias: 'appAnchoredPanel' });
  readonly placement = input<AnchoredPlacement>('above-start');

  private readonly panel = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      this.panel.showPopover?.();
      this.place();
      const place = () => this.place();
      // Its content loads after it opens: the size changes.
      const observer = new ResizeObserver(place);
      observer.observe(this.panel);
      window.addEventListener('resize', place);
      document.addEventListener('scroll', place, { capture: true, passive: true });
      destroyRef.onDestroy(() => {
        observer.disconnect();
        window.removeEventListener('resize', place);
        document.removeEventListener('scroll', place, { capture: true });
      });
    });
  }

  private place(): void {
    const anchor = this.anchor().getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = this.panel;
    const placement = this.placement();
    let left = placement === 'above-end' ? anchor.right - width : anchor.left;
    let top = anchor.top - GAP - height;
    if (placement === 'beside-end') {
      left = anchor.right + GAP;
      top = anchor.bottom - height;
    } else if (top < GAP && anchor.bottom + GAP + height <= window.innerHeight) {
      top = anchor.bottom + GAP;
    }
    this.panel.style.left = `${Math.max(GAP, Math.min(left, window.innerWidth - width - GAP))}px`;
    this.panel.style.top = `${Math.max(GAP, Math.min(top, window.innerHeight - height - GAP))}px`;
  }
}

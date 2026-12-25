import { Component, DestroyRef, inject, input, output, signal } from '@angular/core';
import {
  ButtonComponent,
  IconComponent,
  TooltipComponent,
  type ButtonVariant,
} from '../../../../../../shared/components';

/** Holding a finger this long shows the tooltip instead of running the action. */
const LONG_PRESS_MS = 500;
/** How long the tooltip stays after the finger is lifted. */
const TOUCH_TIP_MS = 1500;

/**
 * Square icon-only action of a segment row (QUI-1289): 36 px on desktop and
 * 44 px on touch-sized screens. The tooltip explains it on hover, on keyboard
 * focus and on a long press; `label` is the name screen readers announce.
 */
@Component({
  selector: 'app-crm-segment-row-action',
  standalone: true,
  imports: [ButtonComponent, IconComponent, TooltipComponent],
  host: { class: 'inline-flex' },
  template: `
    <app-tooltip [content]="hint()" position="top" color="default" [visible]="touchTip() ? true : undefined">
      <app-button
        [variant]="variant()"
        size="sm"
        customClasses="!h-11 !w-11 !px-0 md:!h-9 md:!w-9 select-none [-webkit-touch-callout:none]"
        (pointerdown)="onPointerDown($event)"
        (pointerup)="onPointerEnd()"
        (pointercancel)="onPointerEnd()"
        (contextmenu)="onContextMenu($event)"
        (clicked)="onClick()"
      >
        <span slot="icon" class="inline-flex">
          <app-icon [name]="icon()" [size]="16"></app-icon>
          <span class="sr-only">{{ label() }}</span>
        </span>
      </app-button>
    </app-tooltip>
  `,
})
export class SegmentRowActionComponent {
  readonly icon = input.required<string>();
  /** Accessible name, e.g. «Editar VIP». */
  readonly label = input.required<string>();
  /** What the action does, shown in the tooltip. */
  readonly hint = input.required<string>();
  readonly variant = input<ButtonVariant>('outline');
  readonly pressed = output<void>();

  protected readonly touchTip = signal(false);
  private pressTimer: ReturnType<typeof setTimeout> | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  /** The last touch was a long press: its click must not run the action. */
  private longPressed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.pressTimer);
      clearTimeout(this.hideTimer);
    });
  }

  onPointerDown(event: PointerEvent): void {
    // Any new press starts clean, so a long press never swallows a later mouse click.
    this.longPressed = false;
    if (event.pointerType !== 'touch') return;
    clearTimeout(this.pressTimer);
    clearTimeout(this.hideTimer);
    this.pressTimer = setTimeout(() => {
      this.pressTimer = undefined;
      this.longPressed = true;
      this.touchTip.set(true);
    }, LONG_PRESS_MS);
  }

  onPointerEnd(): void {
    clearTimeout(this.pressTimer);
    this.pressTimer = undefined;
    if (!this.touchTip()) return;
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.touchTip.set(false), TOUCH_TIP_MS);
  }

  /** A long press must not open the phone's context menu. */
  onContextMenu(event: Event): void {
    if (this.longPressed || this.pressTimer) event.preventDefault();
  }

  onClick(): void {
    if (this.longPressed) {
      this.longPressed = false;
      return;
    }
    this.pressed.emit();
  }
}

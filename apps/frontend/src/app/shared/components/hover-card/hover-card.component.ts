import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  TemplateRef,
  contentChild,
  inject,
  input,
  signal,
} from '@angular/core';

import { AnchoredPanelDirective, AnchoredPlacement } from './anchored-panel.directive';

const OPEN_DELAY_MS = 120;
/** Enough to move the mouse from the trigger to the card. */
const CLOSE_DELAY_MS = 220;

/**
 * Small card next to its trigger (the projected element). Mouse: opens on
 * hover. Keyboard: opens when the trigger gets the focus, and Tab goes into the
 * card. Touch: the trigger calls `toggle()`. Escape or a tap outside closes it.
 *
 * The card goes in `<ng-template #card>`: nothing in it exists until it opens.
 */
@Component({
  selector: 'app-hover-card',
  standalone: true,
  imports: [NgTemplateOutlet, AnchoredPanelDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block',
    '(pointerenter)': 'onPointerEnter($event)',
    '(pointerleave)': 'onPointerLeave($event)',
    '(focusin)': 'onFocusIn($event)',
    '(focusout)': 'onFocusOut($event)',
    '(document:pointerdown)': 'onDocumentPointerDown($event)',
    '(document:keydown.escape)': 'onEscape()',
  },
  template: `
    <ng-content />
    @if (open()) {
      <div
        [appAnchoredPanel]="host"
        [placement]="placement()"
        role="dialog"
        [attr.aria-label]="label()"
        class="floating-panel rounded-2xl border border-border bg-surface p-3 text-text-primary shadow-lg"
        data-testid="hover-card"
        (click)="onCardClick($event)"
      >
        <ng-container [ngTemplateOutlet]="card()" />
      </div>
    }
  `,
})
export class HoverCardComponent {
  protected readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly label = input.required<string>();
  readonly placement = input<AnchoredPlacement>('above-start');
  protected readonly card = contentChild.required<TemplateRef<unknown>>('card');

  private readonly is_open = signal(false);
  readonly open = this.is_open.asReadonly();
  /** Opened on purpose: moving the mouse away does not close it. */
  private pinned = false;
  private returning_focus = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.timer));
  }

  toggle(): void {
    if (this.is_open() && this.pinned) {
      this.close();
      return;
    }
    clearTimeout(this.timer);
    this.pinned = true;
    this.is_open.set(true);
  }

  close(): void {
    clearTimeout(this.timer);
    this.pinned = false;
    this.is_open.set(false);
  }

  protected onPointerEnter(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.is_open.set(true), OPEN_DELAY_MS);
  }

  protected onPointerLeave(event: PointerEvent): void {
    if (event.pointerType !== 'mouse') return;
    clearTimeout(this.timer);
    if (!this.pinned) this.timer = setTimeout(() => this.close(), CLOSE_DELAY_MS);
  }

  protected onFocusIn(event: FocusEvent): void {
    if (this.returning_focus || !(event.target as Element).matches(':focus-visible')) return;
    clearTimeout(this.timer);
    this.is_open.set(true);
  }

  protected onFocusOut(event: FocusEvent): void {
    const next = event.relatedTarget as Node | null;
    if (next && !this.host.contains(next)) this.close();
  }

  protected onDocumentPointerDown(event: Event): void {
    if (this.is_open() && !this.host.contains(event.target as Node)) this.close();
  }

  protected onEscape(): void {
    if (!this.is_open()) return;
    const card = this.host.querySelector('[data-testid="hover-card"]');
    if (card?.contains(document.activeElement)) {
      this.returning_focus = true;
      this.host.querySelector<HTMLElement>('a, button')?.focus();
      this.returning_focus = false;
    }
    this.close();
  }

  protected onCardClick(event: Event): void {
    if ((event.target as Element).closest('a')) this.close();
  }
}

import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

const TRIGGER_CLASS =
  'inline-flex w-full items-center justify-center gap-x-1.5 rounded-lg bg-[var(--color-background)] px-3 py-1.5 text-sm font-semibold text-[var(--color-text-primary)] shadow-sm ring-1 ring-inset ring-[var(--color-border)] hover:bg-[var(--color-surface)] active:scale-95 transition-all min-h-[44px] min-w-[44px] md:min-h-[36px] md:min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]';

/** `size="sm"`: 32 px pill, same as the compact chips it sits next to. */
const COMPACT_TRIGGER_CLASS =
  'inline-flex h-8 items-center justify-center gap-x-1.5 rounded-full border border-border bg-surface px-3 text-xs font-semibold text-text-secondary hover:bg-primary/5 hover:text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20';

@Component({
  selector: 'app-dropdown',
  standalone: true,
  imports: [],
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(keydown)': 'onKeydown($event)',
  },
  template: `
    <div class="relative inline-block text-left" #root>
      <button
        #trigger
        type="button"
        aria-haspopup="menu"
        [attr.aria-expanded]="open()"
        [class]="size() === 'sm' ? compactTriggerClass : triggerClass"
        (click)="toggle($event)"
      >
        <ng-content select="[dropdown-trigger]"></ng-content>
      </button>

      @if (open()) {
        <div
          #panel
          class="absolute top-full mt-1.5 z-[10000] w-56 rounded-md bg-[var(--color-background)] shadow-lg ring-1 ring-[var(--color-border)] focus:outline-none"
          [class.right-0]="align() === 'right'"
          [class.origin-top-right]="align() === 'right'"
          [class.left-0]="align() === 'left'"
          [class.origin-top-left]="align() === 'left'"
          role="menu"
        >
          <div class="py-1" role="none">
            <ng-content select="[dropdown-item]"></ng-content>
          </div>
        </div>
      }
    </div>
  `,
})
export class DropdownComponent {
  private readonly injector = inject(Injector);
  readonly align = input<'right' | 'left'>('right');
  /** `md` (default) keeps the classic trigger; `sm` is a compact pill. */
  readonly size = input<'md' | 'sm'>('md');
  protected readonly triggerClass = TRIGGER_CLASS;
  protected readonly compactTriggerClass = COMPACT_TRIGGER_CLASS;
  open = signal(false);
  readonly isOpenChange = output<boolean>();

  readonly rootRef = viewChild.required<ElementRef<HTMLElement>>('root');
  readonly triggerRef = viewChild.required<ElementRef<HTMLButtonElement>>('trigger');
  readonly panelRef = viewChild<ElementRef<HTMLElement>>('panel');

  toggle(event?: MouseEvent) {
    event?.stopPropagation();
    const next = !this.open();
    this.open.set(next);
    this.isOpenChange.emit(next);
    // Menu pattern: opening moves the focus to the first item.
    if (next) afterNextRender(() => this.focusItem(0), { injector: this.injector });
  }

  /** `restoreFocus` puts the focus back on the trigger (an option was chosen or Escape was pressed). */
  close(restoreFocus = false) {
    if (this.open()) {
      this.open.set(false);
      this.isOpenChange.emit(false);
    }
    if (restoreFocus) this.triggerRef().nativeElement.focus();
  }

  /** Escape closes and gives the focus back to the trigger; arrows, Home and End walk the items; Tab leaves. */
  onKeydown(event: KeyboardEvent) {
    if (!this.open()) return;
    const items = this.items();
    const current = items.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        this.close(true);
        return;
      case 'ArrowDown':
        event.preventDefault();
        this.focusItem(current < 0 ? 0 : (current + 1) % items.length);
        return;
      case 'ArrowUp':
        event.preventDefault();
        this.focusItem(current <= 0 ? items.length - 1 : current - 1);
        return;
      case 'Home':
        event.preventDefault();
        this.focusItem(0);
        return;
      case 'End':
        event.preventDefault();
        this.focusItem(items.length - 1);
        return;
      case 'Tab':
        this.close();
        return;
    }
  }

  private items(): HTMLElement[] {
    const panel = this.panelRef()?.nativeElement;
    if (!panel) return [];
    return Array.from(
      panel.querySelectorAll<HTMLElement>('[role="menuitem"], button, a[href]'),
    ).filter((el) => !el.hasAttribute('disabled'));
  }

  private focusItem(index: number) {
    this.items()[index]?.focus();
  }

  onDocumentClick(e: MouseEvent) {
    if (!this.open()) return;
    const root = this.rootRef()?.nativeElement;
    const target = e.target as Node;
    if (root?.contains(target)) return;
    this.close();
  }
}

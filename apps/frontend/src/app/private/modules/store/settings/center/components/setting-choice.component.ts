import { ChangeDetectionStrategy, Component, ElementRef, inject, input, output } from '@angular/core';

export interface SettingChoiceOption<T extends string | number = string | number> {
  readonly value: T;
  readonly label: string;
}

/** Control of a setting with a few options, all in sight; one is always chosen. */
@Component({
  selector: 'app-setting-choice',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block max-w-full' },
  template: `
    <div
      class="flex flex-wrap gap-1 rounded-xl border border-border bg-background p-1"
      role="radiogroup"
      [attr.aria-label]="ariaLabel()"
      (keydown)="onKeydown($event)"
    >
      @for (option of options(); track option.value) {
        <button
          type="button"
          role="radio"
          class="min-h-9 flex-1 whitespace-nowrap rounded-lg px-3 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50"
          [class]="
            option.value === value()
              ? 'bg-primary/10 text-primary-on-tint'
              : 'text-text-secondary hover:text-text-primary'
          "
          [attr.aria-checked]="option.value === value()"
          [attr.tabindex]="option.value === value() || (value() === null && $first) ? 0 : -1"
          [attr.data-testid]="testId() ? testId() + '-' + option.value : null"
          [disabled]="disabled()"
          (click)="choose(option.value)"
        >
          {{ option.label }}
        </button>
      }
    </div>
  `,
})
export class SettingChoiceComponent<T extends string | number> {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly options = input.required<readonly SettingChoiceOption<T>[]>();
  readonly value = input.required<T | null>();
  readonly ariaLabel = input.required<string>();
  readonly disabled = input(false);
  readonly testId = input('');
  readonly changed = output<T>();

  protected choose(value: T): void {
    if (value !== this.value()) this.changed.emit(value);
  }

  /** Arrows move and choose, as in any radio group. */
  protected onKeydown(event: KeyboardEvent): void {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step || this.disabled()) return;
    event.preventDefault();
    const options = this.options();
    const current = options.findIndex((option) => option.value === this.value());
    const next = (Math.max(current, 0) + step + options.length) % options.length;
    this.choose(options[next].value);
    this.host.nativeElement.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  }
}

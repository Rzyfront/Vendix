import { Component, forwardRef, input, output, signal } from '@angular/core';

import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { FormStyleVariant } from '../../types/form.types';
import { IconComponent } from '../icon/icon.component';
import type { IconName } from '../icon/icons.registry';
import { TooltipComponent } from '../tooltip/tooltip.component';

export interface InputButtonOption {
  value: string;
  label: string;
  icon?: IconName;
}

@Component({
  selector: 'app-input-buttons',
  standalone: true,
  imports: [TooltipComponent, IconComponent],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => InputButtonsComponent),
      multi: true,
    },
  ],
  template: `
    <div [class]="'w-full ' + customWrapperClass()">
      <!-- Label -->
      @if (label()) {
        <label [class]="labelClasses" class="label-with-tooltip">
          <span>{{ label() }}</span>
          @if (tooltipText()) {
            <app-tooltip [content]="tooltipText()" position="top">
              <span class="help-icon">
                <svg
                  class="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  />
                </svg>
              </span>
            </app-tooltip>
          }
          @if (required()) {
            <span class="text-[var(--color-destructive)] ml-1">*</span>
          }
        </label>
      }

      <!-- Buttons container -->
      <div
        role="group"
        data-ui-segmented
        [attr.aria-label]="label() || null"
        [class]="containerClasses + ' ' + customContainerClass()"
      >
        @for (option of options(); track option) {
          <button
            type="button"
            [disabled]="isDisabled()"
            (click)="selectOption(option.value)"
            [class]="getButtonClasses(option.value)"
            [attr.aria-label]="option.label"
            [attr.aria-pressed]="value() === option.value"
          >
            @if (option.icon) {
              <app-icon
                [name]="option.icon"
                [size]="14"
                class="shrink-0"
              ></app-icon>
            }
            <span [class]="getLabelClasses(option)">{{ option.label }}</span>
          </button>
        }
      </div>

      <!-- Helper text -->
      @if (helperText()) {
        <p class="mt-2 text-sm text-[var(--color-text-secondary)]">
          {{ helperText() }}
        </p>
      }
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }

      .label-with-tooltip {
        display: flex;
        align-items: center;
        gap: 0.25rem;
      }

      .help-icon {
        color: var(--color-text-muted);
        cursor: help;
        position: relative;
        display: inline-flex;
        transition: color 0.2s ease;
      }

      .help-icon:hover {
        color: var(--vx-primary-text, var(--color-primary));
      }
    `,
  ],
})
export class InputButtonsComponent implements ControlValueAccessor {
  readonly label = input<string>('');
  readonly options = input<InputButtonOption[]>([]);
  readonly disabled = input<boolean>(false);
  readonly disabledState = signal(false);
  readonly helperText = input<string>('');
  readonly tooltipText = input<string>('');
  readonly required = input(false);
  readonly styleVariant = input<FormStyleVariant>('modern');
  readonly customWrapperClass = input('');
  readonly customContainerClass = input('');
  readonly hideLabelsOnMobile = input(false);
  readonly equalWidth = input(true);

  readonly valueChange = output<string>();

  readonly value = signal('');

  private onChange = (_: string) => {};
  private onTouched = () => {};

  writeValue(value: string): void {
    this.value.set(value || '');
  }

  registerOnChange(fn: (value: string) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabledState.set(isDisabled);
  }

  isDisabled(): boolean {
    return this.disabled() || this.disabledState();
  }

  selectOption(optionValue: string): void {
    if (this.isDisabled()) return;
    this.value.set(optionValue);
    this.onChange(optionValue);
    this.onTouched();
    this.valueChange.emit(optionValue);
  }

  get labelClasses(): string {
    const base = ['block', 'font-medium', 'mb-2'];

    if (this.styleVariant() === 'modern') {
      return [
        ...base,
        'text-[11px]',
        'uppercase',
        'tracking-[0.05em]',
        'text-[var(--color-text-muted)]',
      ].join(' ');
    }

    return [...base, 'text-sm', 'text-[var(--color-text-primary)]'].join(' ');
  }

  get containerClasses(): string {
    return [
      'flex',
      'items-center',
      'gap-1',
      'p-1',
      'bg-[var(--color-background)]',
      'border',
      'border-border',
      'rounded-xl',
      'h-10',
      'sm:h-11',
    ].join(' ');
  }

  getButtonClasses(optionValue: string): string {
    const isSelected = this.value() === optionValue;
    const base = [
      this.equalWidth() ? 'flex-1' : 'flex-none',
      'inline-flex',
      'items-center',
      'justify-center',
      'gap-1.5',
      'min-w-0',
      'h-full',
      'text-xs',
      'sm:text-sm',
      'font-semibold',
      'rounded-lg',
      'transition-all',
      'duration-200',
      'cursor-pointer',
      'disabled:opacity-50',
      'disabled:cursor-not-allowed',
    ];

    if (!this.equalWidth()) {
      base.push('px-3');
    }

    if (isSelected) {
      return [
        ...base,
        'bg-[var(--color-primary)]',
        'text-[var(--color-text-on-primary)]',
        'shadow-sm',
      ].join(' ');
    }

    return [
      ...base,
      'bg-transparent',
      'text-[var(--color-text-muted)]',
      'hover:bg-[var(--color-surface)]',
      'hover:text-[var(--color-text-primary)]',
    ].join(' ');
  }

  getLabelClasses(option: InputButtonOption): string {
    const classes = ['truncate'];

    if (this.hideLabelsOnMobile() && option.icon) {
      classes.unshift('hidden', 'sm:inline');
    }

    return classes.join(' ');
  }
}

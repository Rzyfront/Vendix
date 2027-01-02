import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, output, signal, untracked, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import { AccountSelectComponent } from '../../../../../../../shared/components/account-select/account-select.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import { ImportReviewApi, type ImportListKind, type ImportReviewField } from '../../services/review.api';

/** Data chosen from a list of the store, by the key of the field. */
const LISTS: Readonly<Record<string, ImportListKind>> = {
  category_names: 'categories',
  tax_category_names: 'taxes',
  location: 'locations',
};

/** A figure as the server writes it; «45.000» with three decimals means thousands and stays as text. */
const PLAIN_NUMBER = /^-?\d+(\.(\d{1,2}|\d{4,}))?$/;

/**
 * The control of one data of a row (ODD §14.4 «Errores»): money, date,
 * account, one of a list or plain text. A list that cannot be read, or that
 * does not have what the file brings, is written by hand.
 */
@Component({
  selector: 'app-import-field-input',
  standalone: true,
  imports: [AccountSelectComponent, FormsModule, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block', '[attr.data-control]': 'control()' },
  template: `
    @switch (control()) {
      @case ('account') {
        <div class="flex flex-col gap-1">
          <span class="text-xs font-semibold text-text-secondary" aria-hidden="true">{{ label() }}</span>
          <app-account-select
            [ariaLabel]="label()"
            [disabled]="readOnly()"
            [clearable]="false"
            [placeholder]="value() || copy.accountMissing"
            [ngModel]="null"
            [ngModelOptions]="{ standalone: true }"
            (ngModelChange)="onAccount()"
          />
          @if (error()) {
            <span class="text-xs text-error">{{ error() }}</span>
          }
        </div>
      }
      @case ('list') {
        <app-selector
          size="sm"
          [searchable]="true"
          [label]="label()"
          [placeholder]="copy.chooseOne"
          [helpText]="helper()"
          [errorText]="error()"
          [disabled]="readOnly()"
          [options]="options()"
          [value]="value() || null"
          (valueChange)="valueChange.emit(asText($event))"
        />
      }
      @case ('money') {
        <app-input
          [currency]="true"
          [currencyDecimals]="decimals()"
          [label]="label()"
          [helperText]="helper()"
          [error]="error() || undefined"
          [readonly]="readOnly()"
          [ngModel]="value() || null"
          [ngModelOptions]="{ standalone: true }"
          (ngModelChange)="valueChange.emit(asText($event))"
        />
      }
      @default {
        <app-input
          [type]="control() === 'date' ? 'date' : 'text'"
          [label]="label()"
          [helperText]="helper()"
          [error]="error() || undefined"
          [readonly]="readOnly()"
          [ngModel]="value()"
          [ngModelOptions]="{ standalone: true }"
          (ngModelChange)="valueChange.emit(asText($event))"
        />
      }
    }
  `,
})
export class ImportFieldInputComponent {
  private readonly api = inject(ImportReviewApi);
  private readonly account = viewChild(AccountSelectComponent);

  readonly field = input<ImportReviewField | null>(null);
  readonly label = input.required<string>();
  readonly value = input('');
  readonly error = input('');
  readonly helper = input('');
  readonly readOnly = input(false);
  /** Always the code of the account, never its number inside the store. */
  readonly valueChange = output<string>();

  readonly copy = IMPORT_REVIEW_COPY;
  private readonly names = signal<readonly string[] | null>(null);

  private readonly list = computed<ImportListKind | null>(() => LISTS[this.field()?.key ?? ''] ?? null);

  readonly options = computed<SelectorOption[]>(() => {
    const names = this.field()?.enum_values ?? this.names() ?? [];
    return names.map((name) => ({ value: name, label: name }));
  });

  /** What it had when it opened: typing never changes the control under the person's hands. */
  private readonly found = linkedSignal({ source: this.field, computation: () => untracked(this.value) });

  readonly control = computed<'account' | 'list' | 'money' | 'date' | 'text'>(() => {
    const field = this.field();
    const value = this.found();
    if (!field) return 'text';
    if (field.key === 'account_code') return 'account';
    if (field.enum_values?.length || this.list()) {
      const options = this.options();
      // «Camisas, Ropa» or a name that does not exist yet: it is written, not chosen.
      return options.length > 0 && (!value || options.some((option) => option.value === value)) ? 'list' : 'text';
    }
    if (field.type === 'money') return !value || PLAIN_NUMBER.test(value) ? 'money' : 'text';
    if (field.type === 'date') return !value || /^\d{4}-\d{2}-\d{2}$/.test(value) ? 'date' : 'text';
    return 'text';
  });

  /** The decimals of the file show even when the currency of the store has none: «12,5» is not «13». */
  readonly decimals = computed<number | undefined>(() => /\.(\d+)$/.exec(this.found())?.[1].length);

  constructor() {
    effect(() => {
      const list = this.list();
      untracked(() => void this.read(list));
    });
  }

  onAccount(): void {
    const code = this.account()?.selected()?.code;
    if (code) this.valueChange.emit(code);
  }

  asText(value: unknown): string {
    return value === null || value === undefined ? '' : String(value);
  }

  private async read(list: ImportListKind | null): Promise<void> {
    if (!list) return;
    try {
      this.names.set(await firstValueFrom(this.api.list(list)));
    } catch {
      this.names.set([]);
    }
  }
}

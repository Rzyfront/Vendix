import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { InputComponent } from '../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { SETTINGS_ENTRIES } from '../settings-catalog';
import { SettingsEditorStore } from '../settings-editor.store';
import type { FieldContext, SettingField } from '../settings-fields';
import { SettingChoiceComponent } from './setting-choice.component';
import { SettingRowComponent } from './setting-row.component';

const CATALOG = new Map(SETTINGS_ENTRIES.map((entry) => [entry.id, entry]));

/** The number typed with point or comma, or why it cannot be saved. */
export function parseSettingNumber(
  text: string,
  field: Extract<SettingField, { kind: 'number' }>,
): { value: number; error: '' } | { value: null; error: string } {
  const clean = text.trim().replace(',', '.');
  const decimals = clean.split('.')[1]?.length ?? 0;
  const number = Number(clean);
  if (!/^\d+(\.\d+)?$/.test(clean)) return { value: null, error: 'Escribe un número' };
  if (decimals > (field.step ? 2 : 0)) {
    return { value: null, error: field.step ? 'Máximo 2 decimales' : 'Sin decimales' };
  }
  if (number < field.min || number > (field.max ?? Infinity)) {
    return {
      value: null,
      error: field.max === undefined ? `Mínimo ${field.min}` : `Entre ${field.min} y ${field.max}`,
    };
  }
  return { value: number, error: '' };
}

/** One value of the store settings: its row, its control and its limits. */
@Component({
  selector: 'app-setting-field',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    FormsModule,
    InputComponent,
    SelectorComponent,
    SettingChoiceComponent,
    SettingRowComponent,
    TextareaComponent,
    ToggleComponent,
  ],
  template: `
    <app-setting-row
      [settingId]="rowId()"
      [entry]="field().setting"
      [name]="name()"
      [hint]="hint()"
      [warning]="warning()"
      [layout]="layout()"
    >
      @let control = field();
      @switch (control.kind) {
        @case ('toggle') {
          <app-toggle [checked]="on()" [disabled]="disabled()" [ariaLabel]="name()" (toggled)="change($event)" />
        }
        @case ('choice') {
          <app-setting-choice
            class="w-full"
            [options]="control.options"
            [value]="$any(value())"
            [ariaLabel]="name()"
            [disabled]="disabled()"
            (changed)="change($event)"
          />
        }
        @case ('select') {
          <div class="w-full" role="group" [attr.aria-labelledby]="rowId() + '-nombre'">
            <app-selector
              [options]="selectOptions()"
              [placeholder]="control.placeholder ?? ''"
              [ngModel]="value() ?? null"
              [disabled]="disabled()"
              (ngModelChange)="change($event)"
            />
          </div>
        }
        @case ('number') {
          <div class="flex items-center gap-2" role="group" [attr.aria-labelledby]="rowId() + '-nombre'">
            <app-input
              [class]="control.money ? 'block w-32' : 'block w-24'"
              [inputMode]="control.step ? 'decimal' : 'numeric'"
              [currency]="control.money ?? false"
              [disabled]="disabled()"
              [ngModel]="text()"
              (ngModelChange)="onNumber($event)"
            />
            @if (control.unit) {
              <span class="text-xs text-text-secondary">{{ control.unit }}</span>
            }
          </div>
        }
        @case ('text') {
          <div class="w-full" role="group" [attr.aria-labelledby]="rowId() + '-nombre'">
            @if (control.multiline) {
              <app-textarea
                [rows]="2"
                [placeholder]="control.placeholder ?? ''"
                [ngModel]="value()"
                (ngModelChange)="change($event)"
              />
            } @else {
              <app-input
                [placeholder]="control.placeholder ?? ''"
                [ngModel]="value()"
                (ngModelChange)="change($event)"
              />
            }
          </div>
        }
      }
    </app-setting-row>
  `,
})
export class SettingFieldComponent {
  private readonly store = inject(SettingsEditorStore);
  private readonly auth = inject(AuthFacade);

  readonly field = input.required<SettingField>();
  /** Unique in the page; the setting id for the first row of each setting. */
  readonly rowId = input.required<string>();
  /** After the person changes it; the store already has the value. */
  readonly changed = output<unknown>();

  private readonly context: FieldContext = settingContext(this.store, this.auth);

  protected readonly name = computed(() => this.field().name ?? CATALOG.get(this.field().setting)?.name ?? '');
  private readonly fallback = computed(() => {
    const { fallback } = this.field();
    return typeof fallback === 'function' ? fallback(this.context) : fallback;
  });
  protected readonly value = computed(() => this.store.value<unknown>(this.field().path, this.fallback()));
  protected readonly on = computed(() => {
    const field = this.field();
    return field.kind === 'toggle' && field.shows ? field.shows(this.context) : this.value() === true;
  });
  protected readonly disabled = computed(() => this.field().disabled?.(this.context) ?? false);
  protected readonly hint = computed(() => this.field().hint ?? CATALOG.get(this.field().setting)?.hint ?? '');
  protected readonly layout = computed(
    () => ({ toggle: 'inline', number: 'inline', choice: 'stacked', select: 'field', text: 'field' } as const)[this.field().kind],
  );
  protected readonly selectOptions = computed<SelectorOption[]>(() => {
    const field = this.field();
    return field.kind === 'select' ? [...field.options] : [];
  });

  /** What is typed; it stays while it means the current value («5,» is 5). */
  protected readonly text = linkedSignal<{ value: unknown; revision: number }, string>({
    source: () => ({ value: this.value(), revision: this.store.revision() }),
    computation: ({ value, revision }, previous) => {
      const field = this.field();
      const typed = previous?.value;
      return field.kind === 'number' &&
        typed !== undefined &&
        previous?.source.revision === revision &&
        parseSettingNumber(typed, field).value === value
        ? typed
        : String(value ?? '');
    },
  });
  private readonly error = computed(() => {
    const field = this.field();
    if (field.kind !== 'number' || this.disabled()) return '';
    // A value saved before is not an error until something changes here.
    return this.text() !== this.savedText() || this.store.changed()
      ? parseSettingNumber(this.text(), field).error
      : '';
  });
  private readonly savedText = computed(() => {
    const saved = this.store.savedValue(this.field().path) ?? this.fallback();
    return String(saved ?? '');
  });
  protected readonly warning = computed(() => this.error() || (this.field().warning?.(this.context) ?? ''));

  constructor() {
    effect(() => this.store.setValid(this.rowId(), !this.error()));
    inject(DestroyRef).onDestroy(() => this.store.setValid(this.rowId(), true));
  }

  protected onNumber(typed: unknown): void {
    const field = this.field();
    if (field.kind !== 'number') return;
    this.text.set(String(typed ?? ''));
    const { value } = parseSettingNumber(this.text(), field);
    if (value !== null) this.change(value);
  }

  protected change(value: unknown): void {
    this.store.set(this.field().path, value, this.fallback());
    this.changed.emit(value);
  }
}

export function settingContext(store: SettingsEditorStore, auth: AuthFacade): FieldContext {
  return {
    value: <T>(path: string, fallback?: T) => store.value<T>(path, fallback),
    saved: <T>(path: string, fallback?: T) => (store.savedValue(path) ?? fallback) as T,
    get restaurant() {
      return auth.isRestaurant();
    },
  };
}

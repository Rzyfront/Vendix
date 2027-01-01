import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import type {
  ImportDecisionOption,
  ImportDecisionView,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_APPROVAL_HINTS, IMPORT_REVIEW_COPY, importIsMeasureDecision, importOptionLabel } from '../../constants/copy/review';
import { type ImportMeasureExample, ImportMeasureExamplesComponent } from './measure-examples.component';

export interface ImportDecisionAnswer {
  value: string;
  typed?: string;
}

/** With more options than these, a card shows the likely ones and «Otro…» (§14.5). */
export const IMPORT_DECISION_MAX_PILLS = 6;
const LIKELY_PILLS = 3;

let nextId = 0;

/**
 * A decision card (ODD §14.5). Low impact saves on choosing (pills); high
 * impact is chosen first and saved with «Guardar decisión», with nothing
 * marked beforehand. It never sends anything: whoever opens it does.
 */
@Component({
  selector: 'app-import-decision-card',
  standalone: true,
  imports: [ButtonComponent, FormsModule, IconComponent, ImportMeasureExamplesComponent, InputComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section
      class="flex flex-col gap-3 rounded-2xl border bg-surface p-4"
      [class]="high() ? 'border-warning/25' : 'border-border'"
      [attr.aria-labelledby]="titleId"
      [attr.data-kind]="decision().kind"
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <h3
          #heading
          tabindex="-1"
          class="flex min-w-0 items-start gap-2 text-sm font-semibold text-text-primary focus:outline-none"
          [id]="titleId"
        >
          <app-icon
            class="mt-0.5 shrink-0"
            [name]="high() ? 'alert-triangle' : 'help-circle'"
            [size]="16"
            [class]="high() ? 'text-warning' : 'text-text-secondary'"
            aria-hidden="true"
          />
          <span>{{ title() }}</span>
        </h3>
        <span class="inline-flex items-center gap-1 text-xs text-text-secondary" data-testid="origin">
          <app-icon [name]="origin().icon" [size]="12" aria-hidden="true" />
          {{ origin().label }}
        </span>
      </div>

      @if (measured().length > 0) {
        <app-import-measure-examples [examples]="measured()" />
      }

      @if (asSelector()) {
        <app-selector
          size="sm"
          [searchable]="true"
          [label]="selectorLabel()"
          [placeholder]="copy.chooseOne"
          [options]="selectorOptions()"
          [value]="selected()"
          [errorText]="missing() ? copy.chooseOne : ''"
          [disabled]="readOnly()"
          (valueChange)="onSelector($event)"
        />
      } @else if (high()) {
        <div
          role="radiogroup"
          class="flex flex-col gap-2"
          [attr.aria-labelledby]="titleId"
          [attr.aria-describedby]="missing() ? errorId : null"
          [attr.aria-invalid]="missing() ? 'true' : null"
        >
          @for (option of options(); track option.value) {
            <label
              class="flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 text-sm text-text-primary transition-colors focus-within:ring-2 focus-within:ring-primary/20"
              [class]="
                selected() === option.value
                  ? 'border-primary/25 bg-primary/10'
                  : 'border-border hover:bg-primary/5'
              "
            >
              <input
                type="radio"
                class="mt-0.5 h-4 w-4 shrink-0 accent-primary"
                [name]="groupName"
                [value]="option.value"
                [checked]="selected() === option.value"
                [disabled]="readOnly()"
                (change)="select(option.value)"
              />
              <span class="min-w-0">
                {{ option.label }}
                @if (option.value === decision().suggested) {
                  <span class="text-xs text-text-secondary"> · {{ copy.recommended }}</span>
                }
                @if (option.description) {
                  <span class="block text-xs text-text-secondary">{{ option.description }}</span>
                }
              </span>
            </label>
          }
        </div>
        @if (missing()) {
          <p class="flex items-center gap-1 text-xs text-error" role="alert" [id]="errorId">
            <app-icon name="alert-circle" [size]="12" aria-hidden="true" />
            {{ copy.chooseOne }}
          </p>
        }
      } @else {
        <div role="group" class="flex flex-wrap gap-2" [attr.aria-labelledby]="titleId">
          @for (option of pills(); track option.value) {
            <button
              type="button"
              class="inline-flex min-h-8 items-center gap-1 rounded-full border px-3 py-1 text-left text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:opacity-60"
              [class]="
                option.value === decision().chosen
                  ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
                  : 'border-border bg-surface text-text-primary hover:bg-primary/10'
              "
              [attr.aria-pressed]="option.value === decision().chosen"
              [disabled]="readOnly() || busy()"
              (click)="answer.emit({ value: option.value })"
            >
              {{ option.label }}
              @if (option.value === decision().suggested) {
                <span class="font-normal"> · {{ copy.suggested }}</span>
              }
            </button>
          }
        </div>
        @if (rest().length > 0) {
          <app-selector
            size="sm"
            [searchable]="true"
            [label]="copy.otherOption"
            [placeholder]="copy.chooseOne"
            [options]="rest()"
            [disabled]="readOnly() || busy()"
            (valueChange)="onOther($event)"
          />
        }
      }

      <ng-content />

      @if (high()) {
        @if (decision().requires_typed_confirmation && !leavesOut()) {
          <app-input
            size="sm"
            [label]="copy.typedLabel"
            [error]="typedMissing() ? copy.typedError : undefined"
            [ngModel]="typed()"
            (ngModelChange)="typed.set($event)"
          />
        }
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="text-xs text-text-secondary">{{ inventory() ? copy.highImpact : '' }}</p>
          @if (!readOnly()) {
            <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="save()">
              {{ copy.saveDecision }}
            </app-button>
          }
        </div>
      }
    </section>
  `,
})
export class ImportDecisionCardComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly heading = viewChild.required<ElementRef<HTMLElement>>('heading');

  readonly decision = input.required<ImportDecisionView>();
  readonly title = input.required<string>();
  readonly busy = input(false);
  readonly readOnly = input(false);
  readonly answer = output<ImportDecisionAnswer>();

  readonly copy = IMPORT_REVIEW_COPY;
  private readonly uid = ++nextId;
  readonly titleId = `import-decision-${this.uid}`;
  readonly errorId = `import-decision-error-${this.uid}`;
  readonly groupName = `import-decision-options-${this.uid}`;

  /** What the person marked here, before saving. */
  private readonly marked = signal<string | null>(null);
  readonly missing = signal(false);
  readonly typed = signal('');
  readonly typedMissing = signal(false);

  readonly high = computed(() => this.decision().impact === 'high');
  readonly inventory = computed(() => ['movement', 'column_movement', 'location', 'approval'].includes(this.decision().kind));
  /** Resolved before: what stays. Open: nothing is marked beforehand. */
  readonly selected = computed(() => this.marked() ?? this.decision().chosen ?? null);
  readonly leavesOut = computed(() => ['skip', 'none', 'ignore'].includes(this.selected() ?? ''));

  readonly options = computed<ImportDecisionOption[]>(() => {
    const decision = this.decision();
    return decision.options.map((option) => ({
      ...option,
      label: importOptionLabel(decision, option.value),
      ...(decision.kind === 'approval' && !option.description ? { description: IMPORT_APPROVAL_HINTS[option.value] } : {}),
    }));
  });

  /** «12,375 kg = 12.375 g», with its price and its cost: what is confirmed by answering that they are sold by weight. */
  readonly measured = computed((): readonly ImportMeasureExample[] => {
    const { details } = this.decision();
    if (!importIsMeasureDecision(this.decision())) return [];
    const examples = (details?.['examples'] ?? []) as ImportMeasureExample[];
    const byOption = details?.['examples_by_option'] as Record<string, ImportMeasureExample[]> | undefined;
    const selected = this.selected();
    return byOption && selected !== null ? (byOption[selected] ?? []) : examples;
  });

  /** The suggested one first; the rest as the server ranks them. */
  private readonly ranked = computed(() => {
    const suggested = this.decision().suggested;
    return [...this.options()].sort((a, b) => Number(b.value === suggested) - Number(a.value === suggested));
  });
  readonly pills = computed(() =>
    this.ranked().length > IMPORT_DECISION_MAX_PILLS ? this.ranked().slice(0, LIKELY_PILLS) : this.ranked(),
  );
  readonly rest = computed(() => this.toSelector(this.ranked().slice(this.pills().length)));

  /** Many warehouses do not fit as radios. */
  readonly asSelector = computed(() => this.high() && this.options().length > IMPORT_DECISION_MAX_PILLS);
  readonly selectorOptions = computed(() => this.toSelector(this.options()));
  readonly selectorLabel = computed(() =>
    this.decision().kind === 'location' ? this.copy.otherLocation : this.copy.otherOption,
  );

  readonly origin = computed(() => {
    const decision = this.decision();
    switch (decision.suggested ? decision.suggested_by : null) {
      case 'rule':
        return { icon: 'check-circle', label: this.copy.origin.rule };
      case 'cache':
        return { icon: 'history', label: this.copy.origin.cache };
      case 'classifier':
        return { icon: 'sparkles', label: this.copy.origin.classifier };
      default:
        return { icon: 'help-circle', label: this.copy.origin.none };
    }
  });

  focus(): void {
    this.heading().nativeElement.focus();
  }

  select(value: string): void {
    this.marked.set(value);
    this.missing.set(false);
  }

  onSelector(value: string | number | null): void {
    if (value !== null && value !== '') this.select(String(value));
  }

  onOther(value: string | number | null): void {
    if (value !== null && value !== '') this.answer.emit({ value: String(value) });
  }

  save(): void {
    const value = this.selected();
    if (!value) {
      this.missing.set(true);
      this.host.nativeElement.querySelector<HTMLElement>('input, select, button')?.focus();
      return;
    }
    const mustType = this.decision().requires_typed_confirmation && !this.leavesOut();
    const typed = this.typed().trim();
    this.typedMissing.set(mustType && typed.toUpperCase() !== this.copy.typedWord);
    if (this.typedMissing()) return;
    this.answer.emit(mustType ? { value, typed } : { value });
  }

  private toSelector(options: readonly ImportDecisionOption[]): SelectorOption[] {
    return options.map(({ value, label, description }) => ({ value, label, description }));
  }
}

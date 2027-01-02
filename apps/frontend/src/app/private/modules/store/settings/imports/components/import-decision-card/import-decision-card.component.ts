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
import { RouterLink } from '@angular/router';

import { AccountSelectComponent } from '../../../../../../../shared/components/account-select/account-select.component';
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
import {
  IMPORT_APPROVAL_HINTS,
  IMPORT_REVIEW_COPY,
  importAutoEntriesAnswer,
  importIsMeasureDecision,
  importLastingText,
  importNeedsTyped,
  importOptionLabel,
  importTypedConsequence,
} from '../../constants/copy/review';
import { type ImportAdvances, ImportAdvancesTableComponent } from './advances-table.component';
import { type ImportDoubleCountLeaf, ImportDoubleCountTableComponent } from './double-count-table.component';
import { type ImportMeasureExample, ImportMeasureExamplesComponent } from './measure-examples.component';
import { type ImportStockLoad, ImportStockLoadsPickerComponent } from './stock-loads-picker.component';

export interface ImportDecisionAnswer {
  value: string;
  typed?: string;
}

/** With more options than these, a card shows the likely ones and «Otro…» (§14.5). */
export const IMPORT_DECISION_MAX_PILLS = 6;
const LIKELY_PILLS = 3;

/** «Corregir el archivo»: the answer is another file. */
const FIX_VALUE = 'fix';
/** «Cuadre de apertura» (D16): `plug:<account>:<amount>:<side>`, one per account that may take it. */
const PLUG_VALUE = /^plug:([^:]+):/;
const plugCode = (value: string | null): string | null => PLUG_VALUE.exec(value ?? '')?.[1] ?? null;
/** What the list of accounts of the store takes to narrow itself. */
const PREFIXES_MAX = 20;
const PREFIX_LENGTHS = [10, 4, 2, 1];

const MAPPING_ROUTE = '/admin/accounting/account-mappings';

let nextId = 0;

/**
 * A decision card (ODD §14.5). Low impact saves on choosing (pills); high
 * impact is chosen first and saved with «Guardar decisión», with nothing
 * marked beforehand. It never sends anything: whoever opens it does.
 */
@Component({
  selector: 'app-import-decision-card',
  standalone: true,
  imports: [
    AccountSelectComponent,
    ButtonComponent,
    FormsModule,
    IconComponent,
    ImportAdvancesTableComponent,
    ImportDoubleCountTableComponent,
    ImportMeasureExamplesComponent,
    ImportStockLoadsPickerComponent,
    InputComponent,
    RouterLink,
    SelectorComponent,
  ],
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

      @if (leaves().length > 0) {
        <app-import-double-count-table [leaves]="leaves()" />
      }
      @if (advances(); as amounts) {
        <app-import-advances-table [advances]="amounts" />
      }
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
          @for (option of radios(); track option.value) {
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
        @if (plugOpen()) {
          <div class="flex flex-col gap-1" data-testid="plug-account">
            <span class="text-xs font-semibold text-text-secondary" aria-hidden="true">{{ copy.plug.account }}</span>
            <app-account-select
              [ariaLabel]="copy.plug.account + ': ' + plugName()"
              [disabled]="readOnly()"
              [clearable]="false"
              [allowedPrefixes]="plugPrefixes()"
              [inherited]="plugInherited()"
              [placeholder]="plugName()"
              [ngModel]="null"
              [ngModelOptions]="{ standalone: true }"
              (ngModelChange)="onPlugAccount()"
            />
            @if (plugRefused()) {
              <p class="text-xs text-error" role="alert">{{ copy.plug.refused }}</p>
            }
          </div>
        }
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
              class="inline-flex min-h-8 items-center gap-1 rounded-full border px-3 py-1 text-left text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:opacity-60 aria-disabled:opacity-60"
              [class]="
                option.value === decision().chosen
                  ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
                  : 'border-border bg-surface text-text-primary hover:bg-primary/10'
              "
              [attr.aria-pressed]="option.value === decision().chosen"
              [disabled]="readOnly()"
              [attr.aria-disabled]="busy() ? 'true' : null"
              (click)="choose(option.value)"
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

      @if (stockLoads().length > 0) {
        <app-import-stock-loads-picker
          [loads]="stockLoads()"
          [before]="pickedLoads()"
          [busy]="busy()"
          [readOnly]="readOnly()"
          (pick)="onLoads($event)"
        />
      }

      <ng-content />

      @if (lasting()) {
        <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="lasting">
          <app-icon name="info" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
          {{ lasting() }}
        </p>
      }
      @if (decision().kind === 'puc_leaf_mapped') {
        <a
          class="inline-flex w-fit items-center gap-1 rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2"
          target="_blank"
          rel="noopener"
          [routerLink]="mappingRoute"
        >
          {{ copy.goToMapping }}
          <span class="sr-only">, {{ copy.match.openHint }}</span>
          <app-icon name="external-link" [size]="12" aria-hidden="true" />
        </a>
      }
      @if (high() && fixing() && !readOnly()) {
        <div class="flex flex-wrap items-center gap-2" data-testid="fix">
          <p class="text-xs text-text-secondary">{{ copy.fixHint }}</p>
          <app-button variant="outline" size="sm" (clicked)="correctFile.emit()">
            <app-icon slot="icon" name="refresh-cw" [size]="14" />
            {{ copy.uploadCorrected }}
          </app-button>
        </div>
      }

      @if (high()) {
        @if (needsTyped()) {
          @if (consequence()) {
            <p class="text-xs font-semibold text-warning" data-testid="consequence">{{ consequence() }}</p>
          }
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
  /** «Subir versión corregida», when the answer is to correct the file. */
  readonly correctFile = output<void>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly mappingRoute = MAPPING_ROUTE;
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
  /** CARGAR is only asked for the answers that load anyway. */
  readonly needsTyped = computed(() => importNeedsTyped(this.decision(), this.selected()));
  readonly consequence = computed(() => importTypedConsequence(this.decision(), this.selected()));
  readonly lasting = computed(() => importLastingText(this.decision()));
  readonly fixing = computed(() => this.selected() === FIX_VALUE);

  readonly options = computed<ImportDecisionOption[]>(() => {
    const decision = this.decision();
    return decision.options.map((option) => ({
      ...option,
      label: importOptionLabel(decision, option.value),
      ...(decision.kind === 'approval' && !option.description ? { description: IMPORT_APPROVAL_HINTS[option.value] } : {}),
    }));
  });

  // ─── «Cuadre de apertura» ─────────────────────────────────────────────────

  private readonly account = viewChild(AccountSelectComponent);
  /** One answer per account: here they are one way out and its account. */
  private readonly plugs = computed(() =>
    this.decision().kind === 'opening_plug' ? this.options().filter((option) => PLUG_VALUE.test(option.value)) : [],
  );
  private readonly equityCode = computed(() => String(this.decision().details?.['account_code'] ?? ''));
  /** The account in force: the chosen one, or the one of the accounting mapping. */
  private readonly plug = computed(() => {
    const plugs = this.plugs();
    return (
      plugs.find((option) => option.value === this.selected()) ??
      plugs.find((option) => plugCode(option.value) === this.equityCode()) ??
      plugs[0] ??
      null
    );
  });
  readonly radios = computed<ImportDecisionOption[]>(() => {
    const plug = this.plug();
    if (!plug) return this.options();
    const description = this.plugs().find((option) => !!option.description)?.description;
    return [
      { value: plug.value, label: this.copy.plug.option, ...(description ? { description } : {}) },
      ...this.options().filter((option) => !PLUG_VALUE.test(option.value)),
    ];
  });
  readonly plugOpen = computed(() => !!this.plug() && this.selected() === this.plug()?.value);
  readonly plugName = computed(() => {
    const code = plugCode(this.plug()?.value ?? null) ?? '';
    return code === this.equityCode() ? `${code} ${this.copy.plug.equity}` : (this.plug()?.label.replace(/^Cuadrar contra /, '') ?? code);
  });
  readonly plugInherited = computed(() => {
    const code = plugCode(this.plug()?.value ?? null);
    return code && code === this.equityCode() ? { code, name: this.copy.plug.equity } : null;
  });
  /** The accounts the server takes, or the groups they are in when they are too many to ask for. */
  readonly plugPrefixes = computed<string[]>(() => {
    const codes = this.plugs().map((option) => plugCode(option.value) ?? '');
    const sets = PREFIX_LENGTHS.map((length) => [...new Set(codes.map((code) => code.slice(0, length)))]);
    return sets.find((prefixes) => prefixes.length <= PREFIXES_MAX) ?? [];
  });
  /** The account picked is not one the server takes. */
  readonly plugRefused = signal(false);

  onPlugAccount(): void {
    const code = this.account()?.selected()?.code;
    if (!code) return;
    const option = this.plugs().find((entry) => plugCode(entry.value) === code);
    this.plugRefused.set(!option);
    if (option) this.select(option.value);
    else this.account()?.writeValue(null);
  }

  // ─── Accounting already recorded (§6.5) ───────────────────────────────────

  readonly leaves = computed(() =>
    this.decision().kind === 'opening_double_count' ? (this.listOf('leaves') as ImportDoubleCountLeaf[]) : [],
  );
  /** What the balance brings of customer advances against this import (§18.6.1). */
  readonly advances = computed<ImportAdvances | null>(() => {
    const { kind, details } = this.decision();
    if (kind !== 'opening_includes_advances' || !details) return null;
    const amount = (key: keyof ImportAdvances): number => Number(details[key] ?? 0);
    return {
      balance: amount('balance'),
      wallets: amount('wallets'),
      layaway: amount('layaway'),
      total: amount('total'),
      difference: amount('difference'),
    };
  });
  /** «12,375 kg = 12.375 g», with its price and its cost: what is confirmed by answering that they are sold by weight. */
  readonly measured = computed((): readonly ImportMeasureExample[] => {
    if (!importIsMeasureDecision(this.decision())) return [];
    const byOption = this.decision().details?.['examples_by_option'] as Record<string, ImportMeasureExample[]> | undefined;
    const selected = this.selected();
    return byOption && selected !== null ? (byOption[selected] ?? []) : (this.listOf('examples') as ImportMeasureExample[]);
  });
  /** With initial stock to replace; one load alone, already proposed, leaves nothing to pick, nor does not being allowed to revert. */
  readonly stockLoads = computed(() => {
    // Whether this person may void entries (`journal-entries.plan.ts`); a card saved before it was sent does not say.
    if (this.decision().details?.['can_void'] === false) return [];
    if (this.decision().kind !== 'auto_entries_overlap' || !this.options().some((option) => importAutoEntriesAnswer(option.value)?.stock)) return [];
    const loads = this.listOf('groups') as ImportStockLoad[];
    return loads.length > 1 || loads.some((load) => !load.selected) ? loads : [];
  });
  readonly pickedLoads = computed(() => this.listOf('picked') as string[]);

  /** The loads go with the answer marked about the automatic entries; the ones an option already compares only mark it. */
  onLoads(keys: string[]): void {
    const answers = this.options().map((option) => ({ value: option.value, answer: importAutoEntriesAnswer(option.value) }));
    const withStock = answers.filter(({ answer }) => !!answer?.stock);
    const base = withStock.find(({ value }) => value === this.selected()) ?? withStock[0];
    if (!base) return;
    const autos = base.answer?.autos ?? null;
    const known = withStock.find(
      ({ answer }) =>
        answer?.autos === autos && answer.stock?.kind === 'revert' && [...answer.stock.groups].sort().join('+') === keys.join('+'),
    );
    if (known) {
      this.select(known.value);
      return;
    }
    this.marked.set(null);
    this.answer.emit({ value: [autos, `revert=${keys.join('+')}`].filter(Boolean).join(';') });
  }

  private listOf(key: string): unknown[] {
    const value = this.decision().details?.[key];
    return Array.isArray(value) ? value : [];
  }

  /** The suggested one first; the rest as the server ranks them. */
  private readonly ranked = computed(() => {
    const { suggested, kind } = this.decision();
    const options = [...this.options()];
    // Segments are the person's own names: they are looked for by name.
    if (kind === 'segment') options.sort((a, b) => a.label.localeCompare(b.label, 'es'));
    return options.sort((a, b) => Number(b.value === suggested) - Number(a.value === suggested));
  });
  readonly pills = computed(() =>
    this.ranked().length > IMPORT_DECISION_MAX_PILLS ? this.ranked().slice(0, LIKELY_PILLS) : this.ranked(),
  );
  readonly rest = computed(() => this.toSelector(this.ranked().slice(this.pills().length)));

  /** Many warehouses do not fit as radios. */
  readonly asSelector = computed(
    () => this.high() && (this.radios().length > IMPORT_DECISION_MAX_PILLS || this.listOf('subtree_options').length > 0),
  );
  readonly selectorOptions = computed(() => this.toSelector(this.options()));
  readonly selectorLabel = computed(() =>
    this.decision().kind === 'location'
      ? this.copy.otherLocation
      : this.decision().kind === 'opening_double_count'
        ? this.copy.doubleCount.subtree
        : this.copy.otherOption,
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

  /** Low impact: choosing is saving. The option keeps the focus while it is being saved. */
  choose(value: string): void {
    if (!this.busy() && !this.readOnly()) this.answer.emit({ value });
  }

  onOther(value: string | number | null): void {
    if (value !== null && value !== '') this.choose(String(value));
  }

  save(): void {
    const value = this.selected();
    if (!value) {
      this.missing.set(true);
      this.host.nativeElement.querySelector<HTMLElement>('input, select, button')?.focus();
      return;
    }
    const mustType = this.needsTyped();
    const typed = this.typed().trim();
    this.typedMissing.set(mustType && typed.toUpperCase() !== this.copy.typedWord);
    if (this.typedMissing()) return;
    this.answer.emit(mustType ? { value, typed } : { value });
  }

  private toSelector(options: readonly ImportDecisionOption[]): SelectorOption[] {
    return options.map(({ value, label, description }) => ({ value, label, description }));
  }
}

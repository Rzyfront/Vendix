import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import type { Subscription } from 'rxjs';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import {
  IMPORT_ROW_OUTCOMES,
  type ImportRowOutcome,
} from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_APPLY_COPY } from '../../../constants/copy/apply';
import { ImportApplyApi, type ImportOutcomeRow } from '../../../services/apply.api';

const PAGE_LIMIT = 20;
/** First what the person can fix. */
const ORDER: readonly ImportRowOutcome[] = ['error', 'pending', 'existing', 'excluded', 'out_of_scope'];

/**
 * Rows that did not load and why, in the words of the server («Revisa este
 * registro…», «Ya existe…»): never a generic error when it knows more (§18.1).
 */
@Component({
  selector: 'app-import-outcome-rows',
  standalone: true,
  imports: [ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (options().length > 0) {
      <section class="flex flex-col gap-3 rounded-2xl border border-border bg-surface p-4">
        <h2 class="text-base font-bold text-text-primary">{{ copy.rowsTitle }}</h2>
        <div class="flex flex-wrap gap-2" role="group" [attr.aria-label]="copy.rowsFilterLabel">
          @for (option of options(); track option.outcome) {
            <button
              type="button"
              class="min-h-8 rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [class]="
                option.outcome === outcome()
                  ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
                  : 'border-border bg-surface text-text-secondary hover:bg-primary/10'
              "
              [attr.aria-pressed]="option.outcome === outcome()"
              [attr.data-outcome]="option.outcome"
              (click)="outcome.set(option.outcome)"
            >
              {{ option.label }}
            </button>
          }
        </div>
        @if (rows().length > 0) {
          <ul class="flex flex-col divide-y divide-border text-sm">
            @for (row of rows(); track $index) {
              <li class="flex flex-col gap-0.5 py-2.5 md:flex-row md:items-baseline md:gap-4">
                <span class="shrink-0 text-xs font-semibold text-text-secondary md:w-48">{{ copy.row(row.locator || row.file_name, row.row_number) }}</span>
                @if (row.reason) {
                  <span class="text-text-primary" data-testid="reason">{{ row.reason }}</span>
                }
              </li>
            }
          </ul>
        }
        @if (failed()) {
          <p class="flex flex-wrap items-center gap-2 text-sm text-text-primary" role="alert">
            {{ copy.rowsError }}
            <app-button variant="outline" size="sm" (clicked)="more()">{{ copy.rowsRetry }}</app-button>
          </p>
        } @else if (loading() || rows().length < total()) {
          <div>
            <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="more()">{{
              copy.rowsMore
            }}</app-button>
          </div>
        }
      </section>
    }
  `,
})
export class ApplyOutcomeRowsComponent {
  private readonly api = inject(ImportApplyApi);

  readonly publicId = input.required<string>();
  /** Rows by result of the whole import. */
  readonly outcomes = input.required<Readonly<Record<ImportRowOutcome, number>>>();

  readonly copy = IMPORT_APPLY_COPY;
  readonly rows = signal<ImportOutcomeRow[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly failed = signal(false);
  /** The first row to correct: the card of the result says it too. */
  readonly firstError = signal<ImportOutcomeRow | null>(null);
  private page = 0;
  private request: Subscription | null = null;

  readonly options = computed(() => {
    const outcomes = this.outcomes();
    return ORDER.filter((outcome) => IMPORT_ROW_OUTCOMES.includes(outcome) && outcomes[outcome] > 0).map((outcome) => ({
      outcome,
      label: this.copy.outcomes[outcome](outcomes[outcome]),
    }));
  });
  /** The chosen filter, while it still has rows. */
  readonly outcome = linkedSignal<ImportRowOutcome[], ImportRowOutcome | null>({
    source: () => this.options().map((option) => option.outcome),
    computation: (options, previous) =>
      previous?.value && options.includes(previous.value) ? previous.value : (options[0] ?? null),
  });

  constructor() {
    effect((onCleanup) => {
      const outcome = this.outcome();
      this.publicId();
      untracked(() => {
        this.page = 0;
        this.rows.set([]);
        this.total.set(0);
        if (outcome) this.more();
      });
      // Another filter, another import or leaving: the late answer is of nobody.
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  more(): void {
    const outcome = this.outcome();
    if (!outcome) return;
    this.request?.unsubscribe();
    this.loading.set(true);
    this.failed.set(false);
    this.request = this.api
      .outcomes(this.publicId(), { outcome, page: this.page + 1, limit: PAGE_LIMIT })
      .subscribe({
        next: ({ rows, total }) => {
          if (outcome === 'error' && this.page === 0) this.firstError.set(rows[0] ?? null);
          this.page += 1;
          this.rows.update((before) => [...before, ...rows]);
          this.total.set(total);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
          this.failed.set(true);
        },
      });
  }
}

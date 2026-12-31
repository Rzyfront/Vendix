import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, linkedSignal, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import type { Subscription } from 'rxjs';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../../shared/components/modal/modal.component';
import { IMPORTS_BASE_ROUTE } from '../../../constants/import-return';
import { ImportApplyApi } from '../../../services/apply.api';
import { ImportReconciliationApi, type ReconciliationLine, type ReconciliationRow } from '../../../services/reconciliation.api';
import { archiveErrorText } from '../../archive/archive-error';
import { IMPORT_RECONCILIATION_COPY } from './reconciliation.copy';

const PAGE_LIMIT = 20;

/** The rows behind a difference: which invoice, how much, why, and the way to correct it. */
@Component({
  selector: 'app-import-reconciliation-rows-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" size="md" [fullScreenOnMobile]="true" [title]="copy.rowsTitle" (isOpenChange)="onOpenChange($event)">
      <div class="flex flex-col gap-3">
        @if (lines().length > 1) {
          <div class="flex flex-wrap gap-2" role="group" [attr.aria-label]="copy.rowsFilter">
            @for (option of lines(); track option.key) {
              <button
                type="button"
                class="min-h-8 rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                [class]="
                  option.key === line()
                    ? 'border-primary/25 bg-primary/15 text-primary-on-tint'
                    : 'border-border bg-surface text-text-secondary hover:bg-primary/10'
                "
                [attr.aria-pressed]="option.key === line()"
                [attr.data-line]="option.key"
                (click)="line.set(option.key)"
              >
                {{ option.label }}
              </button>
            }
          </div>
        } @else {
          <p class="text-sm font-semibold text-text-primary">{{ lines()[0]?.label }}</p>
        }

        <ul class="flex flex-col divide-y divide-border text-sm">
          @for (row of rows(); track $index) {
            <li class="flex flex-col gap-0.5 py-2.5" data-testid="missing-row">
              <span class="flex flex-wrap items-baseline justify-between gap-x-4">
                <span class="min-w-0 break-words font-semibold text-text-primary">{{ row.document || copy.row(row.import_number, '', '', row.row_number) }}</span>
                @if (row.amount_text) {
                  <span class="font-semibold tabular-nums text-text-primary">{{ row.amount_text }}</span>
                }
              </span>
              <span class="text-text-primary">{{ row.reason }}</span>
              <a
                class="w-fit text-xs text-text-secondary underline"
                [routerLink]="[baseRoute, row.import_public_id]"
                [attr.aria-label]="copy.openImport + ': ' + copy.row(row.import_number, row.file_name, row.locator, row.row_number)"
                >{{ copy.row(row.import_number, row.file_name, row.locator, row.row_number) }}</a
              >
            </li>
          }
        </ul>
        @if (failed()) {
          <p class="flex flex-wrap items-center gap-2 text-sm text-text-primary" role="alert">
            {{ copy.rowsError }}
            <app-button variant="outline" size="sm" (clicked)="more()">{{ copy.rowsRetry }}</app-button>
          </p>
        } @else if (loading() || rows().length < total()) {
          <div>
            <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="more()">{{ copy.rowsMore }}</app-button>
          </div>
        } @else if (rows().length === 0) {
          <p class="text-sm text-text-secondary">{{ copy.rowsEmpty }}</p>
        }
        @if (isLate()) {
          <p class="text-sm text-text-secondary" data-testid="late">{{ copy.fixLate }}</p>
        }
        @if (problem()) {
          <p class="text-sm text-error" role="alert">{{ problem() }}</p>
        }
      </div>
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.close }}</app-button>
        @for (from of fixable(); track from.public_id) {
          <app-button variant="primary" data-testid="fix" [loading]="busy() === from.public_id" (clicked)="fix(from.public_id)">{{
            copy.fix(from.number)
          }}</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class ReconciliationRowsModalComponent {
  private readonly api = inject(ImportReconciliationApi);
  private readonly apply = inject(ImportApplyApi);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  /** The totals with rows left out. */
  readonly lines = input.required<readonly ReconciliationLine[]>();
  readonly selected = input.required<string>();
  readonly canEdit = input(false);
  /** Imports whose rows can still be corrected. */
  readonly canFix = input<readonly string[]>([]);
  readonly closed = output<void>();

  readonly copy = IMPORT_RECONCILIATION_COPY;
  readonly baseRoute = IMPORTS_BASE_ROUTE;
  readonly line = linkedSignal(() => this.selected());
  readonly rows = signal<ReconciliationRow[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly failed = signal(false);
  readonly problem = signal('');
  readonly busy = signal<string | null>(null);
  private page = 0;
  private request: Subscription | null = null;

  /** Imports with a row that failed: the only ones that can be corrected and loaded again. */
  readonly fixable = computed(() => {
    const found = new Map(
      this.rows().filter((row) => row.outcome === 'error' && this.canFix().includes(row.import_public_id)).map((row) => [row.import_public_id, row.import_number]),
    );
    return [...found].map(([public_id, number]) => ({ public_id, number }));
  });

  /** A row that failed in an import that nobody can correct any more. */
  readonly isLate = computed(() => this.canEdit() && this.rows().some((row) => row.outcome === 'error' && !this.canFix().includes(row.import_public_id)));

  constructor() {
    effect((onCleanup) => {
      this.line();
      this.publicId();
      untracked(() => {
        this.page = 0;
        this.rows.set([]);
        this.total.set(0);
        this.more();
      });
      // Another total, or closing: the late answer is of nobody.
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  more(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.failed.set(false);
    this.request = this.api.rows(this.publicId(), { line: this.line(), page: this.page + 1, limit: PAGE_LIMIT }).subscribe({
      next: ({ rows, total }) => {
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

  /** A new import with the rows that failed, or the one that already took them. */
  fix(publicId: string): void {
    if (this.busy()) return;
    this.busy.set(publicId);
    this.problem.set('');
    this.apply
      .retryErrors(publicId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ public_id }) => void this.router.navigate([IMPORTS_BASE_ROUTE, public_id]),
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.fixError));
          this.busy.set(null);
        },
      });
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}

import { ChangeDetectionStrategy, Component, effect, inject, input, signal, untracked } from '@angular/core';
import type { Subscription } from 'rxjs';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IMPORT_APPLY_COPY } from '../../../constants/copy/apply';
import { ImportApplyApi, type ImportOutcomeRow } from '../../../services/apply.api';

const PAGE_LIMIT = 20;

/** Which products were created without their stock and why, each by its place in the file (§14.9, §18.1). */
@Component({
  selector: 'app-import-stock-rows',
  standalone: true,
  imports: [ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (rows().length > 0) {
      <h3 class="text-xs font-semibold text-text-secondary">{{ copy.withoutStockRows }}</h3>
      <ul class="flex flex-col divide-y divide-border">
        @for (row of rows(); track $index) {
          <li class="flex flex-col gap-0.5 py-2" data-testid="stock-row">
            @if (row.name) {
              <span class="break-words font-medium text-text-primary">{{ row.name }}</span>
            }
            <span class="text-xs text-text-secondary">{{ copy.row(row.locator || row.file_name, row.row_number) }}</span>
            @if (row.reason) {
              <span class="text-text-primary">{{ row.reason }}</span>
            }
          </li>
        }
      </ul>
    }
    @if (loading() && rows().length === 0) {
      <p class="text-xs text-text-secondary" role="status" data-testid="stock-rows-loading">{{ copy.rowsLoading }}</p>
    }
    @if (failed()) {
      <p class="flex flex-wrap items-center gap-2 text-text-primary" role="alert">
        {{ copy.rowsError }}
        <app-button variant="outline" size="sm" (clicked)="more()">{{ copy.rowsRetry }}</app-button>
      </p>
    } @else if (rows().length > 0 && rows().length < total()) {
      <app-button variant="outline" size="sm" [loading]="loading()" (clicked)="more()">{{ copy.rowsMore }}</app-button>
    }
  `,
})
export class ApplyStockRowsComponent {
  private readonly api = inject(ImportApplyApi);

  readonly publicId = input.required<string>();

  readonly copy = IMPORT_APPLY_COPY;
  readonly rows = signal<ImportOutcomeRow[]>([]);
  readonly total = signal(0);
  readonly loading = signal(false);
  readonly failed = signal(false);
  private page = 0;
  private request: Subscription | null = null;

  constructor() {
    effect((onCleanup) => {
      this.publicId();
      untracked(() => {
        this.page = 0;
        this.rows.set([]);
        this.total.set(0);
        this.more();
      });
      onCleanup(() => this.request?.unsubscribe());
    });
  }

  more(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.failed.set(false);
    this.request = this.api
      .outcomes(this.publicId(), { outcome: 'created', without_stock: true, page: this.page + 1, limit: PAGE_LIMIT })
      .subscribe({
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
}

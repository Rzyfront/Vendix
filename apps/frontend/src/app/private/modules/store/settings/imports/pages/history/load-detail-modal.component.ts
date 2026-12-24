import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { formatStoreDateTime } from '../../../../../../../shared/utils/date.util';
import {
  BULK_UPLOAD_STATUS_LABELS,
  BULK_UPLOAD_TYPE_LABELS,
  type BulkUploadLog,
} from '../../../../bulk-uploads/bulk-upload-log.interface';
import { importThousands } from '../../constants/copy/common';
import { IMPORT_HISTORY_COPY } from '../../constants/copy/history';
import { ImportHistoryApi } from '../../services/history.api';

/**
 * Detail of a template or Vex load (ODD §2.6, §14.7): the same data its
 * history shows today, read from `store/bulk-uploads` without changing it.
 */
@Component({
  selector: 'app-import-load-detail-modal',
  standalone: true,
  imports: [ButtonComponent, ModalComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      [title]="copy.loadTitle"
      [subtitle]="load()?.file_name ?? ''"
      size="sm"
      (isOpenChange)="onOpenChange($event)"
    >
      @if (failed()) {
        <div class="flex flex-col items-start gap-3" role="alert">
          <p class="text-sm text-text-primary">{{ copy.loadError }}</p>
          <app-button variant="outline" size="sm" (clicked)="fetch()">{{ copy.retry }}</app-button>
        </div>
      } @else if (load()) {
        <dl class="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
          @for (field of fields(); track field.label) {
            <div class="min-w-0">
              <dt class="text-xs text-text-secondary">{{ field.label }}</dt>
              <dd class="break-words font-medium text-text-primary">{{ field.value }}</dd>
            </div>
          }
        </dl>
      } @else {
        <div class="flex justify-center py-6" role="status">
          <app-spinner />
          <span class="sr-only">{{ copy.loadLoading }}</span>
        </div>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.close }}</app-button>
      </div>
    </app-modal>
  `,
})
export class LoadDetailModalComponent {
  private readonly api = inject(ImportHistoryApi);
  private readonly destroyRef = inject(DestroyRef);
  private readonly settings = inject(StoreSettingsFacade);

  readonly loadId = input.required<number>();
  readonly closed = output<void>();

  readonly copy = IMPORT_HISTORY_COPY;
  readonly load = signal<BulkUploadLog | null>(null);
  readonly failed = signal(false);
  private readonly attempt = signal(0);

  readonly fields = computed(() => {
    const load = this.load();
    if (!load) return [];
    const { none } = this.copy;
    return [
      { label: this.copy.colModules, value: BULK_UPLOAD_TYPE_LABELS[load.upload_type] ?? none },
      { label: this.copy.colStatus, value: BULK_UPLOAD_STATUS_LABELS[load.status] ?? none },
      { label: this.copy.colDate, value: formatStoreDateTime(load.created_at, this.settings.timezone()) },
      { label: this.copy.colWho, value: load.user_name || none },
      { label: this.copy.loadTotal, value: importThousands(load.total_rows) },
      { label: this.copy.loadSaved, value: importThousands(load.successful_rows) },
      // `null`: that type of load does not tell what it created.
      ...(load.created_rows === null
        ? []
        : [{ label: this.copy.loadCreated, value: importThousands(load.created_rows) }]),
      { label: this.copy.loadFailed, value: importThousands(load.failed_rows) },
      { label: this.copy.loadSkipped, value: importThousands(load.skipped_rows) },
      ...(load.result_reference ? [{ label: this.copy.loadReference, value: load.result_reference }] : []),
    ];
  });

  constructor() {
    effect((onCleanup) => {
      const id = this.loadId();
      this.attempt();
      untracked(() => {
        this.load.set(null);
        this.failed.set(false);
      });
      const request = this.api
        .load(id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (load) => this.load.set(load),
          error: () => this.failed.set(true),
        });
      onCleanup(() => request.unsubscribe());
    });
  }

  fetch(): void {
    this.attempt.update((n) => n + 1);
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}

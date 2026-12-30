import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { importRecordLink } from '../../components/import-existing-match/import-record-link';
import { IMPORT_ARCHIVE_COPY } from '../../constants/copy/archive';
import { ImportArchiveApi, type ImportArchiveEntry, type ImportArchiveRow } from '../../services/archive.api';
import { archiveErrorText } from './archive-error';
import { ImportArchiveOriginalComponent } from './archive-original.component';
import { ImportArchiveAttachmentsComponent } from './erasure/archive-attachments.component';

/** One row whole (ODD §18.5): what happened to it and every column as it came. Nothing here can be edited. */
@Component({
  selector: 'app-import-archive-row-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ImportArchiveAttachmentsComponent,
    ImportArchiveOriginalComponent,
    ModalComponent,
    RouterLink,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="true"
      size="md"
      [fullScreenOnMobile]="true"
      [title]="title()"
      [subtitle]="copy.readOnly"
      (isOpenChange)="onOpenChange($event)"
    >
      @if (problem()) {
        <div class="flex flex-col items-start gap-3" role="alert">
          <p class="text-sm text-text-primary">{{ problem() }}</p>
          <app-button variant="outline" size="sm" (clicked)="reload()">{{ copy.retry }}</app-button>
        </div>
      } @else if (row(); as shown) {
        <section class="rounded-xl border border-border bg-background p-3" [attr.aria-label]="copy.rowState">
          <p class="text-sm font-semibold text-text-primary" data-testid="row-state">{{ shown.state_text }}</p>
          @if (shown.detail && shown.detail !== shown.state_text) {
            <p class="mt-0.5 text-sm text-text-secondary" data-testid="row-detail">{{ shown.detail }}</p>
          }
          @if (record(); as link) {
            <a
              class="mt-2 inline-flex w-fit items-center gap-1 rounded-md text-sm font-semibold text-primary-on-tint underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              data-testid="row-record"
              [routerLink]="link.route"
              [queryParams]="link.query"
            >
              {{ link.label }}
              <app-icon name="chevron-right" [size]="14" aria-hidden="true" />
            </a>
          }
        </section>

        @if (shown.columns.length > 0) {
          <h4 class="mb-1 mt-4 text-sm font-bold text-text-primary">{{ copy.rowColumns }}</h4>
          @if (shown.page !== null) {
            <p class="text-xs text-text-secondary">{{ copy.rowPage(shown.page) }}</p>
          }
          <dl class="divide-y divide-border">
            @for (column of shown.columns; track $index) {
              <div class="grid grid-cols-5 gap-3 py-2 text-sm">
                <dt class="col-span-2 break-words text-text-secondary">{{ column.name }}</dt>
                <dd class="col-span-3 whitespace-pre-wrap break-words text-text-primary">{{ column.value || copy.none }}</dd>
              </div>
            }
          </dl>
        } @else if (shown.state !== 'erased') {
          <p class="mt-4 text-sm text-text-secondary">{{ copy.rowNoColumns }}</p>
        }
        @if (shown.document_number) {
          <app-import-archive-attachments class="mt-4" [archiveId]="shown.archive_id" [row]="shown.row_number" />
        }
        <app-import-archive-original class="mt-4" [publicId]="shown.original.public_id" [original]="shown.original" />
      } @else {
        <div class="flex justify-center py-6" role="status">
          <app-spinner />
          <span class="sr-only">{{ copy.rowLoading }}</span>
        </div>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.close }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportArchiveRowModalComponent {
  private readonly api = inject(ImportArchiveApi);

  readonly entry = input.required<Pick<ImportArchiveEntry, 'archive_id' | 'row_number'>>();
  readonly title = input.required<string>();
  readonly closed = output<void>();

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly row = signal<ImportArchiveRow | null>(null);
  readonly problem = signal('');
  private readonly attempt = signal(0);

  /** Only while it is there: an undone load left no record. */
  readonly record = computed(() => {
    const row = this.row();
    if (!row || row.state !== 'loaded' || row.provisional || !row.entity || !row.entity_id) return null;
    const link = importRecordLink(row.entity, row.entity_id);
    return link && { ...link, label: this.copy.rowRecord[row.entity] };
  });

  constructor() {
    effect((onCleanup) => {
      const { archive_id, row_number } = this.entry();
      this.attempt();
      untracked(() => {
        this.row.set(null);
        this.problem.set('');
      });
      let gone = false;
      const request = this.api.row(archive_id, row_number).subscribe({
        next: (row) => this.row.set(row),
        error: async (error: unknown) => {
          const text = await archiveErrorText(error, this.copy.rowError);
          if (!gone) this.problem.set(text);
        },
      });
      onCleanup(() => {
        gone = true;
        request.unsubscribe();
      });
    });
  }

  reload(): void {
    this.attempt.update((n) => n + 1);
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}

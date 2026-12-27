import { ChangeDetectionStrategy, Component, effect, inject, input, output, signal, untracked } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import type { ImportSourceView } from '../../../../../../../shared/constants/imports-contract';
import { ImportOriginalFileComponent } from '../../components/import-original-file/import-original-file.component';
import { IMPORT_ORIGINAL_COPY } from '../../constants/copy/apply';
import { IMPORT_HISTORY_COPY } from '../../constants/copy/history';
import { ImportRunApi } from '../../services/import-run.api';

/** «Archivo original» of a row of the history (ODD §18.2). The row only has names: the files come from the import. */
@Component({
  selector: 'app-import-history-original-modal',
  standalone: true,
  imports: [ButtonComponent, ImportOriginalFileComponent, ModalComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" [title]="copy.originalFileOf(number())" size="md" (isOpenChange)="onOpenChange($event)">
      @if (failed()) {
        <div class="flex flex-col items-start gap-3" role="alert">
          <p class="text-sm text-text-primary">{{ original.loadError }}</p>
          <app-button variant="outline" size="sm" (clicked)="retry()">{{ copy.retry }}</app-button>
        </div>
      } @else if (sources(); as files) {
        <app-import-original-file [publicId]="publicId()" [sources]="files" />
      } @else {
        <div class="flex justify-center py-6" role="status">
          <app-spinner />
          <span class="sr-only">{{ original.loading }}</span>
        </div>
      }
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.close }}</app-button>
      </div>
    </app-modal>
  `,
})
export class OriginalFileModalComponent {
  private readonly api = inject(ImportRunApi);

  readonly publicId = input.required<string>();
  readonly number = input.required<number>();
  readonly closed = output<void>();

  readonly copy = IMPORT_HISTORY_COPY;
  readonly original = IMPORT_ORIGINAL_COPY;
  readonly sources = signal<ImportSourceView[] | null>(null);
  readonly failed = signal(false);
  private readonly attempt = signal(0);

  constructor() {
    effect((onCleanup) => {
      const id = this.publicId();
      this.attempt();
      untracked(() => {
        this.sources.set(null);
        this.failed.set(false);
      });
      const request = this.api.get(id).subscribe({
        next: (view) => this.sources.set(view.sources),
        error: () => this.failed.set(true),
      });
      onCleanup(() => request.unsubscribe());
    });
  }

  retry(): void {
    this.attempt.update((n) => n + 1);
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}

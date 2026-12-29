import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { IMPORT_ARCHIVE_COPY } from '../../constants/copy/archive';
import type { ImportArchiveOriginal } from '../../services/archive.api';
import { ImportSourceArchiveApi } from '../../services/source-archive.api';
import { archiveErrorText } from './archive-error';

/** «Descargar archivo original» of a set or of a row, or why it cannot be. */
@Component({
  selector: 'app-import-archive-original',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (original().available) {
      <app-button
        variant="ghost"
        size="sm"
        [loading]="downloading()"
        [ariaLabel]="copy.originalOf(original().file_name)"
        (clicked)="download()"
      >
        <app-icon slot="icon" name="download" [size]="14" />
        {{ copy.original }}
      </app-button>
      @if (problem()) {
        <p class="mt-1 text-xs text-error" role="alert">{{ problem() }}</p>
      }
    } @else {
      <p class="text-xs text-text-secondary">{{ copy.originalGone }}</p>
    }
  `,
})
export class ImportArchiveOriginalComponent {
  private readonly api = inject(ImportSourceArchiveApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  readonly original = input.required<ImportArchiveOriginal>();

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly downloading = signal(false);
  readonly problem = signal('');

  download(): void {
    if (this.downloading()) return;
    const { source_id, file_name } = this.original();
    this.downloading.set(true);
    this.problem.set('');
    this.api
      .download(this.publicId(), source_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.downloading.set(false);
          downloadBlob(file, file_name);
        },
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.originalError));
          this.downloading.set(false);
        },
      });
  }
}

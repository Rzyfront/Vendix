import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { IMPORT_REVERT_COPY } from '../../constants/copy/revert';
import { ImportRevertApi, type ImportRevertRequest } from '../../services/revert.api';

/** «Descargar bloqueados» (§14.4): all of them with their reason, not only the ones on the screen. */
@Component({
  selector: 'app-import-revert-download',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex flex-col items-start gap-1' },
  template: `
    <app-button variant="outline" size="sm" data-testid="blocked-download" [loading]="busy()" (clicked)="download()">
      <app-icon slot="icon" name="download" [size]="14" />
      {{ copy.blockedDownload }}
    </app-button>
    @if (error()) {
      <p class="text-xs text-error" role="alert">{{ error() }}</p>
    }
  `,
})
export class ImportRevertDownloadComponent {
  private readonly api = inject(ImportRevertApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  readonly number = input.required<number>();
  /** The selection of the preview; `null` = as the last undo left the import. */
  readonly request = input<ImportRevertRequest | null>(null);

  readonly copy = IMPORT_REVERT_COPY;
  readonly busy = signal(false);
  readonly error = signal('');

  download(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.api
      .blockedFile(this.publicId(), this.request())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.busy.set(false);
          downloadBlob(file, this.copy.blockedFile(this.number()));
        },
        error: (error: unknown) => {
          this.busy.set(false);
          void this.refuse(error);
        },
      });
  }

  /** The answer is a file, so its refusal comes inside a Blob. */
  private async refuse(error: unknown): Promise<void> {
    const status = (error as { status?: number })?.status;
    const { devMessage } = await parseApiErrorAsync(error);
    this.error.set((status === 409 || status === 403) && devMessage ? devMessage : this.copy.blockedDownloadError);
  }
}

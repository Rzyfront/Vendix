import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { type Subscription, timer } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { IMPORT_PERMISSIONS } from '../../../../../../../shared/constants/imports-contract';
import { formatPanelDateTime } from '../../../../../../../shared/utils/date.util';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { IMPORT_ARCHIVE_COPY } from '../../constants/copy/archive';
import { ImportArchiveApi, type ImportArchiveExport, type ImportArchiveFilter } from '../../services/archive.api';
import { archiveErrorText } from './archive-error';

const POLL_MS = 2_000;
/** Looks that fail one after the other before saying so. */
const FAILED_LOOKS = 5;

/**
 * «Descargar en Excel» of a set: it is asked for, made behind and downloaded.
 * It says when it was made. The server does not give one whose rows changed
 * since then (an undo): it says why, and it can be asked for again.
 */
@Component({
  selector: 'app-import-archive-export',
  standalone: true,
  imports: [ButtonComponent, IconComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (!allowed()) {
      <p class="text-xs text-text-secondary">{{ copy.exportNoPermission }}</p>
    } @else {
      <div aria-live="polite">
        @if (making(); as file) {
          <p class="flex items-center gap-2 text-sm text-text-secondary" data-testid="export-making">
            <app-spinner size="sm" />
            {{ file.rows_done > 0 ? copy.exportProgress(file.rows_done, file.rows) : copy.exportMaking }}
          </p>
        } @else if (ready(); as file) {
          <p class="text-sm text-text-primary" data-testid="export-made">{{ copy.exportMadeAt(madeAt()) }}</p>
        }
        @if (problem()) {
          <p class="text-sm text-text-primary" data-testid="export-problem">{{ problem() }}</p>
        }
      </div>
      @if (!making()) {
        <div class="mt-2">
          @if (ready()) {
            <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="get()">
              <app-icon slot="icon" name="download" [size]="14" />
              {{ copy.exportGet }}
            </app-button>
          } @else {
            <app-button
              variant="outline"
              size="sm"
              [loading]="busy()"
              [ariaLabel]="problem() ? '' : copy.exportAskOf(name())"
              (clicked)="ask()"
            >
              <app-icon slot="icon" name="file-spreadsheet" [size]="14" />
              {{ problem() ? copy.exportAgain : copy.exportAsk }}
            </app-button>
          }
        </div>
      }
    }
  `,
})
export class ImportArchiveExportComponent {
  private readonly api = inject(ImportArchiveApi);
  private readonly auth = inject(AuthFacade);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly archiveId = input.required<number>();
  readonly name = input.required<string>();
  /** What the list is showing: the Excel brings the same. */
  readonly filter = input<ImportArchiveFilter>({});

  readonly copy = IMPORT_ARCHIVE_COPY;
  readonly allowed = computed(() => this.auth.isOwner() || this.auth.hasPermission(IMPORT_PERMISSIONS.archive_export));
  private readonly file = signal<ImportArchiveExport | null>(null);
  readonly busy = signal(false);
  readonly problem = signal('');
  readonly making = computed(() => {
    const file = this.file();
    return file?.status === 'queued' || file?.status === 'running' ? file : null;
  });
  readonly ready = computed(() => (this.file()?.status === 'ready' ? this.file() : null));
  readonly madeAt = computed(() => {
    const at = this.ready()?.made_at;
    return at ? formatPanelDateTime(at, this.settings.timezone()) : '';
  });
  private looking?: Subscription;
  private failedLooks = 0;

  ask(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.problem.set('');
    this.api
      .requestExport(this.archiveId(), this.filter())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.busy.set(false);
          this.failedLooks = 0;
          this.follow(file);
        },
        error: (error: unknown) => void this.fail(error, this.copy.exportError),
      });
  }

  get(): void {
    const file = this.ready();
    if (!file || this.busy()) return;
    this.busy.set(true);
    this.problem.set('');
    this.api
      .exportFile(file.export_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (blob) => {
          this.busy.set(false);
          downloadBlob(blob, file.file_name);
        },
        error: (error: unknown) => {
          // Refused: that file is no longer good. A cut can be tried again.
          const refused = [403, 404, 409].includes((error as { status?: number })?.status ?? 0);
          void this.fail(error, this.copy.exportGetError, refused ? null : file);
        },
      });
  }

  private follow(file: ImportArchiveExport): void {
    this.file.set(file.status === 'failed' ? null : file);
    if (file.status === 'failed') this.problem.set(file.message ?? this.copy.exportError);
    if (file.status === 'queued' || file.status === 'running') this.lookAgain(file.export_id);
  }

  private lookAgain(exportId: string): void {
    this.looking?.unsubscribe();
    this.looking = timer(POLL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.look(exportId));
  }

  private look(exportId: string): void {
    this.api
      .exportStatus(exportId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (file) => {
          this.failedLooks = 0;
          this.follow(file);
        },
        error: (error: unknown) => {
          const refused = [403, 404, 409].includes((error as { status?: number })?.status ?? 0);
          this.failedLooks += 1;
          if (refused || this.failedLooks >= FAILED_LOOKS) void this.fail(error, this.copy.exportError);
          else this.lookAgain(exportId);
        },
      });
  }

  private async fail(error: unknown, fallback: string, left: ImportArchiveExport | null = null): Promise<void> {
    const text = await archiveErrorText(error, fallback);
    this.file.set(left);
    this.problem.set(text);
    this.busy.set(false);
  }
}

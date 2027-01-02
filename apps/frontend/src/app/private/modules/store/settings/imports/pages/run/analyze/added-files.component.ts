import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import type { ImportSourceView } from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_ACCEPT_ATTRIBUTE } from '../../../components/import-dropzone/import-dropzone.component';
import { IMPORT_ANALYZE_COPY } from '../../../constants/copy/analyze';
import {
  IMPORT_SOURCE_ERROR_COPY,
  IMPORT_SOURCE_ERROR_FALLBACK,
  IMPORT_UPLOAD_COPY,
  importThousands,
} from '../../../constants/copy/common';
import { IMPORTS_BASE_ROUTE } from '../../../constants/import-return';
import { importShortDate } from '../../../constants/copy/history';
import { ImportRunStore } from '../../../state/import-run.store';
import { StoreSettingsFacade } from '../../../../../../../../core/store/store-settings/store-settings.facade';
import { formatStoreDate } from '../../../../../../../../shared/utils/date.util';

/**
 * «Agregar archivo» while the import waits for the person about AI (ODD
 * §14.4). A clean file is analyzed on its own; one with a notice waits here
 * for «Analizar» or «Quitar», like in «Subir».
 */
@Component({
  selector: 'app-import-analyze-added-files',
  standalone: true,
  imports: [ButtonComponent, IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <div class="flex flex-col items-start gap-2">
      @if (lines().length > 0) {
        <ul class="flex w-full flex-col gap-2" [attr.aria-label]="copy.addedFiles">
          @for (line of lines(); track line.key) {
            <li [attr.data-line]="line.key" class="flex items-center gap-2 rounded-xl border border-border bg-surface p-3 text-sm">
              <span class="min-w-0 flex-1">
                <span class="block truncate text-text-primary">{{ line.name }}</span>
                <span class="text-xs" [class]="line.failed ? 'text-error' : 'text-text-secondary'">{{ line.text }}</span>
                @if (line.openImport; as open) {
                  <a
                    class="mt-1 flex min-h-8 w-fit items-center rounded text-xs font-medium text-text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [routerLink]="[importsRoute, open.public_id]"
                    [queryParams]="{ return: store.returnTo() ?? undefined }"
                  >
                    {{ upload.openImport(open.number) }}
                  </a>
                }
              </span>
              <app-button variant="ghost" size="sm" [ariaLabel]="upload.removeFile(line.name)" (clicked)="remove(line)">
                <app-icon slot="icon" name="x" [size]="14" />
              </app-button>
            </li>
          }
        </ul>
      }
      <div class="flex flex-wrap gap-2">
        <app-button variant="outline" size="sm" data-add-file [disabled]="store.uploading()" (clicked)="pick()">
          <app-icon slot="icon" name="file-plus" [size]="14" />
          {{ copy.addFile }}
        </app-button>
        @if (canAnalyze()) {
          <app-button
            variant="outline"
            size="sm"
            [loading]="store.busy() === 'analyze'"
            (clicked)="store.analyze()"
          >
            {{ upload.analyze(pending().length) }}
          </app-button>
        }
      </div>
      <p class="sr-only" role="status" data-testid="rejected">{{ rejected() }}</p>
      @if (scheduled()) {
        <p class="text-xs text-text-secondary" data-testid="add-cancels">{{ copy.addCancelsSchedule }}</p>
      }
      <input
        #picker
        type="file"
        multiple
        [accept]="accept"
        class="hidden"
        tabindex="-1"
        aria-hidden="true"
        (change)="onPick()"
      />
    </div>
  `,
})
export class AddedFilesComponent {
  readonly store = inject(ImportRunStore);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private readonly picker = viewChild.required<ElementRef<HTMLInputElement>>('picker');

  /** The person asked to go on when the balance is back: analyzing a new file cancels it. */
  readonly scheduled = input(false);

  readonly importsRoute = IMPORTS_BASE_ROUTE;
  readonly copy = IMPORT_ANALYZE_COPY;
  readonly upload = IMPORT_UPLOAD_COPY;
  readonly accept = IMPORT_ACCEPT_ATTRIBUTE;

  readonly pending = computed(() =>
    (this.store.view()?.sources ?? []).filter((source) => source.status === 'pending_analysis'),
  );
  readonly canAnalyze = computed(
    () =>
      this.pending().length > 0 &&
      !this.store.uploading() &&
      !this.store.autoStarting() &&
      !this.store.rowLimitPending(),
  );

  readonly lines = computed(() => {
    const stored = this.pending();
    const known = new Set((this.store.view()?.sources ?? []).map((source) => source.source_id));
    return [
      ...stored.map((source) => ({
        key: `source-${source.source_id}`,
        name: source.file_name,
        text: this.noticeOf(source),
        failed: !!source.error || !!source.row_limit,
        openImport: null,
        remove: () => this.store.removeSource(source.source_id),
      })),
      ...this.store
        .files()
        .filter((file) => file.source_id === null || !known.has(file.source_id))
        .map((file) => ({
          key: `local-${file.id}`,
          name: file.name,
          text: file.error ?? this.upload.uploading(file.percent),
          failed: !!file.error,
          openImport: file.open_import ?? null,
          remove: () => this.store.removeFile(file.id),
        })),
    ];
  });

  /** Why the last files were not accepted, for who does not see their line. */
  readonly rejected = signal('');
  /** The person chose files: once they are stored, the focus must be somewhere. */
  private picked = false;
  private readonly told = new Set<number>();

  constructor() {
    effect(() => {
      const fresh = this.store.files().filter((file) => !!file.error && !this.told.has(file.id));
      if (fresh.length === 0) return;
      fresh.forEach((file) => this.told.add(file.id));
      untracked(() => this.rejected.set(fresh.map((file) => `${file.name}: ${file.error}`).join('. ')));
    });
    // The button is disabled while a file goes up, and the browser drops its focus.
    let before = false;
    effect(() => {
      const uploading = this.store.uploading();
      if (before && !uploading && this.picked) {
        this.picked = false;
        this.focusOn(null);
      }
      before = uploading;
    });
  }

  pick(): void {
    this.picker().nativeElement.click();
  }

  /** The next line takes the focus; without one, «Agregar archivo». */
  async remove(line: { key: string; remove: () => Promise<void> }): Promise<void> {
    const keys = this.lines().map((entry) => entry.key);
    const at = keys.indexOf(line.key);
    await line.remove();
    const left = this.lines().map((entry) => entry.key);
    // The server refused: the line is still there and keeps the focus.
    if (left.includes(line.key)) return;
    this.focusOn(keys.slice(at + 1).find((key) => left.includes(key)) ?? null);
  }

  private focusOn(key: string | null): void {
    afterNextRender(
      () => {
        const active = document.activeElement;
        if (active && active !== document.body) return;
        const host = this.host.nativeElement;
        const line = key && host.querySelector<HTMLElement>(`[data-line="${CSS.escape(key)}"] button`);
        (line || host.querySelector<HTMLElement>('[data-add-file] button'))?.focus();
      },
      { injector: this.injector },
    );
  }

  onPick(): void {
    const input = this.picker().nativeElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    this.picked = files.length > 0;
    void this.store.addFiles(files);
  }

  private noticeOf(source: ImportSourceView): string {
    if (source.error) return IMPORT_SOURCE_ERROR_COPY[source.error.code] ?? IMPORT_SOURCE_ERROR_FALLBACK;
    if (source.row_limit) {
      const { reason, rows, max } = source.row_limit;
      return reason || this.upload.rowLimit(importThousands(rows), importThousands(max));
    }
    if (source.duplicate_of) {
      const tz = this.settings.timezone();
      const date = importShortDate(formatStoreDate(source.duplicate_of.loaded_at, tz), formatStoreDate(new Date(), tz));
      return this.upload.duplicateOf(date, source.duplicate_of.via);
    }
    return this.copy.addedPending;
  }
}

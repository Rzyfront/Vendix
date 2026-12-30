import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import type { Subscription } from 'rxjs';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../../shared/components/icon/icon.component';
import { SpinnerComponent } from '../../../../../../../../shared/components/spinner/spinner.component';
import { ToastService } from '../../../../../../../../shared/components/toast/toast.service';
import { downloadBlob } from '../../../../../../../../shared/utils/download-blob.util';
import { archiveErrorText } from '../archive-error';
import { ImportArchiveErasureApi, type ImportAttachment, type ImportAttachmentsPage, type ImportAttachmentsStep } from './archive-erasure.api';
import { IMPORT_ERASURE_COPY } from './archive-erasure.copy';

/**
 * PDFs and images of the previous system (ODD §18.2, u6-14). With `row`, the
 * ones of that row; without it, how many the file has, the ones without a link
 * and where to add more. They are only downloaded, never opened here.
 */
@Component({
  selector: 'app-import-archive-attachments',
  standalone: true,
  imports: [ButtonComponent, IconComponent, SpinnerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (visible()) {
      <section [attr.aria-label]="copy.attachments" data-testid="attachments">
        <h4 class="text-sm font-bold text-text-primary">{{ copy.attachments }}</h4>
        @if (canAdd()) {
          <p class="mt-1 text-xs text-text-secondary">{{ copy.attachmentsHelp }}</p>
        }
        @if (problem()) {
          <div class="mt-2 flex flex-wrap items-center gap-2" role="alert">
            <p class="text-sm text-text-primary">{{ problem() }}</p>
            <app-button variant="outline" size="sm" (clicked)="load()">{{ copy.retry }}</app-button>
          </div>
        }
        @if (page(); as found) {
          @if (row() === null && found.total > 0) {
            <p class="mt-2 text-sm text-text-primary" data-testid="attachments-count">{{ copy.count(found.total) }}</p>
          }
          @if (row() === null && found.unlinked > 0) {
            <p class="mt-2 text-xs font-semibold text-text-primary">{{ copy.unlinked }}</p>
            <p class="text-xs text-text-secondary">{{ copy.unlinkedHelp }}</p>
          }
          <ul class="mt-1 flex flex-col">
            @for (file of found.rows; track file.id) {
              <li>
                <button
                  type="button"
                  class="flex min-h-11 w-full items-center gap-2 rounded-md text-left text-sm font-semibold text-primary-on-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:opacity-50"
                  [attr.aria-label]="copy.downloadOf(file.file_name)"
                  [disabled]="downloading() !== null"
                  (click)="download(file)"
                >
                  <app-icon name="download" [size]="14" class="shrink-0" aria-hidden="true" />
                  <span class="min-w-0 break-words underline underline-offset-2">{{ file.file_name }}</span>
                </button>
              </li>
            }
          </ul>
          @if (found.next_cursor !== null) {
            <app-button variant="outline" size="sm" (clicked)="load(found.next_cursor)">{{ copy.more }}</app-button>
          }
        }
        @if (canAdd()) {
          <div class="mt-2" aria-live="polite">
            @if (step(); as now) {
              @if (now.kind === 'saved') {
                <p class="text-sm text-text-primary" data-testid="attachments-saved">
                  {{ copy.saved(now.result.linked, now.result.unlinked, now.result.repeated) }}
                </p>
                @if (skipped(); as names) {
                  <p class="mt-1 break-words text-xs text-text-secondary">{{ copy.skipped(names) }}</p>
                }
              } @else {
                <p class="flex items-center gap-2 text-sm text-text-secondary">
                  <app-spinner size="sm" />
                  {{ now.kind === 'uploading' ? copy.uploading(now.percent) : copy.saving }}
                </p>
              }
            }
            @if (refusal()) {
              <p class="text-sm text-text-primary" data-testid="attachments-refusal">{{ refusal() }}</p>
            }
          </div>
          <input #picker type="file" class="hidden" accept=".zip" [attr.aria-label]="copy.addOf(name())" (change)="pick(picker)" />
          <app-button class="mt-2 block" variant="outline" size="sm" [disabled]="working()" [ariaLabel]="copy.addOf(name())" (clicked)="picker.click()">
            <app-icon slot="icon" name="upload" [size]="14" />
            {{ copy.add }}
          </app-button>
        }
      </section>
    }
  `,
})
export class ImportArchiveAttachmentsComponent {
  private readonly api = inject(ImportArchiveErasureApi);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly archiveId = input.required<number>();
  readonly name = input('');
  /** Row of the file; `null` for the whole file. */
  readonly row = input<number | null>(null);
  readonly canAdd = input(false);

  readonly copy = IMPORT_ERASURE_COPY;
  readonly page = signal<ImportAttachmentsPage | null>(null);
  readonly problem = signal('');
  readonly step = signal<ImportAttachmentsStep | null>(null);
  readonly refusal = signal('');
  readonly downloading = signal<number | null>(null);
  readonly working = computed(() => {
    const step = this.step();
    return step !== null && step.kind !== 'saved';
  });
  readonly skipped = computed(() => {
    const step = this.step();
    const names = step?.kind === 'saved' ? step.result.skipped.map((file) => file.file_name) : [];
    return names.length > 0 ? names : null;
  });
  /** A row without documents says nothing: most have none. */
  readonly visible = computed(() => this.canAdd() || this.problem() !== '' || (this.page()?.rows.length ?? 0) > 0 || (this.row() === null && (this.page()?.total ?? 0) > 0));
  private request?: Subscription;

  constructor() {
    effect(() => {
      this.archiveId();
      this.row();
      untracked(() => {
        this.page.set(null);
        this.load();
      });
    });
  }

  load(cursor?: number): void {
    this.problem.set('');
    this.request?.unsubscribe();
    const row = this.row();
    this.request = this.api
      .attachments(this.archiveId(), { ...(row === null ? { unlinked: true } : { row }), ...(cursor ? { cursor } : {}) })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => this.page.update((before) => (cursor && before ? { ...page, rows: [...before.rows, ...page.rows] } : page)),
        error: async (error: unknown) => this.problem.set(await archiveErrorText(error, this.copy.attachmentsError)),
      });
  }

  pick(picker: HTMLInputElement): void {
    const file = picker.files?.[0];
    // The same file may be chosen again after a failure.
    picker.value = '';
    if (file) this.add(file);
  }

  add(file: File): void {
    if (this.working()) return;
    this.refusal.set('');
    this.step.set(null);
    if (!/\.zip$/i.test(file.name)) {
      this.refusal.set(this.copy.notZip);
      return;
    }
    this.step.set({ kind: 'uploading', percent: 0 });
    this.api
      .addAttachments(this.archiveId(), file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (step) => {
          this.step.set(step);
          if (step.kind === 'saved') this.load();
        },
        error: async (error: unknown) => {
          const text = await archiveErrorText(error, this.copy.uploadError);
          this.step.set(null);
          this.refusal.set(text);
        },
      });
  }

  download(file: ImportAttachment): void {
    this.downloading.set(file.id);
    this.api
      .attachment(this.archiveId(), file.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (body) => {
          this.downloading.set(null);
          downloadBlob(body, file.file_name);
        },
        error: async (error: unknown) => {
          this.downloading.set(null);
          this.toast.error(await archiveErrorText(error, this.copy.downloadError));
        },
      });
  }
}

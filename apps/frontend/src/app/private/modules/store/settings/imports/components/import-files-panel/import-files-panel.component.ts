import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';

import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import {
  IMPORT_DEFERRED_KINDS,
  type ImportSourceView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import {
  IMPORT_SOURCE_ERROR_COPY,
  IMPORT_SOURCE_ERROR_FALLBACK,
  IMPORT_TARGET_LABELS,
  IMPORT_UPLOAD_COPY,
  importThousands,
} from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY, IMPORT_UNSUPPORTED_LABELS } from '../../constants/copy/review';
import {
  importDetectedText,
  importTableName,
  importTableRows,
  importTableStaysOut,
  importTruncatedText,
} from '../../pages/run/review/review-model';
import type { ImportReviewTable } from '../../services/review.api';
import type { ImportLocalFile } from '../../state/import-run.store';
import { IMPORT_ACCEPT_ATTRIBUTE } from '../import-dropzone/import-dropzone.component';

interface FileTableLine {
  id: string;
  name: string;
  rows: string;
  detected: string | null;
  /** Where it goes, or why it does not load. */
  text: string;
  out: boolean;
  /** Columns cut off in a sheet without a tab of its own to say it. */
  truncated: string | null;
  /** «Importar esta hoja». */
  canImport: boolean;
  templateRoute: string | null;
}

/**
 * «Archivos» of «Revisar» (ODD §14.4, D21): each file with its sheets, where
 * each one goes or why it does not load, and how many rows it brings. It
 * opens on its own when something stays out.
 */
@Component({
  selector: 'app-import-files-panel',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    ExpandableCardComponent,
    IconComponent,
    RouterLink,
    SelectorComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <section class="flex flex-col gap-2" [attr.aria-labelledby]="titleId">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 [id]="titleId" class="text-sm font-semibold text-text-primary">{{ copy.filesTitle }}</h2>
        @if (!readOnly()) {
          <app-button variant="outline" size="sm" [disabled]="uploading()" (clicked)="picker.click()">
            <app-icon slot="icon" name="file-plus" [size]="14" />
            {{ copy.addFile }}
          </app-button>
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
        }
      </div>

      @for (source of overLimit(); track source.source_id) {
        <div tabindex="-1" class="focus:outline-none" [attr.data-pending]="'row_limit:' + source.source_id">
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle" [heading]="source.file_name">
            {{ limitText(source) }}
            @if (!readOnly()) {
              <div bannerActions class="mt-2">
                <app-button variant="outline" size="sm" (clicked)="removeSource.emit(source.source_id)">
                  {{ upload.removeSourceFile }}
                </app-button>
              </div>
            }
          </app-alert-banner>
        </div>
      }
      @if (pending().length > 0) {
        <div tabindex="-1" class="focus:outline-none" data-pending="analysis">
          <app-alert-banner tone="token" variant="info" icon="info">
            {{ copy.pendingAnalysis(pending().length) }}
          </app-alert-banner>
        </div>
      }

      @for (file of localFiles(); track file.id) {
        <div class="flex items-center gap-2 rounded-xl border border-border bg-surface p-3 text-sm">
          <span class="min-w-0 flex-1">
            <span class="block truncate text-text-primary">{{ file.name }}</span>
            <span class="text-xs" [class]="file.error ? 'text-error' : 'text-text-secondary'">
              {{ file.error ?? copy.uploading(file.percent) }}
            </span>
          </span>
          <app-button
            variant="ghost"
            size="sm"
            [ariaLabel]="copy.removeFile(file.name)"
            (clicked)="removeLocal.emit(file.id)"
          >
            <app-icon slot="icon" name="x" [size]="14" />
          </app-button>
        </div>
      }

      <app-expandable-card [(expanded)]="expanded">
        <span slot="header" class="text-sm text-text-primary">
          {{ copy.filesSummary(sources().length, tables().length) }}
          @if (outCount() > 0) {
            <span class="text-text-secondary"> · {{ copy.filesNotLoaded(outCount()) }}</span>
          }
        </span>
        <ul class="flex flex-col gap-4">
          @for (file of files(); track file.source.source_id) {
            <li class="flex flex-col gap-2" [attr.data-source]="file.source.source_id">
              <div class="flex flex-wrap items-center gap-2">
                <app-icon name="file-spreadsheet" [size]="16" class="text-text-secondary" aria-hidden="true" />
                <span class="min-w-0 flex-1 truncate text-sm font-semibold text-text-primary">{{
                  file.source.file_name
                }}</span>
                @if (!readOnly()) {
                  <app-button
                    variant="ghost"
                    size="sm"
                    [ariaLabel]="copy.removeFile(file.source.file_name)"
                    (clicked)="removeSource.emit(file.source.source_id)"
                  >
                    <app-icon slot="icon" name="trash-2" [size]="14" />
                    {{ upload.removeSourceFile }}
                  </app-button>
                }
              </div>
              @if (file.error) {
                <p class="text-xs text-error">{{ file.error }}</p>
              }
              @if (file.waiting) {
                <p class="text-xs text-text-secondary">{{ copy.pendingFile }}</p>
              }
              <ul class="flex flex-col gap-2 pl-4">
                @for (table of file.tables; track table.id) {
                  <li class="flex flex-col gap-1.5" [attr.data-table]="table.id">
                    <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      <span class="font-semibold text-text-primary">{{ table.name }}</span>
                      <span class="text-text-secondary">{{ table.rows }}</span>
                      @if (table.detected) {
                        <app-badge variant="success" size="sm">
                          <span class="inline-flex items-center gap-1">
                            <app-icon name="check-circle" [size]="12" aria-hidden="true" />
                            {{ table.detected }}
                          </span>
                        </app-badge>
                      }
                    </div>
                    <p class="flex items-start gap-1.5 text-xs text-text-secondary">
                      @if (table.out) {
                        <app-icon name="ban" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
                      }
                      <span>{{ table.text }}</span>
                    </p>
                    @if (table.truncated) {
                      <p class="text-xs text-text-secondary">{{ table.truncated }}</p>
                    }
                    @if (table.templateRoute) {
                      <a
                        class="inline-flex w-fit items-center gap-1 rounded-md text-xs font-semibold text-primary-on-tint underline underline-offset-2"
                        target="_blank"
                        rel="noopener"
                        [routerLink]="table.templateRoute"
                      >
                        {{ copy.useTemplate }}
                        <span class="sr-only">, {{ copy.match.openHint }}</span>
                        <app-icon name="external-link" [size]="12" aria-hidden="true" />
                      </a>
                    }
                    @if (table.canImport && !readOnly()) {
                      @if (choosing() === table.id) {
                        <div class="flex flex-wrap items-end gap-2">
                          <app-selector
                            class="min-w-0 flex-1"
                            size="sm"
                            [label]="copy.importSheetAs(table.name)"
                            [placeholder]="copy.modulePlaceholder"
                            [options]="modules()"
                            [disabled]="busy()"
                            (valueChange)="importAs(table.id, $event)"
                          />
                          <app-button variant="ghost" size="sm" (clicked)="choosing.set(null)">{{
                            copy.cancel
                          }}</app-button>
                        </div>
                      } @else {
                        <div>
                          <app-button variant="outline" size="sm" (clicked)="choosing.set(table.id)">{{
                            copy.importSheet
                          }}</app-button>
                        </div>
                      }
                    }
                  </li>
                }
              </ul>
            </li>
          }
        </ul>
      </app-expandable-card>
    </section>
  `,
})
export class ImportFilesPanelComponent {
  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');

  readonly sources = input.required<readonly ImportSourceView[]>();
  readonly tables = input.required<readonly ImportReviewTable[]>();
  readonly localFiles = input<readonly ImportLocalFile[]>([]);
  /** Modules that load today. */
  readonly modules = input<SelectorOption[]>([]);
  readonly busy = input(false);
  readonly readOnly = input(false);

  readonly filesAdded = output<File[]>();
  readonly removeSource = output<number>();
  readonly removeLocal = output<number>();
  readonly importSheet = output<{ table_id: string; target: ImportTargetKey }>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly upload = IMPORT_UPLOAD_COPY;
  readonly accept = IMPORT_ACCEPT_ATTRIBUTE;
  readonly titleId = 'import-files-title';
  readonly expanded = signal(false);
  /** Table whose «Importar esta hoja» is being answered. */
  readonly choosing = signal<string | null>(null);

  readonly uploading = computed(() => this.localFiles().some((file) => file.status === 'uploading'));
  readonly overLimit = computed(() => this.sources().filter((source) => !!source.row_limit));
  readonly pending = computed(() =>
    this.sources().filter((source) => source.status === 'pending_analysis' && !source.row_limit),
  );
  readonly outCount = computed(() => this.tables().filter(importTableStaysOut).length);

  readonly files = computed(() =>
    this.sources().map((source) => ({
      source,
      waiting: source.status === 'pending_analysis',
      error: source.error ? (IMPORT_SOURCE_ERROR_COPY[source.error.code] ?? IMPORT_SOURCE_ERROR_FALLBACK) : null,
      tables: this.tables()
        .filter((table) => table.source_id === source.source_id)
        .map((table) => this.lineOf(table)),
    })),
  );

  constructor() {
    let known = 0;
    effect(() => {
      const out = this.outCount();
      // Opens for what stays out; closing it is up to the person until something else does.
      if (out > known) untracked(() => this.expanded.set(true));
      known = out;
    });
  }

  limitText(source: ImportSourceView): string {
    const limit = source.row_limit;
    if (!limit) return '';
    return limit.reason ?? this.upload.rowLimit(importThousands(limit.rows), importThousands(limit.max));
  }

  onPick(): void {
    const picker = this.picker()?.nativeElement;
    const files = Array.from(picker?.files ?? []);
    if (picker) picker.value = '';
    if (files.length > 0) this.filesAdded.emit(files);
  }

  importAs(tableId: string, target: string | number | null): void {
    if (!isImportTargetKey(target)) return;
    this.choosing.set(null);
    this.importSheet.emit({ table_id: tableId, target });
  }

  private lineOf(table: ImportReviewTable): FileTableLine {
    const deferred = table.deferred_kind ? IMPORT_DEFERRED_KINDS[table.deferred_kind] : undefined;
    return {
      id: table.table_id,
      name: importTableName(table, this.sources()),
      rows: this.copy.rowsRead(importTableRows(table)),
      detected: importTableStaysOut(table) ? null : importDetectedText(table),
      text: this.textOf(table),
      out: importTableStaysOut(table),
      truncated: importTableStaysOut(table) ? importTruncatedText(table) : null,
      // A hidden sheet and a table of totals have nothing to load by hand.
      canImport:
        !table.unsupported_kind &&
        !table.deferred_kind &&
        importTableRows(table) > 0 &&
        (!!table.left_out || (!!table.ignored_reason && table.ignored_reason !== 'totals')),
      templateRoute: deferred?.route ?? null,
    };
  }

  private textOf(table: ImportReviewTable): string {
    if (table.unsupported_kind === 'hidden_sheet') return this.copy.hiddenSheet;
    if (table.unsupported_kind) return this.copy.unsupported(IMPORT_UNSUPPORTED_LABELS[table.unsupported_kind]);
    if (table.ignored_reason) return this.copy.ignored[table.ignored_reason];
    if (table.deferred_kind) return this.copy.deferred(IMPORT_TARGET_LABELS[table.deferred_kind]);
    if (table.left_out) return this.copy.leftOutTable;
    return table.target ? this.copy.tableGoesTo(IMPORT_TARGET_LABELS[table.target]) : this.copy.tableUndecided;
  }
}

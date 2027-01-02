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
  type ImportFormatClass,
  type ImportSourceView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import {
  IMPORT_SOURCE_ERROR_COPY,
  IMPORT_SOURCE_ERROR_FALLBACK,
  IMPORT_UPLOAD_COPY,
  importThousands,
} from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY, importPageList } from '../../constants/copy/review';
import {
  importDetectedText,
  importTableFate,
  importTableName,
  importTableRows,
  importTableArchived,
  importTableStaysOut,
  importReceivedText,
  importTruncatedText,
} from '../../pages/run/review/review-model';
import type { ImportReviewTable } from '../../services/review.api';
import type { ImportLocalFile } from '../../state/import-run.store';
import { IMPORT_ACCEPT_ATTRIBUTE } from '../import-dropzone/import-dropzone.component';
import { ImportLargeFileOptionsComponent } from '../../pages/new-import/large-file-options.component';

/** An electronic document on its way to «Documentos recibidos» (u3-18). */
interface ReceivedLine {
  text: string;
  icon: string;
  css: string;
  /** «Registrar en Documentos recibidos» or «Reintentar»; `null` once registered. */
  action: string | null;
  busy: boolean;
}

const FILE_ICONS: Readonly<Partial<Record<ImportFormatClass, string>>> = {
  sheet: 'file-spreadsheet',
  image: 'image',
  zip: 'folder-open',
};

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
  outIcon: string;
  received: ReceivedLine | null;
  /** Text of the button that sends the sheet to a module; `null` = it goes to none. */
  move: string | null;
  moveLabel: string;
  moduleOptions: SelectorOption[];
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
    ImportLargeFileOptionsComponent,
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
              @if (source.row_limit?.large_options; as options) {
                <app-import-large-file-options class="mt-2" [options]="options" />
              }
              <div bannerActions class="mt-2 flex flex-wrap gap-2">
                @if (source.row_limit?.can_split === null) {
                  <app-button variant="outline" size="sm" [loading]="splitting()" (clicked)="split.emit()">
                    <app-icon slot="icon" name="scissors" [size]="14" />
                    {{ copy.splitTitle }}
                  </app-button>
                }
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

      <p class="sr-only" role="status" data-testid="rejected">{{ rejected() }}</p>

      <app-expandable-card [(expanded)]="expanded">
        <span slot="header" class="text-sm text-text-primary">
          {{ copy.filesSummary(sources().length, tables().length) }}
          @if (keptCount() > 0) {
            <span class="text-text-secondary"> · {{ copy.filesKept(keptCount()) }}</span>
          }
          @if (outCount() > 0) {
            <span class="text-text-secondary"> · {{ copy.filesNotLoaded(outCount()) }}</span>
          }
        </span>
        <ul class="flex flex-col gap-4 p-4">
          @for (file of files(); track file.source.source_id) {
            <li class="flex flex-col gap-2" [attr.data-source]="file.source.source_id">
              <div class="flex flex-wrap items-center gap-2">
                <!-- The name keeps its own line: the column is narrow and it tells the files apart. -->
                <span class="flex w-full min-w-0 items-center gap-2">
                  <app-icon [name]="file.icon" [size]="16" class="shrink-0 text-text-secondary" aria-hidden="true" />
                  <span class="min-w-0 break-words text-sm font-semibold text-text-primary">{{ file.source.file_name }}</span>
                </span>
                @if (!readOnly()) {
                  @if (!file.waiting) {
                    <app-button
                      variant="ghost"
                      size="sm"
                      data-correct
                      [ariaLabel]="copy.uploadCorrectedOf(file.source.file_name)"
                      [disabled]="uploading()"
                      (clicked)="pickCorrected(file.source.source_id)"
                    >
                      <app-icon slot="icon" name="refresh-cw" [size]="14" />
                      {{ copy.uploadCorrected }}
                    </app-button>
                  }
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
              @if (file.unread; as unread) {
                <div class="flex flex-wrap items-center gap-2 text-xs text-text-primary" data-testid="unread">
                  <app-icon name="alert-triangle" [size]="12" class="text-warning" aria-hidden="true" />
                  <span>{{ unread }}</span>
                  @if (!readOnly()) {
                    <app-button
                      variant="outline"
                      size="sm"
                      (clicked)="writeByHand.emit({ source_id: file.source.source_id, pages: file.source.pages_unread })"
                    >
                      <app-icon slot="icon" name="pencil" [size]="14" />
                      {{ copy.writeByHand }}
                    </app-button>
                  }
                </div>
              }
              <ul class="flex flex-col gap-3">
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
                        <app-icon [name]="table.outIcon" [size]="12" class="mt-0.5 shrink-0" aria-hidden="true" />
                      }
                      <span>{{ table.text }}</span>
                    </p>
                    @if (table.received; as document) {
                      <div class="flex flex-wrap items-center gap-2 text-xs text-text-primary" data-testid="received">
                        <span class="flex min-w-0 items-start gap-1.5" role="status">
                          <app-icon [name]="document.icon" [size]="12" class="mt-0.5 shrink-0" [class]="document.css" aria-hidden="true" />
                          {{ document.text }}
                        </span>
                        @if (document.action && !readOnly()) {
                          <app-button
                            variant="outline"
                            size="sm"
                            [loading]="document.busy"
                            (clicked)="registerDocument.emit(table.id)"
                            >{{ document.action }}</app-button
                          >
                        }
                      </div>
                    }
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
                    @if (table.move && !readOnly()) {
                      @if (choosing() === table.id) {
                        <div class="flex flex-wrap items-end gap-2">
                          <app-selector
                            class="min-w-0 flex-1"
                            size="sm"
                            [label]="copy.importSheetAs(table.name)"
                            [placeholder]="copy.modulePlaceholder"
                            [options]="table.moduleOptions"
                            [disabled]="busy()"
                            (valueChange)="importAs(table.id, $event)"
                          />
                          <app-button variant="ghost" size="sm" (clicked)="choosing.set(null)">{{
                            copy.cancel
                          }}</app-button>
                        </div>
                      } @else {
                        <div>
                          <app-button
                            variant="outline"
                            size="sm"
                            [ariaLabel]="table.moveLabel"
                            [disabled]="busy()"
                            (clicked)="choosing.set(table.id)"
                            >{{ table.move }}</app-button
                          >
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
      <input
        #corrected
        type="file"
        [accept]="accept"
        class="hidden"
        tabindex="-1"
        aria-hidden="true"
        data-corrected
        (change)="onCorrected()"
      />
    </section>
  `,
})
export class ImportFilesPanelComponent {
  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');

  private readonly corrected = viewChild<ElementRef<HTMLInputElement>>('corrected');
  private correcting: number | null = null;

  readonly sources = input.required<readonly ImportSourceView[]>();
  readonly tables = input.required<readonly ImportReviewTable[]>();
  readonly localFiles = input<readonly ImportLocalFile[]>([]);
  /** Modules that load today. */
  readonly modules = input<SelectorOption[]>([]);
  readonly busy = input(false);
  readonly readOnly = input(false);
  /** Already divided in 2: there is no row cap left to solve. */
  readonly divided = input(false);
  readonly splitting = input(false);
  /** Table whose document is being registered. */
  readonly registering = input<string | null>(null);

  readonly filesAdded = output<File[]>();
  readonly removeSource = output<number>();
  readonly removeLocal = output<number>();
  /** «Dividir en 2 importaciones». */
  readonly split = output<void>();
  readonly fileCorrected = output<{ source_id: number; file: File }>();
  readonly writeByHand = output<{ source_id: number; pages: number[] }>();
  readonly registerDocument = output<string>();
  readonly importSheet = output<{ table_id: string; target: ImportTargetKey }>();

  readonly copy = IMPORT_REVIEW_COPY;
  readonly upload = IMPORT_UPLOAD_COPY;
  readonly accept = IMPORT_ACCEPT_ATTRIBUTE;
  readonly titleId = 'import-files-title';
  readonly expanded = signal(false);
  /** Table whose «Importar esta hoja» or «Cambiar destino» is being answered. */
  readonly choosing = signal<string | null>(null);

  readonly uploading = computed(() => this.localFiles().some((file) => file.status === 'uploading'));
  readonly overLimit = computed(() => (this.divided() ? [] : this.sources().filter((source) => !!source.row_limit)));
  readonly pending = computed(() =>
    this.sources().filter((source) => source.status === 'pending_analysis' && (this.divided() || !source.row_limit)),
  );
  /** What the person has to see in the closed card. */
  private readonly toSee = computed(
    () =>
      this.outCount() +
      this.keptCount() +
      this.sources().filter((source) => source.pages_unread.length > 0).length +
      this.tables().filter((table) => !!table.received_document).length,
  );
  /** Kept in the archive: named apart, as in the summary of «Revisar». */
  readonly keptCount = computed(() => this.tables().filter(importTableArchived).length);
  readonly outCount = computed(() => this.tables().filter((table) => importTableStaysOut(table) && !importTableArchived(table)).length);

  readonly files = computed(() =>
    this.sources().map((source) => ({
      source,
      icon: FILE_ICONS[source.format] ?? 'file-text',
      unread:
        source.pages_unread.length > 0 ? this.copy.pagesUnread(importPageList(source.pages_unread, false)) : null,
      waiting: source.status === 'pending_analysis',
      error: source.error ? (IMPORT_SOURCE_ERROR_COPY[source.error.code] ?? IMPORT_SOURCE_ERROR_FALLBACK) : null,
      tables: this.tables()
        .filter((table) => table.source_id === source.source_id)
        .map((table) => this.lineOf(table)),
    })),
  );

  /** Why the last files were not accepted, for who does not see their line. */
  readonly rejected = signal('');

  constructor() {
    const told = new Set<number>();
    effect(() => {
      const fresh = this.localFiles().filter((file) => !!file.error && !told.has(file.id));
      if (fresh.length === 0) return;
      fresh.forEach((file) => told.add(file.id));
      untracked(() => this.rejected.set(fresh.map((file) => `${file.name}: ${file.error}`).join('. ')));
    });
    let known = 0;
    effect(() => {
      const out = this.toSee();
      // Opens for what stays out, is not read or is registered apart; closing it is up to the person until something else does.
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

  /** «Subir versión corregida»: also from a card that asks to correct the file. */
  pickCorrected(sourceId: number): void {
    this.correcting = sourceId;
    this.corrected()?.nativeElement.click();
  }

  onCorrected(): void {
    const picker = this.corrected()?.nativeElement;
    const file = picker?.files?.[0];
    if (picker) picker.value = '';
    if (file && this.correcting !== null) this.fileCorrected.emit({ source_id: this.correcting, file });
    this.correcting = null;
  }

  importAs(tableId: string, target: string | number | null): void {
    if (!isImportTargetKey(target)) return;
    this.choosing.set(null);
    this.importSheet.emit({ table_id: tableId, target });
  }

  private lineOf(table: ImportReviewTable): FileTableLine {
    const deferred = table.deferred_kind ? IMPORT_DEFERRED_KINDS[table.deferred_kind] : undefined;
    const name = importTableName(table, this.sources());
    const archived = !!table.unsupported_kind;
    // The server says which modules a sheet of the archive may go to (§18.3).
    const moduleOptions = archived
      ? this.modules().filter((option) => table.move_to?.some((key) => key === option.value))
      : this.modules();
    // A table of totals has nothing to load by hand.
    const comesBack =
      !archived &&
      !table.deferred_kind &&
      importTableRows(table) > 0 &&
      (!!table.left_out || (!!table.ignored_reason && table.ignored_reason !== 'totals'));
    const changes = archived && moduleOptions.length > 0;
    return {
      id: table.table_id,
      name,
      rows: this.copy.rowsRead(importTableRows(table)),
      detected: importTableStaysOut(table) ? null : importDetectedText(table),
      text: importTableFate(table),
      out: importTableStaysOut(table),
      outIcon: archived && table.unsupported_kind !== 'hidden_sheet' ? 'archive' : table.deferred_kind ? 'inbox' : 'ban',
      received: this.receivedOf(table),
      truncated: importTableStaysOut(table) ? importTruncatedText(table) : null,
      move: changes ? this.copy.changeDestination : comesBack ? this.copy.importSheet : null,
      moveLabel: changes ? this.copy.changeDestinationOf(name) : `${this.copy.importSheet}: ${name}`,
      moduleOptions,
      // Gastos has no «Carga con plantilla».
      templateRoute: table.deferred_kind === 'expenses' ? null : (deferred?.route ?? null),
    };
  }

  private receivedOf(table: ImportReviewTable): ReceivedLine | null {
    const document = table.received_document;
    if (!document) return null;
    const { received } = this.copy;
    const busy = this.registering() === table.table_id;
    const line = (icon: string, css: string, action: string | null = null): ReceivedLine => ({
      text: importReceivedText(document),
      icon,
      css,
      action,
      busy,
    });
    switch (document.status) {
      case 'registered':
        return line('check-circle', 'text-success');
      case 'registering':
        return line('clock', 'text-text-secondary');
      case 'failed':
        return line('alert-circle', 'text-error', received.retry);
      default:
        return line('file-text', 'text-text-secondary', received.register);
    }
  }
}

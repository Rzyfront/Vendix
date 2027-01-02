import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { DropdownComponent } from '../../../../../../../shared/components/dropdown/dropdown.component';
import { ExpandableCardComponent } from '../../../../../../../shared/components/expandable-card/expandable-card.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { importFormatEnabled } from '../../../../../../../shared/constants/import-decisions';
import {
  type ImportFormatClass,
  type ImportSourceView,
  importTargetEnabled,
} from '../../../../../../../shared/constants/imports-contract';
import { downloadBlob } from '../../../../../../../shared/utils/download-blob.util';
import { ImportActionBarComponent } from '../../components/import-action-bar/import-action-bar.component';
import { ImportDropzoneComponent } from '../../components/import-dropzone/import-dropzone.component';
import { ImportProgressBarComponent } from '../../components/import-progress-bar/import-progress-bar.component';
import {
  IMPORT_SOURCE_ERROR_COPY,
  IMPORT_SOURCE_ERROR_FALLBACK,
  IMPORT_TARGET_LABELS,
  IMPORT_UPLOAD_COPY,
  importFileSize,
  importThousands,
} from '../../constants/copy/common';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import { IMPORTS_BASE_ROUTE } from '../../constants/import-return';
import { IMPORT_TARGET_ICONS } from '../../constants/import-target-icons';
import {
  IMPORT_TEMPLATE_LABELS,
  type ImportTemplateEntry,
  importEnabledTemplates,
  importTemplateFor,
} from '../../constants/import-templates';
import { ImportRunApi } from '../../services/import-run.api';
import { isForeignImport } from '../../state/import-run-screen';
import { type ImportLocalFile, ImportRunStore, importFormatOf, importRowLimited } from '../../state/import-run.store';
import { ImportPasteTextModalComponent } from './paste-text-modal.component';

/** One line of the file list: a stored file or one still local. */
interface UploadLine {
  key: string;
  name: string;
  size: string;
  icon: string;
  uploading: boolean;
  percent: number;
  error: string | null;
  /** The other open import that already has this file. */
  openImport: ImportLocalFile['open_import'];
  noAi: boolean;
  localId: number | null;
  sourceId: number | null;
}

const FORMAT_ICONS: Readonly<Record<ImportFormatClass, string>> = {
  sheet: 'file-spreadsheet',
  pdf: 'file-text',
  image: 'image',
  json: 'file-text',
  text: 'file-text',
  xml: 'file-text',
  zip: 'folder-open',
  bank: 'file-text',
};

/** Photos, scans and free text are read with AI (§14.4 «Plan sin IA»). */
const AI_READ_FORMATS: readonly ImportFormatClass[] = ['image', 'text'];

/** What a phone camera saves: «Tomar foto» shows only while one of these is read. */
const PHOTO_EXTENSIONS: readonly string[] = ['jpg', 'jpeg', 'png', 'webp', 'heic'];

const shortDate = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const day = date.getDate();
  const month = date.toLocaleDateString('es-CO', { month: 'short' }).replace('.', '');
  return `${day} ${month}.`;
};

/**
 * Screen «Subir» (ODD §14.4; R3, D6, D10, D11, D19): drop zone, file list
 * with its notices, «Pegar texto», «Descargar plantilla» and the «Desde:
 * <módulo>» hint; «Tomar foto», the examples and the templates follow the
 * scope of the phase (`IMPORT_ENABLED_SCOPE`). The analysis starts on its own when the batch
 * has no notice; otherwise «Analizar N archivos» is the primary.
 */
@Component({
  selector: 'app-import-upload-step',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    DropdownComponent,
    ExpandableCardComponent,
    IconComponent,
    ImportActionBarComponent,
    ImportDropzoneComponent,
    ImportProgressBarComponent,
    ImportPasteTextModalComponent,
    RouterLink,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <h1 tabindex="-1" class="sr-only">{{ copy.title }}</h1>
    <div class="grid gap-4 lg:grid-cols-3 lg:gap-5">
      <div class="flex min-w-0 flex-col gap-3 lg:col-span-2">
      @if (hint(); as target) {
        <div>
          <!-- Once the import exists the hint is part of it: nothing to remove. -->
          @if (canEdit() && !store.view()) {
            <button
              type="button"
              class="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-medium text-primary-on-tint transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              [attr.aria-label]="copy.removeContextHint(targetLabel(target))"
              (click)="store.removeContextHint()"
            >
              <app-icon [name]="targetIcon(target)" [size]="14" aria-hidden="true" />
              <span>{{ copy.contextHint(targetLabel(target)) }}</span>
              <app-icon name="x" [size]="14" aria-hidden="true" />
            </button>
          } @else {
            <span
              class="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 px-3 text-xs font-medium text-primary-on-tint"
            >
              <app-icon [name]="targetIcon(target)" [size]="14" aria-hidden="true" />
              <span>{{ copy.contextHint(targetLabel(target)) }}</span>
            </span>
          }
        </div>
      }

      @if (canEdit()) {
        <app-import-dropzone
          [class]="lines().length === 0 ? 'flex-1' : ''"
          [compact]="lines().length > 0"
          [disabled]="store.busy() === 'create'"
          [pasteEnabled]="!pasteOpen()"
          (filesSelected)="store.addFiles($event)"
        >
          <ng-container dropzoneActions>
            <app-button
              variant="outline"
              [size]="lines().length > 0 ? 'sm' : 'md'"
              [customClasses]="lines().length > 0 ? 'bg-surface' : '!h-11 !text-sm w-full bg-surface'"
              (clicked)="pasteOpen.set(true)"
            >
              <app-icon slot="icon" name="clipboard" [size]="16" />
              {{ copy.pasteText }}
            </app-button>
            @if (photosOn) {
              <app-button class="md:hidden" variant="outline" size="sm" (clicked)="openCamera()">
                <app-icon slot="icon" name="camera" [size]="16" />
                {{ copy.takePhoto }}
              </app-button>
            }
          </ng-container>
        </app-import-dropzone>
        @if (photosOn) {
          <input
            #camera
            type="file"
            accept="image/*"
            capture="environment"
            class="hidden"
            tabindex="-1"
            aria-hidden="true"
            (change)="onCamera($event)"
          />
        }
      }

      @if (lines().length > 0) {
        <h2 class="mt-1 text-sm font-semibold text-text-primary">{{ copy.filesTitle(lines().length) }}</h2>
        <ul class="flex flex-col gap-2" [attr.aria-label]="copy.title">
          @for (line of lines(); track line.key) {
            <li
              class="rounded-2xl border bg-surface p-3 md:p-4"
              [class]="line.error ? 'border-error/25' : 'border-border'"
            >
              <div class="flex items-center gap-3">
                <span
                  class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                  [class]="line.error ? 'bg-error/10 text-error' : 'bg-primary/10 text-primary-on-tint'"
                  aria-hidden="true"
                >
                  <app-icon [name]="line.error ? 'alert-circle' : line.icon" [size]="18" />
                </span>
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate text-sm font-semibold text-text-primary">{{ line.name }}</span>
                  @if (line.size) {
                    <span class="text-xs text-text-secondary">{{ line.size }}</span>
                  }
                </span>
                @if (line.uploading) {
                  <app-import-progress-bar
                    class="w-24 md:w-40"
                    [compact]="true"
                    [percent]="line.percent"
                    [valueText]="copy.uploading(line.percent)"
                    [label]="line.name"
                  />
                }
                @if (canEdit()) {
                  <button
                    type="button"
                    class="inline-flex h-8 w-8 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [attr.aria-label]="copy.removeFile(line.name)"
                    (click)="remove(line)"
                  >
                    <app-icon name="x" [size]="16" aria-hidden="true" />
                  </button>
                }
              </div>
              @if (line.error) {
                <p class="mt-2 text-sm text-error">{{ line.error }}</p>
                @if (line.openImport; as open) {
                  <a
                    class="mt-1 inline-flex min-h-8 items-center gap-1 rounded text-xs font-medium text-text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                    [routerLink]="[importsRoute, open.public_id]"
                    [queryParams]="{ return: store.returnTo() ?? undefined }"
                  >
                    {{ copy.openImport(open.number) }}
                  </a>
                }
              }
              @if (line.noAi) {
                <p class="mt-2 text-xs text-text-secondary">
                  {{ copy.noAiPlan }}
                </p>
              }
            </li>
          }
        </ul>
      }

      @for (source of noticeSources(); track source.source_id) {
        @if (source.row_limit; as limit) {
          <div tabindex="-1" class="focus:outline-none" [attr.data-row-limit]="source.source_id">
            <app-alert-banner tone="token" variant="warning" icon="alert-triangle">
              {{ rowLimitText(limit) }}
              @if (canEdit()) {
                <div bannerActions class="mt-2 flex flex-wrap gap-2">
                  @if (limit.can_split === null) {
                    <app-button variant="outline" size="sm" [loading]="store.busy() === 'split'" (clicked)="store.split()">
                      <app-icon slot="icon" name="scissors" [size]="14" />
                      {{ splitTitle }}
                    </app-button>
                  }
                  <app-button variant="ghost" size="sm" (clicked)="store.removeSource(source.source_id)">
                    {{ copy.removeSourceFile }}
                  </app-button>
                </div>
              }
            </app-alert-banner>
          </div>
        } @else if (source.duplicate_of; as duplicate) {
          <app-alert-banner tone="token" variant="info" icon="alert-circle">
            {{ copy.duplicateOf(dateOf(duplicate.loaded_at), duplicate.via) }}
            @if (canEdit()) {
              <div bannerActions class="mt-2 flex flex-wrap gap-2">
                <app-button variant="outline" size="sm" (clicked)="onAnalyze()">
                  {{ copy.analyzeAnyway }}
                </app-button>
                <app-button variant="ghost" size="sm" (clicked)="store.removeSource(source.source_id)">
                  {{ copy.remove }}
                </app-button>
              </div>
            }
          </app-alert-banner>
        }
      }

      @if (analyzeCount() > 0) {
        <app-import-action-bar>
          <app-button
            class="sm:ml-auto sm:w-auto"
            variant="primary"
            [fullWidth]="true"
            customClasses="sm:w-auto"
            [loading]="store.busy() === 'analyze'"
            (clicked)="onAnalyze()"
          >
            {{ copy.analyze(analyzeCount()) }}
            <app-icon name="arrow-right" [size]="16" class="ml-1" aria-hidden="true" />
          </app-button>
        </app-import-action-bar>
      }
      </div>

      <aside class="flex min-w-0 flex-col gap-3">
        <section class="rounded-2xl border border-border bg-surface p-4" aria-labelledby="import-bring-title">
          <h2 id="import-bring-title" class="text-sm font-semibold text-text-primary">{{ copy.bringTitle }}</h2>
          <ul class="mt-3 flex flex-col gap-3">
            @for (item of bring; track item.target) {
              <li class="flex items-center gap-3">
                <span
                  class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary-on-tint"
                  aria-hidden="true"
                >
                  <app-icon [name]="targetIcon(item.target)" [size]="18" />
                </span>
                <span class="flex min-w-0 flex-col">
                  <span class="text-sm font-semibold text-text-primary">{{ targetLabel(item.target) }}</span>
                  <span class="text-xs text-text-secondary">{{ item.text }}</span>
                </span>
              </li>
            }
          </ul>
          @if (lines().length === 0) {
            <ul class="mt-4 flex flex-col gap-1 border-t border-border pt-3 text-xs text-text-secondary">
              @for (example of examples; track example) {
                <li class="flex items-center gap-1.5">
                  <app-icon name="check" [size]="12" class="text-primary" aria-hidden="true" />
                  {{ example }}
                </li>
              }
            </ul>
          }
        </section>

        @if (directTemplate() || showTemplateMenu()) {
          <section class="rounded-2xl border border-primary/25 bg-primary/10 p-4">
            <h2 class="text-sm font-semibold text-text-primary">{{ copy.noFileTitle }}</h2>
            <p class="mb-3 mt-1 text-sm text-text-secondary">{{ copy.noFileBody }}</p>
            @if (directTemplate(); as template) {
              <app-button variant="outline" size="sm" customClasses="bg-surface" (clicked)="download(template)">
                <app-icon slot="icon" name="download" [size]="14" />
                {{ copy.downloadTemplate }}
              </app-button>
            } @else {
              <app-dropdown align="left">
                <span dropdown-trigger class="inline-flex items-center gap-1.5 font-semibold">
                  <app-icon name="download" [size]="14" aria-hidden="true" />
                  {{ copy.downloadTemplate }}
                  <app-icon name="chevron-down" [size]="14" aria-hidden="true" />
                </span>
                @for (template of templates; track template.target) {
                  <button
                    dropdown-item
                    type="button"
                    role="menuitem"
                    class="block w-full px-3 py-2 text-left text-sm text-text-primary transition-colors hover:bg-primary/10 focus-visible:bg-primary/10 focus-visible:outline-none"
                    (click)="download(template)"
                  >
                    {{ templateLabel(template) }}
                  </button>
                }
              </app-dropdown>
            }
          </section>
        }

        <app-expandable-card>
          <span slot="header" class="text-sm font-semibold text-text-primary">{{ copy.otherSystemTitle }}</span>
          <p class="p-4 text-sm text-text-secondary">{{ copy.otherSystemBody }}</p>
        </app-expandable-card>
      </aside>
    </div>

    @if (canEdit()) {
      <app-import-paste-text-modal [(isOpen)]="pasteOpen" (submitted)="store.addText($event)" />
    }
  `,
})
export class NewImportComponent {
  readonly store = inject(ImportRunStore);
  private readonly api = inject(ImportRunApi);
  private readonly toast = inject(ToastService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly camera = viewChild<ElementRef<HTMLInputElement>>('camera');
  private readonly templateMenu = viewChild(DropdownComponent);

  readonly copy = IMPORT_UPLOAD_COPY;
  readonly splitTitle = IMPORT_REVIEW_COPY.splitTitle;
  readonly importsRoute = IMPORTS_BASE_ROUTE;
  readonly templates = importEnabledTemplates();
  readonly examples = IMPORT_UPLOAD_COPY.examples
    .filter((example) => importFormatEnabled(example.format))
    .map((example) => example.text);
  readonly bring = IMPORT_UPLOAD_COPY.bring.filter((item) => importTargetEnabled(item.target));
  readonly photosOn = PHOTO_EXTENSIONS.some((extension) => importFormatEnabled(extension));
  readonly pasteOpen = signal(false);

  readonly hint = this.store.contextHint;

  /** Someone else's draft: only its author acts on it (§14.3); the shell shows «Importación de <nombre>». */
  readonly canEdit = computed(() => {
    const view = this.store.view();
    return !view || !isForeignImport(view);
  });

  /** With a module hint: its template downloads directly (none → no link). */
  readonly directTemplate = computed(() => importTemplateFor(this.hint()));
  readonly showTemplateMenu = computed(() => this.hint() === null);

  readonly noticeSources = computed(() => {
    const limited = importRowLimited(this.store.view());
    // An import already divided in 2 has no row cap left to solve.
    return (this.store.view()?.sources ?? [])
      .map((source) => (source.row_limit && !limited.includes(source) ? { ...source, row_limit: undefined } : source))
      .filter((source) => !!source.row_limit || !!source.duplicate_of);
  });

  readonly lines = computed<UploadLine[]>(() => {
    const view = this.store.view();
    const noAiPlan = view?.ai_plan_enabled === false;
    const stored = view?.sources ?? [];
    const storedIds = new Set(stored.map((source) => source.source_id));
    const fromServer = stored.map((source) => this.sourceLine(source, noAiPlan));
    const local = this.store
      .files()
      .filter((file) => file.source_id === null || !storedIds.has(file.source_id))
      .map<UploadLine>((file) => ({
        key: `local-${file.id}`,
        name: file.name,
        size: importFileSize(file.size),
        icon: file.format ? FORMAT_ICONS[file.format] : 'file-text',
        uploading: file.status === 'uploading',
        percent: file.percent,
        error: file.error,
        openImport: file.open_import,
        noAi: noAiPlan && !!file.format && AI_READ_FORMATS.includes(file.format),
        localId: file.id,
        sourceId: file.source_id,
      }));
    return [...fromServer, ...local];
  });

  /**
   * «Analizar N archivos»: stored files in `uploaded`, once nothing is uploading
   * and the batch is not starting the analysis on its own (§14.3: no primary then).
   */
  readonly analyzeCount = computed(() => {
    const view = this.store.view();
    if (!view || !this.canEdit() || view.status !== 'uploaded' || this.store.uploading() || this.store.autoStarting()) {
      return 0;
    }
    return view.sources.filter((source) => !source.error).length;
  });

  targetLabel(target: keyof typeof IMPORT_TARGET_LABELS): string {
    return IMPORT_TARGET_LABELS[target];
  }

  targetIcon(target: keyof typeof IMPORT_TARGET_ICONS): string {
    return IMPORT_TARGET_ICONS[target];
  }

  templateLabel(template: ImportTemplateEntry): string {
    return IMPORT_TEMPLATE_LABELS[template.label_key];
  }

  dateOf(iso: string): string {
    return shortDate(iso);
  }

  /** The server tells the reading cap from the loading cap; its text says which one. */
  rowLimitText(limit: NonNullable<ImportSourceView['row_limit']>): string {
    return limit.reason || this.copy.rowLimit(importThousands(limit.rows), importThousands(limit.max));
  }

  /**
   * «Analizar N archivos» and «Analizar igual». The primary is never disabled by
   * something pending: with `row_limit` unresolved it takes the person to its banner (P1).
   */
  onAnalyze(): void {
    if (this.store.rowLimitPending()) {
      const banner = this.host.nativeElement.querySelector<HTMLElement>('[data-row-limit]');
      banner?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      banner?.focus();
      return;
    }
    void this.store.analyze();
  }

  remove(line: UploadLine): void {
    if (line.localId !== null) void this.store.removeFile(line.localId);
    else if (line.sourceId !== null) void this.store.removeSource(line.sourceId);
  }

  openCamera(): void {
    this.camera()?.nativeElement.click();
  }

  onCamera(event: Event): void {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    void this.store.addFiles(files);
  }

  async download(template: ImportTemplateEntry): Promise<void> {
    this.templateMenu()?.close(true);
    try {
      downloadBlob(await firstValueFrom(this.api.downloadTemplate(template)), template.file_name);
    } catch {
      this.toast.error(this.copy.downloadTemplateError);
    }
  }

  private sourceLine(source: ImportSourceView, noAiPlan: boolean): UploadLine {
    const format = source.format ?? importFormatOf(source.file_name);
    return {
      key: `source-${source.source_id}`,
      name: source.file_name,
      size: source.size ? importFileSize(source.size) : '',
      icon: format ? FORMAT_ICONS[format] : 'file-text',
      uploading: false,
      percent: 100,
      error: source.error ? (IMPORT_SOURCE_ERROR_COPY[source.error.code] ?? IMPORT_SOURCE_ERROR_FALLBACK) : null,
      openImport: null,
      noAi: noAiPlan && !!format && AI_READ_FORMATS.includes(format),
      localId: null,
      sourceId: source.source_id,
    };
  }
}

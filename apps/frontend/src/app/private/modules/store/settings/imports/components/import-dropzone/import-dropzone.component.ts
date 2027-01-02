import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import {
  IMPORT_ENABLED_SCOPE,
  IMPORT_LIMITS,
  type ImportEnabledScope,
  importFormatEnabled,
} from '../../../../../../../shared/constants/import-decisions';
import { IMPORT_UPLOAD_COPY, importThousands } from '../../constants/copy/common';
import { ImportVexComponent } from '../import-vex/import-vex.component';

/** Words of the formats line, each shown only while the importer reads one of its extensions. */
const FORMAT_WORDS: readonly {
  word: keyof typeof IMPORT_UPLOAD_COPY.formatWords;
  extensions: readonly string[];
  mobile: boolean;
}[] = [
  { word: 'sheet', extensions: ['xlsx', 'xls', 'ods'], mobile: true },
  { word: 'csv', extensions: ['csv', 'tsv'], mobile: true },
  { word: 'pdf', extensions: ['pdf'], mobile: true },
  {
    word: 'photos',
    extensions: ['png', 'jpg', 'jpeg', 'webp', 'heic'],
    mobile: true,
  },
  { word: 'json', extensions: ['json'], mobile: false },
  { word: 'text', extensions: ['txt'], mobile: false },
];

const formatWords = (mobile: boolean, scope: Pick<ImportEnabledScope, 'formats' | 'free_text'>): string[] =>
  FORMAT_WORDS.filter(
    (entry) => (!mobile || entry.mobile) && entry.extensions.some((ext) => importFormatEnabled(ext, scope)),
  ).map(
    (entry) =>
      IMPORT_UPLOAD_COPY.formatWords[entry.word === 'text' && !scope.free_text ? 'textColumns' : entry.word],
  );

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * «Excel, CSV o texto con columnas · hasta 10 archivos» (§14.9), built from the
 * formats of `IMPORT_ENABLED_SCOPE`, never from a literal.
 */
export function importFormatsLine(
  mobile = false,
  scope: Pick<ImportEnabledScope, 'formats' | 'free_text'> = IMPORT_ENABLED_SCOPE,
): string {
  const formats = IMPORT_UPLOAD_COPY.formatsJoin(formatWords(mobile, scope));
  return mobile ? formats : `${formats} · ${IMPORT_UPLOAD_COPY.maxFiles(IMPORT_LIMITS.maxFilesPerRun)}`;
}

/** `accept` of the hidden input: every extension the importer reads today. */
export const IMPORT_ACCEPT_ATTRIBUTE = IMPORT_ENABLED_SCOPE.formats.map((ext) => `.${ext}`).join(',');

let nextDropzoneId = 0;

const isEditable = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
};

/**
 * Drop zone of «Subir» (ODD §14.4). New on purpose: `app-file-upload-dropzone`
 * is a `div`, click-only and single-file. «Elegir archivo» is a real
 * `<button>`; the whole area also takes a click, several files by drag, and
 * Ctrl/Cmd+V anywhere on the page (screenshots included). The file list lives
 * outside it; with files already there, `compact` leaves one short row.
 */
@Component({
  selector: 'app-import-dropzone',
  standalone: true,
  imports: [IconComponent, ImportVexComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block',
    '(document:paste)': 'onPaste($event)',
  },
  template: `
    <div
      data-testid="zone"
      [class]="zoneClasses()"
      (click)="onZoneClick($event)"
      (dragenter)="onDragOver($event)"
      (dragover)="onDragOver($event)"
      (dragleave)="onDragLeave($event)"
      (drop)="onDrop($event)"
    >
      @if (!compact()) {
        <app-import-vex pose="hello" class="h-40 md:h-52" />
      }
      <!-- With files already there: the words keep 18rem or take the whole line, and then the buttons go below. -->
      <div class="flex min-w-0 flex-col gap-1" [class]="compact() ? 'sm:grow sm:basis-72' : ''">
        @if (dragOver()) {
          <p [class]="titleClasses()">{{ copy.dropOver }}</p>
        } @else if (compact()) {
          <p [class]="titleClasses()">{{ copy.dropMore }}</p>
        } @else {
          <p [class]="titleClasses()">
            <span class="hidden md:inline">{{ copy.dropDesktop }}</span>
            <span class="md:hidden">{{ copy.dropMobile }}</span>
          </p>
        }
        @if (!compact()) {
          <p class="text-sm text-text-secondary md:text-base">{{ copy.dropLead }}</p>
        }
        <p [id]="formatsId" class="text-xs text-text-secondary" [class.sr-only]="!compact()">
          {{ formatsLine }} · {{ recordsLine }}
        </p>
      </div>
      <div [class]="compact() ? 'flex flex-wrap items-center gap-2' : 'flex w-full max-w-xs flex-col gap-2 sm:w-auto sm:max-w-none sm:flex-row'">
        <button
          type="button"
          [class]="pickClasses()"
          [attr.aria-describedby]="formatsId"
          [attr.aria-disabled]="disabled() ? 'true' : null"
          (click)="openPicker()"
        >
          <app-icon [name]="compact() ? 'plus' : 'upload-cloud'" [size]="16" aria-hidden="true" />
          {{ compact() ? copy.pickMore : copy.pick }}
        </button>
        <ng-content select="[dropzoneActions]" />
      </div>
      @if (!compact()) {
        <ul class="flex flex-wrap justify-center gap-2" aria-hidden="true">
          @for (chip of chips; track chip) {
            <li class="rounded-full border border-border bg-surface px-3 py-1 text-xs font-medium text-text-secondary">
              {{ chip }}
            </li>
          }
        </ul>
      }
    </div>
    <input
      #picker
      type="file"
      multiple
      class="hidden"
      tabindex="-1"
      aria-hidden="true"
      [attr.accept]="accept"
      (change)="onPicked($event)"
    />
  `,
})
export class ImportDropzoneComponent {
  /**
   * Turned off while the import is being created. Uses `aria-disabled` plus a
   * guard, not `disabled`: a disabled button gets no drag events, so a drop
   * there would let the browser open the file and leave the panel.
   */
  readonly disabled = input<boolean>(false);
  /** Ctrl/Cmd+V is ignored while a modal of the page has its own field. */
  readonly pasteEnabled = input<boolean>(true);
  /** There are files already: one short row to add more. */
  readonly compact = input<boolean>(false);
  readonly filesSelected = output<File[]>();

  readonly copy = IMPORT_UPLOAD_COPY;
  readonly formatsId = `import-dropzone-formats-${nextDropzoneId++}`;
  readonly formatsLine = importFormatsLine(false);
  readonly recordsLine = IMPORT_UPLOAD_COPY.maxRecords(importThousands(IMPORT_ENABLED_SCOPE.max_rows));
  readonly chips: readonly string[] = [
    ...formatWords(false, IMPORT_ENABLED_SCOPE),
    IMPORT_UPLOAD_COPY.maxFiles(IMPORT_LIMITS.maxFilesPerRun),
    this.recordsLine,
  ].map(capital);
  readonly accept = IMPORT_ACCEPT_ATTRIBUTE;
  readonly dragOver = signal(false);
  readonly zoneClasses = computed(
    () =>
      'flex h-full cursor-pointer rounded-2xl border-2 border-dashed transition-colors ' +
      (this.compact()
        ? 'flex-col gap-3 px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center '
        : 'flex-col items-center justify-center gap-4 px-4 py-6 text-center md:py-10 ') +
      (this.dragOver() ? 'border-primary bg-primary/10' : 'border-primary/25 bg-primary/5 hover:bg-primary/10') +
      (this.disabled() ? ' cursor-wait opacity-60' : ''),
  );
  readonly titleClasses = computed(() =>
    this.compact()
      ? 'text-sm font-semibold text-text-primary'
      : 'text-xl font-bold tracking-tight text-text-primary md:text-2xl',
  );
  readonly pickClasses = computed(
    () =>
      'inline-flex items-center justify-center gap-2 rounded-xl px-4 text-sm font-semibold transition-colors ' +
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 focus-visible:ring-offset-2 ' +
      (this.compact()
        ? 'h-10 border border-primary/25 bg-surface text-text-primary hover:bg-primary/10'
        : 'vx-btn vx-btn--solid h-11 bg-primary text-on-primary hover:brightness-110 md:px-6'),
  );

  private readonly picker = viewChild.required<ElementRef<HTMLInputElement>>('picker');

  openPicker(): void {
    if (this.disabled()) return;
    this.picker().nativeElement.click();
  }

  /** The area is a shortcut for the mouse; its buttons keep their own click. */
  onZoneClick(event: Event): void {
    if (!(event.target as HTMLElement).closest('button, a, input')) this.openPicker();
  }

  onPicked(event: Event): void {
    const inputEl = event.target as HTMLInputElement;
    const files = Array.from(inputEl.files ?? []);
    // Same file twice in a row must fire `change` again.
    inputEl.value = '';
    this.emit(files);
  }

  onDragOver(event: DragEvent): void {
    event.preventDefault();
    if (this.disabled()) return;
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    this.dragOver.set(true);
  }

  onDragLeave(event: DragEvent): void {
    const related = event.relatedTarget as Node | null;
    const current = event.currentTarget as Node | null;
    if (related && current?.contains(related)) return;
    this.dragOver.set(false);
  }

  onDrop(event: DragEvent): void {
    event.preventDefault();
    this.dragOver.set(false);
    if (this.disabled()) return;
    this.emit(Array.from(event.dataTransfer?.files ?? []));
  }

  onPaste(event: ClipboardEvent): void {
    if (this.disabled() || !this.pasteEnabled() || isEditable(event.target)) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    this.emit(files.map((file, index) => (file.name ? file : renamePasted(file, index))));
  }

  private emit(files: File[]): void {
    if (files.length > 0) this.filesSelected.emit(files);
  }
}

/** A screenshot from the clipboard may come without a name. */
function renamePasted(file: File, index: number): File {
  const ext = file.type.split('/')[1] || 'png';
  return new File([file], `captura-${index + 1}.${ext}`, { type: file.type });
}

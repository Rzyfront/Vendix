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
import { IMPORT_UPLOAD_COPY } from '../../constants/copy/common';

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

/**
 * «Excel, CSV o texto con columnas · hasta 10 archivos» (§14.9), built from the
 * formats of `IMPORT_ENABLED_SCOPE`, never from a literal.
 */
export function importFormatsLine(
  mobile = false,
  scope: Pick<ImportEnabledScope, 'formats' | 'free_text'> = IMPORT_ENABLED_SCOPE,
): string {
  const words = FORMAT_WORDS.filter(
    (entry) => (!mobile || entry.mobile) && entry.extensions.some((ext) => importFormatEnabled(ext, scope)),
  ).map(
    (entry) =>
      IMPORT_UPLOAD_COPY.formatWords[entry.word === 'text' && !scope.free_text ? 'textColumns' : entry.word],
  );
  const formats = IMPORT_UPLOAD_COPY.formatsJoin(words);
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
 * is a `div`, click-only and single-file. The root is a real `<button>`, it
 * takes several files by drag, picker or Ctrl/Cmd+V anywhere on the page
 * (screenshots included), and the file list lives outside it.
 */
@Component({
  selector: 'app-import-dropzone',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block',
    '(document:paste)': 'onPaste($event)',
  },
  template: `
    <button
      type="button"
      [class]="zoneClasses()"
      [attr.aria-describedby]="formatsId"
      [attr.aria-disabled]="disabled() ? 'true' : null"
      (click)="openPicker()"
      (dragenter)="onDragOver($event)"
      (dragover)="onDragOver($event)"
      (dragleave)="onDragLeave($event)"
      (drop)="onDrop($event)"
    >
      <app-icon name="upload-cloud" [size]="28" class="text-primary" aria-hidden="true" />
      @if (dragOver()) {
        <span class="text-sm font-semibold text-text-primary">{{ copy.dropOver }}</span>
      } @else {
        <span class="hidden text-sm font-semibold text-text-primary md:inline">{{ copy.dropDesktop }}</span>
        <span class="text-sm font-semibold text-text-primary md:hidden">{{ copy.dropMobile }}</span>
      }
      <span [id]="formatsId" class="text-xs text-text-secondary">
        <span class="hidden md:inline">{{ formatsDesktop }}</span>
        <span class="md:hidden">{{ formatsMobile }}</span>
      </span>
    </button>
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
  readonly filesSelected = output<File[]>();

  readonly copy = IMPORT_UPLOAD_COPY;
  readonly formatsId = `import-dropzone-formats-${nextDropzoneId++}`;
  readonly formatsDesktop = importFormatsLine(false);
  readonly formatsMobile = importFormatsLine(true);
  readonly accept = IMPORT_ACCEPT_ATTRIBUTE;
  readonly dragOver = signal(false);
  readonly zoneClasses = computed(
    () =>
      'flex w-full flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-4 py-8 text-center ' +
      'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 md:py-10 ' +
      (this.dragOver() ? 'border-primary/25 bg-primary/10' : 'border-border bg-surface') +
      (this.disabled() ? ' cursor-wait opacity-60' : ''),
  );

  private readonly picker = viewChild.required<ElementRef<HTMLInputElement>>('picker');

  openPicker(): void {
    if (this.disabled()) return;
    this.picker().nativeElement.click();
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

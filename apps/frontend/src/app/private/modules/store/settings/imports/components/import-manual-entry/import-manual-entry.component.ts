import { ChangeDetectionStrategy, Component, computed, effect, input, model, output, signal, untracked } from '@angular/core';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import {
  type ImportSourceView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportPageReader } from '../import-page-viewer/import-page-viewer.component';
import { ImportPagePhotoComponent } from './import-page-photo.component';

/** A page that can be written by hand. */
export interface ImportManualPage {
  source: ImportSourceView;
  page: number;
}

/** Pages of the files nobody read yet, in order; a photo is its own page. */
export const importUnreadPages = (sources: readonly ImportSourceView[]): ImportManualPage[] =>
  sources.flatMap((source) => source.pages_unread.map((page) => ({ source, page })));

export interface ImportManualStart {
  source_id: number;
  page: number;
  target_key: ImportTargetKey;
}

/**
 * «Escribir a mano», step A (ODD §14.4, §8.5): which page and what data it
 * has. Step B is the table itself, with its empty row. No AI anywhere.
 */
@Component({
  selector: 'app-import-manual-entry',
  standalone: true,
  imports: [ButtonComponent, ImportPagePhotoComponent, ModalComponent, SelectorComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [(isOpen)]="isOpen" size="md" [fullScreenOnMobile]="true" [title]="copy.title(chosen()?.source?.file_name ?? '')">
      @if (isOpen()) {
        <div class="grid gap-3 md:grid-cols-2">
          @if (chosen(); as entry) {
            <app-import-page-photo [source]="entry.source" [page]="entry.page" [reader]="reader()" />
          }
          <div class="flex flex-col gap-3">
            @if (pages().length > 1) {
              <app-selector
                size="sm"
                [searchable]="pages().length > 10"
                [label]="copy.page"
                [options]="pageOptions()"
                [value]="place()"
                (valueChange)="onPage($event)"
              />
            }
            <app-selector
              size="sm"
              [label]="chosen()?.source?.format === 'image' ? copy.question : copy.questionPage"
              [placeholder]="choose"
              [options]="modules()"
              [value]="target()"
              [errorText]="missing() ? copy.chooseModule : ''"
              (valueChange)="onTarget($event)"
            />
          </div>
        </div>
      }
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        <app-button variant="ghost" size="sm" (clicked)="isOpen.set(false)">{{ cancel }}</app-button>
        <app-button variant="primary" size="sm" [loading]="busy()" (clicked)="start()">{{ copy.start }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportManualEntryComponent {
  readonly isOpen = model(false);
  /** The ones not read yet, or the one on screen. */
  readonly pages = input.required<readonly ImportManualPage[]>();
  /** Modules that load today. */
  readonly modules = input.required<SelectorOption[]>();
  readonly reader = input.required<ImportPageReader>();
  readonly busy = input(false);
  readonly started = output<ImportManualStart>();

  readonly copy = IMPORT_REVIEW_COPY.manual;
  readonly cancel = IMPORT_REVIEW_COPY.cancel;
  readonly choose = IMPORT_REVIEW_COPY.modulePlaceholder;
  /** Place of the chosen page in `pages`. */
  readonly place = signal(0);
  readonly target = signal<ImportTargetKey | null>(null);
  readonly missing = signal(false);

  readonly pageOptions = computed<SelectorOption[]>(() =>
    this.pages().map(({ source, page }, index) => ({
      value: index,
      label: this.severalFiles() ? `${source.file_name} · ${this.copy.pageOption(page)}` : this.copy.pageOption(page),
    })),
  );
  readonly chosen = computed(() => this.pages()[this.place()] ?? this.pages()[0] ?? null);
  private readonly severalFiles = computed(() => new Set(this.pages().map(({ source }) => source.source_id)).size > 1);

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.place.set(0);
        // Only one thing can be loaded: there is nothing to choose.
        const [only, ...more] = this.modules();
        this.target.set(only && more.length === 0 && isImportTargetKey(only.value) ? only.value : null);
        this.missing.set(false);
      });
    });
  }

  onPage(value: string | number | null): void {
    if (value !== null && value !== '') this.place.set(Number(value));
  }

  onTarget(value: string | number | null): void {
    if (!isImportTargetKey(value)) return;
    this.target.set(value);
    this.missing.set(false);
  }

  start(): void {
    const target = this.target();
    this.missing.set(!target);
    const chosen = this.chosen();
    if (!target || !chosen || this.busy()) return;
    this.started.emit({ source_id: chosen.source.source_id, page: chosen.page, target_key: target });
  }
}

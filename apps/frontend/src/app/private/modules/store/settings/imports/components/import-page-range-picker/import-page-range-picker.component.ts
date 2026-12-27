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
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import type { ImportAiRange, ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_AI_COPY } from '../../constants/copy/analyze';
import {
  type ImportAiFile,
  aiLimitOver,
  aiPercentOf,
  aiRangesOf,
  countPages,
} from '../../pages/run/analyze/analyze-ai-model';

/** What the person wrote for one file; both empty = none of its pages. */
interface PageChoice {
  from: string;
  to: string;
}

interface PickerLine {
  file: ImportAiFile;
  choice: PageChoice;
  /** Pages of the choice that wait for AI. */
  pages: number[];
  fromError: string | undefined;
  toError: string | undefined;
}

/**
 * «Elegir páginas» (ODD §14.4): from–to per file, «Todas / Ninguna» and a live
 * total. Pages already read without AI are neither counted nor sent.
 */
@Component({
  selector: 'app-import-page-range-picker',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [(isOpen)]="isOpen" size="md" [fullScreenOnMobile]="true" [title]="copy.pickerTitle">
      @if (isOpen()) {
        <div #body class="flex flex-col gap-4">
          @for (line of lines(); track line.file.source_id) {
            <fieldset class="flex flex-col gap-2 rounded-xl border border-border p-3" [attr.data-file]="line.file.source_id">
              <legend class="max-w-full truncate px-1 text-sm font-semibold text-text-primary">{{ line.file.name }}</legend>
              @if (line.file.total > 1) {
                <div class="grid grid-cols-2 gap-3">
                  <app-input
                    type="number"
                    [label]="copy.from"
                    [min]="1"
                    [max]="line.file.total"
                    [error]="line.fromError"
                    [ngModel]="line.choice.from"
                    (ngModelChange)="write(line.file, { from: text($event), to: line.choice.to })"
                  />
                  <app-input
                    type="number"
                    [label]="copy.to"
                    [min]="1"
                    [max]="line.file.total"
                    [error]="line.toError"
                    [ngModel]="line.choice.to"
                    (ngModelChange)="write(line.file, { from: line.choice.from, to: text($event) })"
                  />
                </div>
                @if (line.file.pages.length < line.file.total) {
                  <p class="text-xs text-text-secondary">{{ copy.onlyScanned }}</p>
                }
              }
              <div class="flex gap-2">
                <app-button variant="outline" size="sm" [ariaLabel]="copy.allOf(line.file.name)" (clicked)="all(line.file)">
                  {{ copy.all }}
                </app-button>
                <app-button variant="outline" size="sm" [ariaLabel]="copy.noneOf(line.file.name)" (clicked)="none(line.file)">
                  {{ copy.none }}
                </app-button>
                @if (line.file.total === 1) {
                  <span class="self-center text-xs text-text-secondary">{{ copy.total(line.pages.length, null) }}</span>
                }
              </div>
            </fieldset>
          }
          <p class="text-sm font-semibold tabular-nums text-text-primary" aria-live="polite" data-testid="total">
            {{ total() }}
          </p>
          @if (problem(); as text) {
            <p class="text-sm text-error" role="alert" data-testid="problem">{{ text }}</p>
          }
        </div>
      }
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="isOpen.set(false)">{{ copy.back }}</app-button>
        <app-button variant="ai" (clicked)="confirm()">{{ copy.readPages(count()) }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ImportPageRangePickerComponent {
  private readonly injector = inject(Injector);
  private readonly body = viewChild<ElementRef<HTMLElement>>('body');

  readonly isOpen = model(false);
  readonly files = input.required<readonly ImportAiFile[]>();
  /** Pages chosen when it opens: the ones that fit. */
  readonly suggested = input<readonly ImportAiFile[]>([]);
  readonly consent = input<ImportRunView['ai_consent']>(null);
  readonly confirmed = output<ImportAiRange[]>();

  readonly copy = IMPORT_AI_COPY;
  private readonly choices = signal<ReadonlyMap<number, PageChoice>>(new Map());
  private readonly tried = signal(false);

  readonly lines = computed<PickerLine[]>(() =>
    this.files().map((file) => {
      const choice = this.choices().get(file.source_id) ?? { from: '', to: '' };
      return { file, choice, ...this.check(file, choice) };
    }),
  );
  private readonly picked = computed(() => this.lines().map((line) => ({ ...line.file, pages: line.pages })));
  readonly count = computed(() => countPages(this.picked()));
  readonly total = computed(() =>
    this.copy.total(this.count(), this.count() > 0 ? aiPercentOf(this.consent(), this.picked()) : null),
  );

  private readonly hasFieldError = computed(() => this.lines().some((line) => line.fromError || line.toError));
  /** The limit shows as soon as it is passed; «Elige al menos una página», only after trying. */
  readonly problem = computed(() => {
    const limit = aiLimitOver(this.picked());
    if (limit) return limit;
    return this.tried() && this.count() === 0 && !this.hasFieldError() ? this.copy.pickOne : null;
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.tried.set(false);
        this.choices.set(new Map(this.suggested().map((file) => [file.source_id, this.span(file.pages)])));
      });
    });
  }

  text(value: unknown): string {
    return value === null || value === undefined ? '' : String(value).trim();
  }

  write(file: ImportAiFile, choice: PageChoice): void {
    this.choices.update((current) => new Map(current).set(file.source_id, choice));
  }

  all(file: ImportAiFile): void {
    this.write(file, this.span(file.pages));
  }

  none(file: ImportAiFile): void {
    this.write(file, { from: '', to: '' });
  }

  confirm(): void {
    this.tried.set(true);
    if (this.hasFieldError() || this.problem()) {
      afterNextRender(
        () => this.body()?.nativeElement.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus(),
        { injector: this.injector },
      );
      return;
    }
    const ranges = aiRangesOf(this.picked());
    this.isOpen.set(false);
    this.confirmed.emit(ranges);
  }

  private span(pages: readonly number[]): PageChoice {
    return pages.length ? { from: String(pages[0]), to: String(pages[pages.length - 1]) } : { from: '', to: '' };
  }

  private check(file: ImportAiFile, { from, to }: PageChoice): Pick<PickerLine, 'pages' | 'fromError' | 'toError'> {
    if (!from && !to) return { pages: [], fromError: undefined, toError: undefined };
    const fromError = this.pageError(file, from);
    let toError = this.pageError(file, to);
    if (!fromError && !toError && Number(from) > Number(to)) toError = this.copy.rangeOrder;
    if (fromError || toError) return { pages: [], fromError, toError };
    const pages = file.pages.filter((page) => page >= Number(from) && page <= Number(to));
    return { pages, fromError: undefined, toError: pages.length ? undefined : this.copy.noAiPages };
  }

  private pageError(file: ImportAiFile, value: string): string | undefined {
    if (!value || !/^\d+$/.test(value) || Number(value) < 1) return this.copy.writePage;
    return Number(value) > file.total ? this.copy.pagesInFile(file.total) : undefined;
  }
}

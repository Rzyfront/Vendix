import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { type Observable, type Subscription } from 'rxjs';

import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ImageLightboxComponent } from '../../../../../../../shared/components/image-lightbox/image-lightbox.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import type { ImportExtractedBy, ImportSourceView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportPageContent } from '../../services/review.api';
import { IMPORT_PANEL_SCREEN } from '../import-table-editor/table-editor-model';

/** Reads one page of a file. */
export type ImportPageReader = (sourceId: number, page: number) => Observable<ImportPageContent>;

const ORIGIN_ICONS: Readonly<Partial<Record<ImportExtractedBy, string>>> = {
  ai: 'sparkles',
  pdf_text: 'file-text',
  manual: 'pencil',
};

const plain = (text: string): string =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** The line of the page a row was read from: the one that has most of its values, two at least. */
export function importRowLine(lines: readonly string[], values: readonly string[]): number {
  const wanted = [...new Set(values.map((value) => plain(value.trim())).filter((value) => value.length > 1))];
  let [best, at] = [0, -1];
  lines.forEach((line, index) => {
    const text = plain(line);
    const hits = wanted.filter((value) => text.includes(value)).length;
    if (hits > best) [best, at] = [hits, index];
  });
  return best >= Math.min(2, wanted.length) ? at : -1;
}

/**
 * The original document beside the rows (ODD §14.4 «Origen», §11.2): a panel
 * from 1280 px on and a full-screen dialog below. A photo is enlarged; the
 * text of a page marks the row being looked at.
 */
@Component({
  selector: 'app-import-page-viewer',
  standalone: true,
  imports: [AlertBannerComponent, ButtonComponent, IconComponent, ImageLightboxComponent, ModalComponent, NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    @if (panel()) {
      @if (isOpen()) {
        <aside
          class="flex max-h-screen flex-col gap-3 overflow-y-auto rounded-2xl border border-border bg-surface p-3"
          [attr.aria-label]="copy.title"
        >
          <div class="flex items-center justify-between gap-2">
            <h2 tabindex="-1" class="min-w-0 truncate text-sm font-semibold text-text-primary focus:outline-none">
              {{ source().file_name }}
            </h2>
            <app-button variant="ghost" size="sm" [ariaLabel]="copy.hide" (clicked)="isOpen.set(false)">
              <app-icon slot="icon" name="panel-right-close" [size]="16" />
            </app-button>
          </div>
          <ng-container [ngTemplateOutlet]="content" />
        </aside>
      }
    } @else {
      <app-modal
        [(isOpen)]="isOpen"
        size="lg"
        [fullScreenOnMobile]="true"
        [title]="copy.title"
        [subtitle]="source().file_name"
        [escapeSuspended]="enlarged()"
      >
        @if (isOpen()) {
          <ng-container [ngTemplateOutlet]="content" />
        }
      </app-modal>
    }

    <ng-template #content>
      <div class="flex flex-col gap-3">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
          <span class="inline-flex items-center gap-1">
            @if (origin(); as from) {
              <app-icon [name]="from.icon" [size]="12" aria-hidden="true" />
              <span data-testid="page-origin">{{ from.label }}</span>
            }
          </span>
          <span class="inline-flex items-center gap-1">
            @if (total() !== 1) {
              <app-button variant="ghost" size="sm" [ariaLabel]="copy.previous" [disabled]="page() <= 1" (clicked)="go(-1)">
                <app-icon slot="icon" name="chevron-left" [size]="14" />
              </app-button>
            }
            <span role="status">{{ copy.pageOf(page(), total()) }}</span>
            @if (total() !== 1) {
              <app-button
                variant="ghost"
                size="sm"
                [ariaLabel]="copy.next"
                [disabled]="total() !== null && page() >= (total() ?? 1)"
                (clicked)="go(1)"
              >
                <app-icon slot="icon" name="chevron-right" [size]="14" />
              </app-button>
            }
          </span>
        </div>

        @if (failed()) {
          <app-alert-banner tone="token" variant="warning" icon="alert-triangle">
            {{ copy.error }}
            <div bannerActions class="mt-2">
              <app-button variant="outline" size="sm" (clicked)="read()">{{ retry }}</app-button>
            </div>
          </app-alert-banner>
        } @else if (shownPage(); as shown) {
          @if (shown.image_url; as url) {
            <img
              class="max-h-96 w-full rounded-xl border border-border object-contain"
              [src]="url"
              [alt]="copy.imageAlt(page(), source().file_name)"
              (error)="failed.set(true)"
            />
            <div>
              <app-button variant="outline" size="sm" data-enlarge (clicked)="enlarged.set(true)">
                <app-icon slot="icon" name="maximize" [size]="14" />
                {{ copy.enlarge }}
              </app-button>
            </div>
            <app-image-lightbox
              [isOpen]="enlarged()"
              [currentImage]="url"
              [alt]="copy.imageAlt(page(), source().file_name)"
              [showInfo]="false"
              (close)="onShrink()"
            />
          } @else if (lines().length > 0) {
            <div
              class="max-h-96 overflow-auto rounded-xl border border-border bg-background p-2 text-xs text-text-primary"
              tabindex="0"
              role="region"
              [attr.aria-label]="copy.imageAlt(page(), source().file_name)"
            >
              @for (line of lines(); track $index) {
                @if ($index === marked()) {
                  <mark class="block whitespace-pre-wrap break-words rounded-sm bg-primary/15 text-text-primary">{{ line }}</mark>
                } @else {
                  <span class="block whitespace-pre-wrap break-words">{{ line || ' ' }}</span>
                }
              }
            </div>
            @if (shown.text_truncated) {
              <p class="text-xs text-text-secondary">{{ copy.truncatedText }}</p>
            }
          } @else {
            <p class="text-sm text-text-secondary">{{ copy.empty }}</p>
          }
        } @else {
          <div
            class="h-40 w-full rounded-xl bg-text-secondary/10 motion-safe:animate-pulse"
            role="status"
            [attr.aria-label]="copy.loading"
          ></div>
        }

        @if (!readOnly()) {
          <div class="flex flex-wrap gap-2">
            <app-button variant="outline" size="sm" (clicked)="writeByHand.emit(page())">
              <app-icon slot="icon" name="pencil" [size]="14" />
              {{ byHand }}
            </app-button>
            @if (improvable()) {
              <app-button variant="outline" size="sm" [loading]="busy()" (clicked)="improve.emit(page())">
                <app-icon slot="icon" name="sparkles" [size]="14" />
                {{ copy.improve }}
              </app-button>
            }
            <app-button variant="ghost" size="sm" [loading]="busy()" (clicked)="exclude.emit(page())">
              <app-icon slot="icon" name="eye-off" [size]="14" />
              {{ copy.exclude }}
            </app-button>
          </div>
        }
      </div>
    </ng-template>
  `,
})
export class ImportPageViewerComponent {
  readonly panel = inject(IMPORT_PANEL_SCREEN);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly isOpen = model(false);
  readonly page = model(1);
  readonly source = input.required<ImportSourceView>();
  readonly reader = input.required<ImportPageReader>();
  /** How the rows of this page were read. */
  readonly extractedBy = input<ImportExtractedBy | null>(null);
  /** Values of the row being looked at, to mark it in the text. */
  readonly row = input<readonly string[]>([]);
  readonly canImprove = input(false);
  readonly busy = input(false);
  readonly readOnly = input(false);
  readonly exclude = output<number>();
  readonly writeByHand = output<number>();
  readonly improve = output<number>();

  readonly copy = IMPORT_REVIEW_COPY.viewer;
  readonly byHand = IMPORT_REVIEW_COPY.writeByHand;
  readonly retry = IMPORT_REVIEW_COPY.retry;
  readonly shownPage = signal<ImportPageContent | null>(null);
  readonly failed = signal(false);
  readonly enlarged = signal(false);
  private reading: Subscription | null = null;

  /** A page written by hand or left out is not read again. */
  readonly improvable = computed(() => this.canImprove() && !this.source().pages_not_rereadable?.includes(this.page()));
  readonly total = computed(() => (this.source().format === 'image' ? 1 : this.source().pages_total));
  readonly lines = computed(() => (this.shownPage()?.text?.trim() ? (this.shownPage()?.text ?? '').split(/\r?\n/) : []));
  readonly marked = computed(() => importRowLine(this.lines(), this.row()));
  readonly origin = computed(() => {
    const by = this.extractedBy();
    const icon = by && ORIGIN_ICONS[by];
    return by && icon ? { icon, label: this.copy.origin[by] } : null;
  });
  private readonly sourceId = computed(() => this.source().source_id);

  constructor() {
    effect(() => {
      const wanted = this.isOpen() && this.page() > 0 && this.sourceId();
      untracked(() => {
        this.enlarged.set(false);
        if (wanted) this.read();
        else this.reading?.unsubscribe();
      });
    });
    inject(DestroyRef).onDestroy(() => this.reading?.unsubscribe());
  }

  /** Always asked again: the address of a page lasts a few minutes. */
  read(): void {
    this.reading?.unsubscribe();
    this.shownPage.set(null);
    this.failed.set(false);
    this.reading = this.reader()(this.sourceId(), this.page()).subscribe({
      next: (content) => this.shownPage.set(content),
      error: () => this.failed.set(true),
    });
  }

  go(step: 1 | -1): void {
    const page = this.page() + step;
    if (page >= 1 && page <= (this.total() ?? page)) this.page.set(page);
  }

  onShrink(): void {
    this.enlarged.set(false);
    this.host.nativeElement.querySelector<HTMLElement>('[data-enlarge] button')?.focus();
  }
}

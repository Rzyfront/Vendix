import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { type Subscription } from 'rxjs';

import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ImageLightboxComponent } from '../../../../../../../shared/components/image-lightbox/image-lightbox.component';
import type { ImportSourceView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_REVIEW_COPY } from '../../constants/copy/review';
import type { ImportPageContent } from '../../services/review.api';
import type { ImportPageReader } from '../import-page-viewer/import-page-viewer.component';

/** The photo being copied, small and foldable, above what is written (ODD §14.4 «Escribir a mano»). */
@Component({
  selector: 'app-import-page-photo',
  standalone: true,
  imports: [ButtonComponent, IconComponent, ImageLightboxComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block', '(keydown.escape)': 'onEscape($event)' },
  template: `
    <div class="flex flex-col gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          class="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-xs font-semibold text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
          [attr.aria-expanded]="shown()"
          (click)="shown.set(!shown())"
        >
          <app-icon [name]="shown() ? 'chevron-up' : 'chevron-down'" [size]="14" aria-hidden="true" />
          {{ shown() ? copy.hidePhoto : copy.showPhoto }}
        </button>
        @if (shown() && content()?.image_url) {
          <app-button variant="outline" size="sm" data-enlarge (clicked)="enlarged.set(true)">
            <app-icon slot="icon" name="maximize" [size]="14" />
            {{ viewer.enlarge }}
          </app-button>
        }
      </div>
      @if (shown()) {
        @if (failed()) {
          <p class="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
            {{ viewer.error }}
            <app-button variant="outline" size="sm" (clicked)="read()">{{ retry }}</app-button>
          </p>
        } @else if (content(); as page) {
          @if (page.image_url; as url) {
            <img
              class="max-h-48 w-full rounded-xl border border-border object-contain"
              [src]="url"
              [alt]="alt()"
              (error)="failed.set(true)"
            />
            <app-image-lightbox
              [isOpen]="enlarged()"
              [currentImage]="url"
              [alt]="alt()"
              [showInfo]="false"
              (close)="onShrink()"
            />
          } @else {
            <pre
              class="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background p-2 text-xs text-text-primary"
              tabindex="0"
              role="region"
              [attr.aria-label]="alt()"
              >{{ page.text || viewer.empty }}</pre
            >
          }
        } @else {
          <div
            class="h-32 w-full rounded-xl bg-text-secondary/10 motion-safe:animate-pulse"
            role="status"
            [attr.aria-label]="viewer.loading"
          ></div>
        }
      }
    </div>
  `,
})
export class ImportPagePhotoComponent {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly source = input.required<ImportSourceView>();
  readonly page = input.required<number>();
  readonly reader = input.required<ImportPageReader>();

  readonly copy = IMPORT_REVIEW_COPY.manual;
  readonly viewer = IMPORT_REVIEW_COPY.viewer;
  readonly retry = IMPORT_REVIEW_COPY.retry;
  readonly shown = signal(true);
  readonly enlarged = signal(false);
  readonly failed = signal(false);
  readonly content = signal<ImportPageContent | null>(null);
  private reading: Subscription | null = null;

  readonly alt = computed(() => this.viewer.imageAlt(this.page(), this.source().file_name));
  /** The import is read again after every edit: the same page is not. */
  private readonly key = computed(() => `${this.source().source_id}:${this.page()}`);

  constructor() {
    effect(() => {
      this.key();
      untracked(() => this.read());
    });
    inject(DestroyRef).onDestroy(() => this.reading?.unsubscribe());
  }

  read(): void {
    this.reading?.unsubscribe();
    this.content.set(null);
    this.failed.set(false);
    this.enlarged.set(false);
    this.reading = this.reader()(this.source().source_id, this.page()).subscribe({
      next: (content) => this.content.set(content),
      error: () => this.failed.set(true),
    });
  }

  /** Enlarged, Esc only makes it small again: the form behind stays open. */
  onEscape(event: Event): void {
    if (!this.enlarged()) return;
    event.stopPropagation();
    this.onShrink();
  }

  onShrink(): void {
    this.enlarged.set(false);
    this.host.nativeElement.querySelector<HTMLElement>('[data-enlarge] button')?.focus();
  }
}

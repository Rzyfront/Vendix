import {
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { IconComponent } from '../../../../../../../shared/components';
import { DOWNLOAD_NOTICES, MediaView, downloadMedia } from './message-media.utils';

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.5;
/** A pointer that moves this much is dragging the photo. */
const DRAG_SLOP = 4;

/**
 * QUI-1524 · Photo, video or PDF of the chat in full screen. A native modal
 * `<dialog>`: the browser keeps the focus inside, closes it with Esc and gives
 * the focus back. Its dark backdrop is the same in light and dark mode.
 */
@Component({
  selector: 'app-crm-media-viewer',
  standalone: true,
  imports: [IconComponent],
  host: { '(window:resize)': 'fit()' },
  template: `
    <dialog
      #dialog
      class="m-0 h-full max-h-none w-full max-w-none flex-col bg-black/90 p-0 text-white open:flex"
      data-testid="media-viewer"
      [attr.aria-label]="view().name"
      (close)="closed.emit()"
      (keydown)="onKey($event)"
    >
      <header class="flex shrink-0 items-center gap-1 px-3 py-2">
        <p class="min-w-0 flex-1 truncate text-sm font-semibold" [attr.title]="view().name">
          {{ view().name }}
        </p>
        @if (view().kind === 'image' && !failed()) {
          <button
            type="button"
            [class]="buttonClass"
            aria-label="Alejar"
            data-testid="viewer-zoom-out"
            [disabled]="zoom() <= minZoom"
            (click)="zoomBy(-1)"
          >
            <app-icon name="zoom-out" [size]="20"></app-icon>
          </button>
          <button
            type="button"
            [class]="buttonClass"
            aria-label="Acercar"
            data-testid="viewer-zoom-in"
            [disabled]="zoom() >= maxZoom"
            (click)="zoomBy(1)"
          >
            <app-icon name="zoom-in" [size]="20"></app-icon>
          </button>
        }
        <a
          [class]="buttonClass"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Abrir en una ventana nueva"
          title="Abrir en una ventana nueva"
          data-testid="viewer-open"
          [href]="view().url"
        >
          <app-icon name="external-link" [size]="20"></app-icon>
        </a>
        <button
          type="button"
          [class]="buttonClass"
          aria-label="Descargar"
          title="Descargar"
          data-testid="viewer-download"
          [disabled]="downloading()"
          (click)="download()"
        >
          <app-icon
            [name]="downloading() ? 'loader-2' : 'download'"
            [spin]="downloading()"
            [size]="20"
          ></app-icon>
        </button>
        <button
          type="button"
          [class]="buttonClass"
          aria-label="Cerrar"
          title="Cerrar"
          data-testid="viewer-close"
          (click)="close()"
        >
          <app-icon name="x" [size]="20"></app-icon>
        </button>
      </header>
      @if (notice()) {
        <p class="shrink-0 px-3 pb-2 text-center text-sm" role="status">{{ notice() }}</p>
      }
      <div
        #stage
        class="min-h-0 flex-1 overflow-auto"
        data-testid="viewer-stage"
        (click)="onStageClick($event)"
        (pointerdown)="onDragStart($event)"
        (pointermove)="onDrag($event)"
        (pointerup)="drag = null"
        (pointercancel)="drag = null"
      >
        @if (failed()) {
          <div class="flex h-full items-center justify-center p-4 text-center text-sm" role="alert">
            No se pudo abrir el archivo. Prueba a abrirlo en una ventana nueva o a descargarlo.
          </div>
        } @else {
          @switch (view().kind) {
            @case ('image') {
              <div
                class="flex"
                [class]="baseWidth() === null ? 'h-full w-full' : 'min-h-full w-max min-w-full'"
              >
                <img
                  #photo
                  class="m-auto select-none"
                  draggable="false"
                  data-testid="viewer-image"
                  [class]="
                    baseWidth() === null
                      ? 'max-h-full max-w-full cursor-zoom-in object-contain'
                      : 'max-w-none cursor-grab'
                  "
                  [style.width.px]="photoWidth()"
                  [src]="view().url"
                  [alt]="view().name"
                  (dblclick)="toggleZoom()"
                  (error)="failed.set(true)"
                />
              </div>
            }
            @case ('video') {
              <div class="flex h-full w-full">
                <video
                  class="m-auto max-h-full max-w-full"
                  controls
                  autoplay
                  playsinline
                  data-testid="viewer-video"
                  [attr.poster]="view().poster"
                  [src]="view().url"
                  (error)="failed.set(true)"
                ></video>
              </div>
            }
            @case ('pdf') {
              @if (pdfUrl(); as src) {
                <iframe
                  class="mx-auto block h-full w-full max-w-5xl border-0 bg-surface"
                  referrerpolicy="no-referrer"
                  data-testid="viewer-pdf"
                  [title]="'Vista previa de ' + view().name"
                  [src]="src"
                ></iframe>
              }
            }
          }
        }
      </div>
    </dialog>
  `,
})
export class MediaViewerComponent {
  private readonly sanitizer = inject(DomSanitizer);

  readonly view = input.required<MediaView>();
  readonly closed = output<void>();

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly stage = viewChild.required<ElementRef<HTMLElement>>('stage');
  private readonly photo = viewChild<ElementRef<HTMLImageElement>>('photo');

  protected readonly minZoom = MIN_ZOOM;
  protected readonly maxZoom = MAX_ZOOM;
  protected readonly buttonClass =
    'flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-50';

  /** Signed by our own API for a file of the chat; anything else is not framed. */
  protected readonly pdfUrl = computed<SafeResourceUrl | null>(() => {
    const url = this.view().url;
    return /^https?:\/\//i.test(url) ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  });
  protected readonly failed = linkedSignal<string, boolean>({
    source: () => this.view().url,
    computation: () => false,
  });
  protected readonly zoom = signal(MIN_ZOOM);
  /** Width of the photo fitted to the screen; null while it is fitted. */
  protected readonly baseWidth = signal<number | null>(null);
  protected readonly photoWidth = computed(() => {
    const base = this.baseWidth();
    return base === null ? null : base * this.zoom();
  });
  protected readonly downloading = signal(false);
  protected readonly notice = signal('');

  protected drag: { x: number; y: number; left: number; top: number } | null = null;
  /** The click that ends a drag must not close the viewer. */
  private dragged = false;

  constructor() {
    afterNextRender(() => this.dialog().nativeElement.showModal());
    // An open dialog taken out of the page does not give the focus back.
    inject(DestroyRef).onDestroy(() => this.dialog().nativeElement.close());
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected onStageClick(event: Event): void {
    if (this.dragged) {
      this.dragged = false;
      return;
    }
    if (!(event.target as Element).closest('img, video, [role="alert"]')) this.close();
  }

  protected onKey(event: KeyboardEvent): void {
    if (this.view().kind !== 'image' || event.ctrlKey || event.metaKey) return;
    if (event.key === '+' || event.key === '=') this.zoomBy(1);
    if (event.key === '-') this.zoomBy(-1);
  }

  protected toggleZoom(): void {
    this.zoomTo(this.zoom() > MIN_ZOOM ? MIN_ZOOM : 2);
  }

  protected zoomBy(steps: number): void {
    this.zoomTo(this.zoom() + steps * ZOOM_STEP);
  }

  protected fit(): void {
    this.zoom.set(MIN_ZOOM);
    this.baseWidth.set(null);
  }

  /** Grows the photo itself, so the area scrolls and what was in the middle stays there. */
  private zoomTo(value: number): void {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
    const photo = this.photo()?.nativeElement;
    if (!photo?.clientWidth || next === this.zoom()) return;
    if (next === MIN_ZOOM) {
      this.fit();
      return;
    }
    const stage = this.stage().nativeElement;
    const x = (stage.scrollLeft + stage.clientWidth / 2) / stage.scrollWidth;
    const y = (stage.scrollTop + stage.clientHeight / 2) / stage.scrollHeight;
    if (this.baseWidth() === null) this.baseWidth.set(photo.clientWidth);
    this.zoom.set(next);
    requestAnimationFrame(() => {
      stage.scrollLeft = x * stage.scrollWidth - stage.clientWidth / 2;
      stage.scrollTop = y * stage.scrollHeight - stage.clientHeight / 2;
    });
  }

  /** The mouse drags the enlarged photo; a finger already scrolls it. */
  protected onDragStart(event: PointerEvent): void {
    this.dragged = false;
    if (event.pointerType !== 'mouse' || event.button !== 0 || this.baseWidth() === null) return;
    const stage = this.stage().nativeElement;
    // On a scrollbar the browser is the one that scrolls.
    if (event.target === stage) return;
    this.drag = {
      x: event.clientX,
      y: event.clientY,
      left: stage.scrollLeft,
      top: stage.scrollTop,
    };
  }

  protected onDrag(event: PointerEvent): void {
    if (!this.drag) return;
    if (event.buttons === 0) {
      this.drag = null;
      return;
    }
    const dx = event.clientX - this.drag.x;
    const dy = event.clientY - this.drag.y;
    if (Math.hypot(dx, dy) > DRAG_SLOP) this.dragged = true;
    const stage = this.stage().nativeElement;
    stage.scrollLeft = this.drag.left - dx;
    stage.scrollTop = this.drag.top - dy;
  }

  protected async download(): Promise<void> {
    if (this.downloading()) return;
    this.notice.set('');
    this.downloading.set(true);
    const { url, name } = this.view();
    this.notice.set(DOWNLOAD_NOTICES[await downloadMedia(url, name)]);
    this.downloading.set(false);
  }
}

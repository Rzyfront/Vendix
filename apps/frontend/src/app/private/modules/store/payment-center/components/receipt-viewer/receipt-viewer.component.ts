import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, output, signal } from '@angular/core';
import { DomSanitizer, SafeResourceUrl } from '@angular/platform-browser';
import { IconComponent, ModalComponent } from '../../../../../../shared/components';

const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|heic|heif)$/i;
const PDF_EXTENSION = /\.pdf$/i;
const ZOOM_STEPS = [1, 1.5, 2, 3, 4] as const;

/**
 * Tipo del comprobante: por su `Content-Type` cuando se conoce (QUI-1197, el
 * detalle de la orden lo trae del HEAD de S3) y, si no, por la extensión de
 * su llave firmada.
 */
export function receiptKind(url: string | null | undefined, contentType?: string | null): 'image' | 'pdf' | 'other' {
  const type = (contentType ?? '').toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type === 'application/pdf') return 'pdf';
  const path = (url ?? '').split('?')[0];
  if (IMAGE_EXTENSION.test(path)) return 'image';
  if (PDF_EXTENSION.test(path)) return 'pdf';
  return 'other';
}

/**
 * Comprobante en grande con zoom (ticket 7): acercar y alejar con botones
 * (1x a 4x, con desplazamiento) y pantalla completa. Un PDF se muestra
 * embebido; cualquier otro archivo, con enlace para abrirlo.
 */
@Component({
  selector: 'app-receipt-viewer',
  standalone: true,
  imports: [IconComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @switch (kind()) {
      @case ('image') {
        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-1" role="group" aria-label="Zoom del comprobante">
              <button type="button" class="viewer-btn" (click)="zoomOut()" [disabled]="zoomIndex() === 0" aria-label="Alejar">
                <app-icon name="zoom-out" [size]="16" />
              </button>
              <span class="text-xs font-semibold text-text-secondary w-10 text-center tabular-nums">{{ zoomLabel() }}</span>
              <button type="button" class="viewer-btn" (click)="zoomIn()" [disabled]="zoomIndex() === maxZoomIndex" aria-label="Acercar">
                <app-icon name="zoom-in" [size]="16" />
              </button>
            </div>
            <div class="flex items-center gap-1">
              @if (!embedded()) {
                <button type="button" class="viewer-btn" (click)="fullscreen.set(true)" aria-label="Ver en pantalla completa">
                  <app-icon name="maximize" [size]="16" />
                </button>
                <a class="viewer-btn" [href]="url()" target="_blank" rel="noopener noreferrer" aria-label="Abrir en una pestaña nueva">
                  <app-icon name="external-link" [size]="16" />
                </a>
              }
              @if (downloadUrl(); as download) {
                <a class="viewer-btn" [href]="download" download rel="noopener noreferrer" aria-label="Descargar comprobante" data-testid="receipt-download">
                  <app-icon name="download" [size]="16" />
                </a>
              }
            </div>
          </div>
          @if (imageFailed()) {
            <!-- HEIC y otros formatos que el navegador no pinta (QUI-1197) -->
            <div class="rounded-xl border border-border bg-background p-4 text-center space-y-2">
              <app-icon name="image-off" [size]="24" class="text-text-secondary" />
              @if (retryable()) {
                <p class="text-sm text-text-secondary">No pudimos mostrar la imagen. Reintenta o descárgala para verla.</p>
                <button type="button" class="viewer-btn viewer-btn--text" (click)="retry.emit()" data-testid="receipt-retry">
                  <app-icon name="refresh-cw" [size]="16" /> Reintentar
                </button>
              } @else {
                <p class="text-xs text-text-secondary">Este navegador no puede mostrar la foto (por ejemplo, HEIC de iPhone). Descárgala para verla.</p>
              }
            </div>
          } @else {
            <div class="rounded-xl border border-border bg-background overflow-auto max-h-[70vh]" [class.cursor-zoom-in]="zoomIndex() === 0">
              <img
                [src]="url()"
                [alt]="alt()"
                class="block h-auto max-w-none mx-auto"
                [style.width.%]="fitted() ? null : zoom() * 100"
                [style.max-width.%]="fitted() ? 100 : null"
                [style.max-height.vh]="fitted() ? 65 : null"
                (click)="zoomIndex() === 0 ? zoomIn() : null"
                (error)="imageFailed.set(true)"
              />
            </div>
          }
        </div>

        <app-modal [(isOpen)]="fullscreen" [title]="alt()" size="full">
          <div class="flex items-center justify-center gap-1 mb-2" role="group" aria-label="Zoom del comprobante">
            <button type="button" class="viewer-btn" (click)="zoomOut()" [disabled]="zoomIndex() === 0" aria-label="Alejar">
              <app-icon name="zoom-out" [size]="16" />
            </button>
            <span class="text-xs font-semibold text-text-secondary w-10 text-center tabular-nums">{{ zoomLabel() }}</span>
            <button type="button" class="viewer-btn" (click)="zoomIn()" [disabled]="zoomIndex() === maxZoomIndex" aria-label="Acercar">
              <app-icon name="zoom-in" [size]="16" />
            </button>
          </div>
          <div class="overflow-auto max-h-[80vh] rounded-xl bg-background">
            <img [src]="url()" [alt]="alt()" class="block h-auto max-w-none mx-auto" [style.width.%]="zoom() * 100" />
          </div>
        </app-modal>
      }
      @case ('pdf') {
        <div class="space-y-2">
          <object [attr.data]="pdfUrl()" type="application/pdf" class="w-full h-[70vh] rounded-xl border border-border" [attr.aria-label]="alt()">
            <p class="p-3 text-xs text-text-secondary">Tu navegador no muestra PDF aquí.</p>
          </object>
          <div class="flex flex-wrap items-center gap-3">
            <a class="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline" [href]="url()" target="_blank" rel="noopener noreferrer">
              <app-icon name="external-link" [size]="14" /> Abrir el PDF en una pestaña nueva
            </a>
            @if (downloadUrl(); as download) {
              <a class="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline" [href]="download" download rel="noopener noreferrer" data-testid="receipt-download">
                <app-icon name="download" [size]="14" /> Descargar
              </a>
            }
          </div>
        </div>
      }
      @default {
        <div class="flex flex-wrap items-center gap-3">
          <a class="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline" [href]="url()" target="_blank" rel="noopener noreferrer">
            <app-icon name="external-link" [size]="16" /> Abrir el comprobante
          </a>
          @if (downloadUrl(); as download) {
            <a class="inline-flex items-center gap-1.5 text-sm font-semibold text-primary hover:underline" [href]="download" download rel="noopener noreferrer" data-testid="receipt-download">
              <app-icon name="download" [size]="16" /> Descargar
            </a>
          }
        </div>
      }
    }
  `,
  styles: [
    `
      .viewer-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 2.25rem;
        height: 2.25rem;
        border-radius: 0.75rem;
        border: 1px solid var(--color-border);
        background: var(--color-surface);
        color: var(--color-text-primary);
      }
      .viewer-btn--text {
        width: auto;
        gap: 0.5rem;
        padding: 0 0.75rem;
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
      }
      .viewer-btn:disabled {
        opacity: 0.4;
        cursor: not-allowed;
      }
      .viewer-btn:not(:disabled):hover {
        background: var(--color-surface-hover);
      }
    `,
  ],
})
export class ReceiptViewerComponent {
  readonly url = input.required<string>();
  readonly alt = input('Comprobante de pago');
  /** URL firmada con `Content-Disposition: attachment` (QUI-1197). Sin ella no hay «Descargar». */
  readonly downloadUrl = input<string | null>(null);
  /** `Content-Type` real del archivo, si se conoce; manda sobre la extensión. */
  readonly contentType = input<string | null>(null);

  /** La imagen ya está dentro de un modal: sin pantalla completa ni pestaña nueva. */
  readonly embedded = input(false);
  /** Si la imagen no carga, ofrece «Reintentar» (`retry`) a quien pide el enlace. */
  readonly retryable = input(false);
  readonly retry = output<void>();

  private readonly sanitizer = inject(DomSanitizer);

  readonly maxZoomIndex = ZOOM_STEPS.length - 1;
  /** Dentro de un modal, otra imagen (otra página del PDF) empieza sin zoom. */
  readonly zoomIndex = linkedSignal({
    source: () => (this.embedded() ? this.url() : null),
    computation: () => 0,
  });
  readonly fullscreen = signal(false);
  /** El navegador no pudo pintar la imagen (HEIC fuera de Safari). Vuelve a false con otra URL. */
  readonly imageFailed = linkedSignal({ source: this.url, computation: () => false });
  readonly kind = computed(() => receiptKind(this.url(), this.contentType()));
  readonly zoom = computed(() => ZOOM_STEPS[this.zoomIndex()]);
  /** Dentro de un modal, sin zoom, el documento se ve completo. */
  readonly fitted = computed(() => this.embedded() && this.zoomIndex() === 0);
  readonly zoomLabel = computed(() => `${this.zoom()}x`);
  /**
   * El PDF se embebe solo si la URL firmada es https (la entrega el backend
   * de Vendix con vencimiento corto); cualquier otra cosa no se embebe.
   */
  readonly pdfUrl = computed<SafeResourceUrl | null>(() => {
    const url = this.url();
    return /^https:\/\//i.test(url) ? this.sanitizer.bypassSecurityTrustResourceUrl(url) : null;
  });

  zoomIn(): void {
    this.zoomIndex.update((i) => Math.min(this.maxZoomIndex, i + 1));
  }

  zoomOut(): void {
    this.zoomIndex.update((i) => Math.max(0, i - 1));
  }
}

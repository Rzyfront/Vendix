import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  output,
  untracked,
  viewChild,
} from '@angular/core';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { PAPER_GEOMETRY } from '../../../../../../core/lib/page-geometry';
import { resolvePrintGeometry } from '../../../../../../core/lib/print-geometry';
import type { PrintPreviewMode } from '../../../../../../core/models/print-formats.model';
import {
  PRINT_PREVIEW_ZOOM_MAX,
  PRINT_PREVIEW_ZOOM_MIN,
  PrintFormatsFacade,
} from '../../print-formats/services/print-formats.facade';
const ZOOM_STEP = 10;
const MM_PER_PX = 25.4 / 96;

/**
 * QUI-1199 (S6, D13) · The paper of the print editor. What it paints is the
 * HTML of `POST :formatType/preview`, the same composer the render prints
 * (`preview-render-parity.spec.ts`); this component only frames it:
 *
 * - the paper at its real size (mm), with a millimetre ruler and zoom 25–200 %;
 * - the margins of the print geometry (`resolvePrintGeometry`, the same kernel
 *   as the backend) drawn as guides, and the non printable band of a roll;
 * - «Ver impresión / Ver variables» (dummy vs tokenized render);
 * - a click on a block of the paper selects it for the editor (`data-*-id`).
 */
@Component({
  selector: 'app-print-paper-preview',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="flex flex-col overflow-hidden rounded-2xl border border-border bg-surface"
      data-testid="print-paper-preview"
    >
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-secondary px-3 py-2">
        <div class="flex rounded-xl border border-border bg-surface p-0.5" role="group" aria-label="Qué mostrar en el papel">
          <app-button
            size="sm"
            [variant]="mode() === 'dummy' ? 'primary' : 'ghost'"
            [ariaPressed]="mode() === 'dummy'"
            data-testid="print-preview-mode-dummy"
            (clicked)="setMode('dummy')"
          >
            <app-icon slot="icon" name="eye" [size]="14" />
            Ver impresión
          </app-button>
          <app-button
            size="sm"
            [variant]="mode() === 'tokenized' ? 'primary' : 'ghost'"
            [ariaPressed]="mode() === 'tokenized'"
            data-testid="print-preview-mode-tokenized"
            (clicked)="setMode('tokenized')"
          >
            <app-icon slot="icon" name="code" [size]="14" />
            Ver variables
          </app-button>
        </div>

        <div class="flex items-center gap-1" role="group" aria-label="Zoom">
          <app-button
            size="sm"
            variant="ghost"
            ariaLabel="Reducir zoom"
            [disabled]="zoom() <= zoomMin"
            data-testid="print-preview-zoom-out"
            (clicked)="setZoom(zoom() - zoomStep)"
          >
            <app-icon slot="icon" name="minus" [size]="14" />
          </app-button>
          <input
            type="range"
            class="w-24 accent-primary"
            [min]="zoomMin"
            [max]="zoomMax"
            [step]="zoomSliderStep"
            [value]="zoom()"
            aria-label="Zoom de la vista previa"
            data-testid="print-preview-zoom"
            (input)="onZoomInput($event)"
          />
          <app-button
            size="sm"
            variant="ghost"
            ariaLabel="Aumentar zoom"
            [disabled]="zoom() >= zoomMax"
            data-testid="print-preview-zoom-in"
            (clicked)="setZoom(zoom() + zoomStep)"
          >
            <app-icon slot="icon" name="plus" [size]="14" />
          </app-button>
          <button
            type="button"
            class="rounded-xl px-3 py-1 text-xs font-semibold text-text-primary hover:bg-surface"
            title="Volver al 100 %"
            [attr.aria-label]="'Zoom al ' + zoom() + ' %. Volver al 100 %'"
            data-testid="print-preview-zoom-reset"
            (click)="setZoom(100)"
          >
            {{ zoom() }} %
          </button>
        </div>
      </div>

      @if (facade.previewConfigError(); as configError) {
        <div
          class="mx-3 mt-3 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-text-primary"
          role="alert"
          data-testid="print-preview-config-error"
        >
          <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-warning" />
          <span>{{ configError }} La vista previa muestra el último estado válido.</span>
        </div>
      }

      @if (facade.previewError(); as previewError) {
        <div
          class="mx-3 mt-3 flex flex-wrap items-start gap-2 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-xs text-text-primary"
          role="alert"
          data-testid="print-preview-error"
        >
          <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-error" />
          <span class="min-w-0 flex-1">
            No pudimos actualizar la vista previa: {{ previewError }}
            @if (facade.printableHtml()) {
              El papel muestra la última versión que sí se generó, no tus cambios.
            }
          </span>
          <app-button size="sm" variant="outline" data-testid="print-preview-retry" (clicked)="retryPreview()">
            <app-icon slot="icon" name="refresh-cw" [size]="14" />
            Reintentar
          </app-button>
        </div>
      }

      <div
        class="relative max-h-[calc(100vh-14rem)] min-h-[420px] overflow-auto bg-surface-secondary p-4 md:p-6"
        data-testid="print-preview-viewport"
        #viewport
        (click)="onViewportClick($event)"
      >
        <div
          class="paper-frame mx-auto"
          [style.width.mm]="paperWidthMm()"
          [style.zoom]="zoom() / 100"
        >
          <!-- Ruler: one tick per millimetre, a number every centimetre. -->
          <div class="ruler" aria-hidden="true" [style.width.mm]="paperWidthMm()">
            @for (cm of rulerCentimetres(); track cm) {
              <span class="ruler-label" [style.left.mm]="cm * 10">{{ cm }}</span>
            }
          </div>

          <div
            class="paper"
            [class.is-roll]="geometry().is_roll"
            [style.min-height.mm]="geometry().is_roll ? 0 : paperHeightMm()"
            [style.padding-top.mm]="geometry().margins.top"
            [style.padding-bottom.mm]="geometry().margins.bottom"
          >
            @if (nonPrintableBandMm() > 0) {
              <div class="nonprintable left" aria-hidden="true" [style.width.mm]="nonPrintableBandMm()"></div>
              <div class="nonprintable right" aria-hidden="true" [style.width.mm]="nonPrintableBandMm()"></div>
            }
            <div class="margin-guide" aria-hidden="true" data-testid="print-preview-margins"
              [style.top.mm]="geometry().margins.top"
              [style.bottom.mm]="geometry().margins.bottom"
              [style.left.mm]="geometry().margins.left"
              [style.right.mm]="geometry().margins.right"
            ></div>

            @if (facade.safePreviewHtml(); as html) {
              <iframe
                title="Vista previa del documento"
                class="block w-full border-0 bg-white"
                [style.min-height.px]="geometry().is_roll ? 120 : null"
                [srcdoc]="html"
                sandbox="allow-same-origin"
                data-testid="print-preview-iframe"
                (load)="onIframeLoad($event)"
              ></iframe>
            } @else if (!facade.isPreviewLoading() && !facade.isPreviewScheduled() && (facade.previewError() || facade.previewConfigError())) {
              <div
                class="flex min-h-[240px] flex-col items-center justify-center gap-2 p-6 text-center"
                data-testid="print-preview-empty"
              >
                <app-icon name="file-search" [size]="24" class="text-text-secondary" />
                <span class="text-xs text-text-secondary">Todavía no hay una vista previa que mostrar.</span>
              </div>
            } @else {
              <div class="flex min-h-[240px] flex-col items-center justify-center gap-2 p-6 text-center" role="status">
                <span class="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent"></span>
                <span class="text-xs text-text-secondary">Generando la vista previa…</span>
              </div>
            }
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-text-secondary">
        <div class="flex flex-wrap items-center gap-3">
          <span data-testid="print-preview-paper">{{ paperLabel() }}</span>
          <span class="inline-flex items-center gap-1.5">
            <span class="legend-margin" aria-hidden="true"></span>
            Márgenes
          </span>
          @if (nonPrintableBandMm() > 0) {
            <span class="inline-flex items-center gap-1.5">
              <span class="legend-nonprintable" aria-hidden="true"></span>
              No imprimible ({{ nonPrintableBandMm() }} mm por lado)
            </span>
          }
        </div>
        <span aria-live="polite">
          @if (facade.isPreviewLoading()) {
            Actualizando…
          } @else {
            Haz clic en un bloque del papel para editarlo.
          }
        </span>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .ruler {
        position: relative;
        height: 18px;
        margin-bottom: 4px;
        background-image:
          repeating-linear-gradient(to right, var(--color-text-secondary) 0 1px, transparent 1px 10mm),
          repeating-linear-gradient(
            to right,
            color-mix(in srgb, var(--color-text-secondary) 50%, transparent) 0 1px,
            transparent 1px 1mm
          );
        background-size:
          100% 10px,
          100% 5px;
        background-position:
          left bottom,
          left bottom;
        background-repeat: no-repeat;
      }
      .ruler-label {
        position: absolute;
        top: 0;
        transform: translateX(2px);
        font-size: 9px;
        line-height: 1;
        color: var(--color-text-secondary);
      }
      /* El papel se queda blanco: su letra también es la de un fondo claro. */
      .paper .text-text-secondary {
        color: var(--dark-on-fill, var(--color-text-secondary));
      }
      .paper {
        position: relative;
        background: #fff;
        box-shadow: var(--shadow-xl);
        border: 1px solid var(--color-border);
      }
      .paper.is-roll {
        border-top: 3px solid var(--color-border);
        border-bottom: 3px dashed var(--color-text-muted);
      }
      .margin-guide {
        position: absolute;
        pointer-events: none;
        z-index: 2;
        border: 1px dashed rgba(var(--color-primary-rgb), 0.55);
      }
      .nonprintable {
        position: absolute;
        top: 0;
        bottom: 0;
        z-index: 1;
        pointer-events: none;
        background: repeating-linear-gradient(
          135deg,
          color-mix(in srgb, var(--color-text-secondary) 22%, transparent) 0,
          color-mix(in srgb, var(--color-text-secondary) 22%, transparent) 3px,
          color-mix(in srgb, var(--color-text-secondary) 10%, transparent) 3px,
          color-mix(in srgb, var(--color-text-secondary) 10%, transparent) 6px
        );
      }
      .nonprintable.left {
        left: 0;
      }
      .nonprintable.right {
        right: 0;
      }
      .legend-margin {
        display: inline-block;
        width: 12px;
        height: 12px;
        border: 1px dashed rgba(var(--color-primary-rgb), 0.8);
      }
      .legend-nonprintable {
        display: inline-block;
        width: 12px;
        height: 12px;
        border: 1px solid var(--color-text-muted);
        background: repeating-linear-gradient(
          135deg,
          color-mix(in srgb, var(--color-text-secondary) 45%, transparent) 0,
          color-mix(in srgb, var(--color-text-secondary) 45%, transparent) 2px,
          transparent 2px,
          transparent 4px
        );
      }
    `,
  ],
})
export class PrintPaperPreviewComponent {
  protected readonly facade = inject(PrintFormatsFacade);

  /** A block of the paper was clicked (the editor opens its properties). */
  readonly blockSelected = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly viewport = viewChild<ElementRef<HTMLElement>>('viewport');
  /** `openToken` the zoom was last fitted for: once per editor that opens. */
  private fittedToken = 0;

  constructor() {
    const destroyRef = inject(DestroyRef);
    // A paper wider than its column (letter or half-letter on a phone) opens
    // zoomed out to fit it, instead of at 100 % with a horizontal scroll.
    effect(() => {
      this.facade.openToken();
      untracked(() => this.fitZoomToColumn());
    });
    afterNextRender(() => {
      this.fitZoomToColumn();
      const element = this.viewport()?.nativeElement;
      if (!element || typeof ResizeObserver === 'undefined') return;
      // The column has no width while its tab is hidden (phone): fit when it gets one.
      const observer = new ResizeObserver(() => this.fitZoomToColumn());
      observer.observe(element);
      destroyRef.onDestroy(() => observer.disconnect());
    });
  }

  /** Fits the paper to the width of the column once for each editor opened; never zooms in past 100 %. */
  private fitZoomToColumn(): void {
    const token = this.facade.openToken();
    if (token === 0 || token === this.fittedToken || !this.facade.draftDefinition()) return;
    const element = this.viewport()?.nativeElement;
    if (!element) return;
    const style = getComputedStyle(element);
    const available = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    if (!(available > 0)) return;
    this.fittedToken = token;
    const paperPx = this.paperWidthMm() / MM_PER_PX + 2;
    this.facade.setZoom(Math.min(100, Math.floor((available / paperPx) * 100)));
  }

  protected readonly zoomMin = PRINT_PREVIEW_ZOOM_MIN;
  protected readonly zoomMax = PRINT_PREVIEW_ZOOM_MAX;
  protected readonly zoomStep = ZOOM_STEP;
  /** The slider moves in fives so it reaches both ends (25 % and 200 %). */
  protected readonly zoomSliderStep = 5;

  protected readonly zoom = computed(() => this.facade.zoomLevel());
  protected readonly mode = computed(() => this.facade.previewMode());

  protected readonly geometry = computed(() => resolvePrintGeometry(this.facade.draftDefinition()?.paper));

  protected readonly paperWidthMm = computed(() => this.geometry().paper_width_mm);

  protected readonly paperHeightMm = computed(() => {
    const paper = this.facade.draftDefinition()?.paper;
    if (!paper || paper.is_roll) return 0;
    const known = PAPER_GEOMETRY[paper.format as keyof typeof PAPER_GEOMETRY];
    const width = known?.width_mm ?? paper.width_mm;
    const height = known?.height_mm ?? paper.height_mm ?? width;
    return paper.orientation === 'landscape' ? width : height;
  });

  protected readonly rulerCentimetres = computed(() =>
    Array.from({ length: Math.floor(this.paperWidthMm() / 10) + 1 }, (_, cm) => cm),
  );

  /**
   * Width (mm) of each non printable band of a roll = (paper − printable) / 2.
   * Uses `printable_width_mm` of the preview answer when it belongs to the
   * paper of the draft; otherwise the kernel over the draft.
   */
  protected readonly nonPrintableBandMm = computed(() => {
    const geometry = this.geometry();
    if (!geometry.is_roll) return 0;
    const fromPreview = this.facade.previewPrintableWidthMm();
    const previewMatchesDraft =
      this.facade.previewIsRoll() && this.facade.previewWidthMm() === geometry.paper_width_mm;
    const printable = fromPreview !== null && previewMatchesDraft ? fromPreview : geometry.printable_width_mm;
    return Math.max(0, Math.round(((geometry.paper_width_mm - printable) / 2) * 100) / 100);
  });

  protected readonly paperLabel = computed(() => {
    const geometry = this.geometry();
    const kind = geometry.is_roll ? 'Rollo' : 'Hoja';
    return `${kind} de ${geometry.paper_width_mm} mm · imprimible ${geometry.printable_width_mm} mm`;
  });

  protected setMode(mode: PrintPreviewMode): void {
    if (mode !== this.mode()) this.facade.setPreviewMode(mode);
  }

  protected retryPreview(): void {
    void this.facade.refreshPreview(undefined, true);
  }

  protected setZoom(level: number): void {
    this.facade.setZoom(level);
  }

  protected onZoomInput(event: Event): void {
    this.setZoom(Number((event.target as HTMLInputElement).value));
  }

  protected onViewportClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.facade.selectElement(null);
  }

  /** QUI-1442: the real pixels of the logo, to tell when it would print blurry. */
  private readLogo(doc: Document): void {
    const image = doc.querySelector<HTMLImageElement>('.store-logo img');
    if (!image?.naturalWidth) return;
    const path = image.src.split('?')[0];
    this.facade.previewLogo.set({
      width_px: image.naturalWidth,
      height_px: image.naturalHeight,
      own: !path.endsWith('/vlogomono.png'),
      vector: path.toLowerCase().endsWith('.svg'),
    });
  }

  /**
   * Grows the iframe to its content (a sheet at least to the page height) and
   * bridges clicks on `data-element-id` / `data-section-id` / `data-column-id`
   * to the editor selection. Same-origin sandbox, no scripts in the document.
   */
  protected onIframeLoad(event: Event): void {
    const iframe = event.target as HTMLIFrameElement;
    const doc = iframe.contentDocument;
    if (!doc?.documentElement) return;

    // The iframe is reused for every render: the root's scrollHeight
    // is never under the iframe's own height, so measuring it as it is would
    // only ever grow the roll. Collapse it first; the content sets the height.
    iframe.style.height = '0px';
    const contentHeight = doc.documentElement.scrollHeight;
    const geometry = this.geometry();
    const sheetContentHeight = geometry.is_roll
      ? 0
      : (this.paperHeightMm() - geometry.margins.top - geometry.margins.bottom) / MM_PER_PX;
    const height = Math.max(contentHeight, sheetContentHeight);
    if (height > 0) iframe.style.height = `${Math.ceil(height)}px`;

    this.readLogo(doc);

    // The iframe does not inherit the app's CSS variables: the hover outline
    // takes the brand's primary color from the host.
    const primary = getComputedStyle(this.host.nativeElement).getPropertyValue('--color-primary').trim() || 'currentColor';
    const style = doc.createElement('style');
    style.textContent = `
      [data-element-id], [data-section-id], [data-column-id] { cursor: pointer; transition: outline 0.15s ease; }
      [data-element-id]:hover, [data-section-id]:hover, [data-column-id]:hover {
        outline: 1.5px dashed ${primary}; outline-offset: 2px;
      }
    `;
    doc.head.appendChild(style);

    doc.body.addEventListener('click', (click: MouseEvent) => {
      let target = click.target as HTMLElement | null;
      let elementId: string | undefined;
      let sectionId: string | undefined;
      let columnId: string | undefined;
      while (target && target !== doc.body) {
        columnId ??= target.getAttribute('data-column-id') ?? undefined;
        elementId ??= target.getAttribute('data-element-id') ?? undefined;
        sectionId ??= target.getAttribute('data-section-id') ?? undefined;
        target = target.parentElement;
      }
      click.preventDefault();
      if (columnId || elementId || sectionId) {
        click.stopPropagation();
        this.facade.selectElement({ elementId, sectionId, columnId });
        this.blockSelected.emit();
      } else {
        this.facade.selectElement(null);
      }
    });
  }
}

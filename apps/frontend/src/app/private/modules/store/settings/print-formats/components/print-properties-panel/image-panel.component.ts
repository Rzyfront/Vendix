import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  PrintFormatDefinition,
  PrintFormatType,
  PrintImageAlign,
  PrintImageBlock,
  PrintImageSource,
  PrintSectionDefinition,
  PrintWatermarkPosition,
} from '../../../../../../../core/models/print-formats.model';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { resolvePrintGeometry } from '../../../../../../../core/lib/print-geometry';
import {
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  PRINT_IMAGE_ACCEPT,
  PRINT_IMAGE_ALT_MAX_LENGTH,
  PRINT_IMAGE_DEFAULT_WIDTH_MM,
  PRINT_IMAGE_FILE_RULE_MESSAGE,
  PRINT_IMAGE_MAX_OPACITY,
  PRINT_IMAGE_MAX_WIDTH_MM,
  PRINT_IMAGE_MIN_OPACITY,
  PRINT_IMAGE_MIN_WIDTH_MM,
  PRINT_IMAGE_SECTION_TYPE,
  PRINT_WATERMARK_DEFAULT_OPACITY,
  PRINT_WATERMARK_MAX_OPACITY,
  isFiscalPrintFormat,
  fiscalMisplacedImageSectionIds,
  renumberPrintSections,
} from '../../../../../../../core/lib/print-image';
import { PrintImageItem, PrintImagesService } from '../../services/print-images.service';
import { PrintImageLibraryModalComponent } from '../print-image-library-modal/print-image-library-modal.component';

/** Formats whose stored PDF is drawn by pdfkit with the print design (D26). */
const PDFKIT_DESIGN_FORMATS: ReadonlySet<PrintFormatType> = new Set<PrintFormatType>([
  'fiscal_electronic_invoice',
  'fiscal_credit_note',
  'dispatch_note',
]);

interface WatermarkCell {
  value: PrintWatermarkPosition | null;
  label: string;
}

/** 3×3 grid of the watermark: the middle row only has the centre. */
const WATERMARK_GRID: readonly WatermarkCell[] = [
  { value: 'top_left', label: 'Arriba a la izquierda' },
  { value: 'top', label: 'Arriba' },
  { value: 'top_right', label: 'Arriba a la derecha' },
  { value: null, label: '' },
  { value: 'center', label: 'Centro' },
  { value: null, label: '' },
  { value: 'bottom_left', label: 'Abajo a la izquierda' },
  { value: 'bottom', label: 'Abajo' },
  { value: 'bottom_right', label: 'Abajo a la derecha' },
];

/**
 * QUI-1200 (S3, S5, S7) · Properties of one «Imagen» block.
 *
 * Origin (store gallery or store logo), width in mm keeping the proportion,
 * alignment, opacity, watermark mode with its position, alternative text and
 * deletion. The ranges are the ones the backend accepts on save and prints
 * with (`core/lib/print-image.ts`), so what is chosen here is what prints.
 * Like the other subpanels it never mutates `definition`: it emits a new one.
 */
@Component({
  selector: 'app-print-image-panel',
  standalone: true,
  imports: [IconComponent, ToggleComponent, ConfirmationModalComponent, PrintImageLibraryModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="space-y-4 rounded-2xl border border-border bg-surface p-3" data-testid="print-image-panel">
      @if (section(); as s) {
        <div class="flex items-center justify-between border-b border-border pb-2">
          <div>
            <h4 class="text-xs font-bold uppercase tracking-wider text-text-secondary">Imagen</h4>
            <span class="text-xs text-text-tertiary">
              {{ isWatermark() ? 'Contramarca detrás del contenido' : 'Imagen en el documento' }}
            </span>
          </div>
          <app-icon [name]="isWatermark() ? 'layers' : 'image'" [size]="16" class="text-primary"></app-icon>
        </div>

        <!-- Name of the block (editor only) -->
        <div>
          <label for="print-image-title" class="mb-1 block text-xs font-medium text-text-secondary">
            Nombre del bloque <span class="text-text-tertiary">(no se imprime)</span>
          </label>
          <input
            id="print-image-title"
            type="text"
            maxlength="80"
            [value]="s.title"
            (change)="updateTitle($any($event.target))"
            class="h-10 w-full rounded-xl border border-border bg-surface-secondary px-2.5 text-xs text-text-primary focus:border-primary focus:outline-none"
          />
        </div>

        <!-- Origin -->
        <div>
          <span id="print-image-source-label" class="mb-1 block text-xs font-medium text-text-secondary">Origen</span>
          <div class="grid grid-cols-2 gap-1 rounded-xl border border-border bg-surface-secondary p-0.5" role="group" aria-labelledby="print-image-source-label">
            @for (option of sourceOptions; track option.value) {
              <button
                type="button"
                class="flex h-10 items-center justify-center gap-1.5 rounded-md text-xs font-medium transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                [class]="source() === option.value ? 'bg-primary/10 text-primary-on-tint' : 'text-text-secondary hover:bg-surface-hover'"
                [attr.aria-pressed]="source() === option.value"
                [disabled]="option.value === 'media' && !galleryAllowed()"
                [attr.data-testid]="'print-image-source-' + option.value"
                (click)="setSource(option.value)"
              >
                <app-icon [name]="option.icon" [size]="14"></app-icon>
                {{ option.label }}
              </button>
            }
          </div>
        </div>

        @if (!galleryAllowed()) {
          <div class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary p-2.5" data-testid="print-image-org-template-note">
            <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-primary"></app-icon>
            <p class="text-xs leading-relaxed text-text-secondary">
              Esta plantilla es de la organización y la usan todas sus tiendas: solo puede llevar el logo de cada tienda.
              Para usar una imagen de la galería, guárdala como plantilla de la tienda.
            </p>
          </div>
        }

        @if (source() === 'store_logo') {
          <div class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary p-2.5" data-testid="print-image-store-logo-note">
            <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-primary"></app-icon>
            <p class="text-xs leading-relaxed text-text-secondary">
              Se imprime el logo configurado en los ajustes de tu tienda. Si la tienda no tiene logo, el bloque no imprime nada.
            </p>
          </div>
        } @else {
          <!-- Chosen image -->
          <div class="space-y-2">
            <div class="flex items-center gap-3 rounded-xl border border-border bg-surface-secondary p-2" data-testid="print-image-current">
              <div class="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-surface">
                @if (current(); as item) {
                  @if (item.thumb_url || item.url) {
                    <img [src]="item.thumb_url || item.url" [alt]="item.alt ?? ''" class="max-h-full max-w-full object-contain" />
                  } @else {
                    <app-icon name="image" [size]="20" class="text-text-tertiary"></app-icon>
                  }
                } @else if (mediaId()) {
                  <app-icon name="image" [size]="20" class="text-text-tertiary"></app-icon>
                } @else {
                  <app-icon name="image-plus" [size]="20" class="text-text-tertiary"></app-icon>
                }
              </div>
              <div class="min-w-0 flex-1 text-xs">
                @if (mediaId()) {
                  <p class="truncate font-semibold text-text-primary">
                    {{ current()?.alt || 'Imagen de la galería' }}
                  </p>
                  @if (current(); as item) {
                    @if (item.width && item.height) {
                      <p class="text-xs text-text-tertiary">{{ item.width }} × {{ item.height }} px</p>
                    }
                  }
                } @else {
                  <p class="font-semibold text-text-primary">Sin imagen</p>
                  <p class="text-xs text-text-tertiary">Elige o sube una imagen: hasta entonces el bloque no imprime nada.</p>
                }
              </div>
              @if (mediaId()) {
                <button
                  type="button"
                  class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer"
                  aria-label="Quitar la imagen del bloque"
                  title="Quitar la imagen del bloque"
                  data-testid="print-image-clear"
                  (click)="clearImage()"
                >
                  <app-icon name="x" [size]="14"></app-icon>
                </button>
              }
            </div>

            <div class="grid grid-cols-2 gap-2">
              <button
                type="button"
                class="inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border border-border bg-surface px-2 text-xs font-medium text-text-primary hover:bg-surface-hover cursor-pointer"
                data-testid="print-image-open-library"
                (click)="libraryOpen.set(true)"
              >
                <app-icon name="images" [size]="14"></app-icon>
                {{ mediaId() ? 'Cambiar' : 'Elegir de la galería' }}
              </button>
              <label
                class="inline-flex h-10 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-border bg-surface px-2 text-xs font-medium text-text-primary hover:bg-surface-hover focus-within:ring-2 focus-within:ring-primary/20"
                [class.pointer-events-none]="uploading()"
                [class.opacity-60]="uploading()"
              >
                <input
                  type="file"
                  class="sr-only"
                  [accept]="accept"
                  [disabled]="uploading()"
                  (change)="onFile($event)"
                  data-testid="print-image-upload-input"
                />
                <app-icon name="upload" [size]="14"></app-icon>
                {{ uploading() ? 'Subiendo…' : 'Subir imagen' }}
              </label>
            </div>
            <p class="text-xs text-text-tertiary">{{ fileRule }}</p>
            @if (uploading()) {
              <div class="h-1 w-full overflow-hidden rounded-full bg-surface-secondary" role="progressbar" aria-label="Subiendo imagen">
                <div class="h-full w-full animate-pulse rounded-full bg-primary"></div>
              </div>
            }
            @if (uploadError(); as message) {
              <p class="flex items-start gap-1.5 text-xs text-error" role="alert" data-testid="print-image-upload-error">
                <app-icon name="alert-circle" [size]="12" class="mt-0.5 shrink-0"></app-icon>
                {{ message }}
              </p>
            }
          </div>
        }

        <!-- Watermark switch -->
        <div class="rounded-xl border border-border bg-surface-secondary p-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <span class="block text-xs font-semibold text-text-primary">Contramarca</span>
              <span class="block text-xs text-text-tertiary">Va detrás del texto, tenue, sin ocupar espacio.</span>
            </div>
            <app-toggle
              [checked]="isWatermark()"
              [disabled]="watermarkTaken()"
              ariaLabel="Usar esta imagen como contramarca"
              data-testid="print-image-watermark-toggle"
              (toggled)="setWatermark($event)"
            />
          </div>
          @if (watermarkTaken()) {
            <p class="mt-1.5 text-xs text-text-secondary" data-testid="print-image-watermark-taken">
              Este formato ya tiene una contramarca. Solo se permite una.
            </p>
          }
        </div>

        @if (isWatermark()) {
          <!-- Watermark position -->
          <div>
            <span id="print-image-position-label" class="mb-1 block text-xs font-medium text-text-secondary">Posición</span>
            <div class="flex items-start gap-3">
              <div class="grid w-32 shrink-0 grid-cols-3 gap-1" role="group" aria-labelledby="print-image-position-label">
                @for (cell of watermarkGrid; track $index) {
                  @if (cell.value; as value) {
                    <button
                      type="button"
                      class="flex h-10 items-center justify-center rounded-md border transition cursor-pointer"
                      [class]="position() === value ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-border bg-surface text-text-tertiary hover:bg-surface-hover'"
                      [attr.aria-pressed]="position() === value"
                      [attr.aria-label]="cell.label"
                      [title]="cell.label"
                      [attr.data-testid]="'print-image-position-' + value"
                      (click)="setPosition(value)"
                    >
                      <span class="h-2 w-2 rounded-full bg-current"></span>
                    </button>
                  } @else {
                    <span aria-hidden="true"></span>
                  }
                }
              </div>
              <button
                type="button"
                class="inline-flex h-10 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition cursor-pointer"
                [class]="position() === 'custom' ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-border bg-surface text-text-secondary hover:bg-surface-hover'"
                [attr.aria-pressed]="position() === 'custom'"
                data-testid="print-image-position-custom"
                (click)="setPosition('custom')"
              >
                <app-icon name="move" [size]="14"></app-icon>
                Personalizada
              </button>
            </div>
            @if (position() === 'custom') {
              <div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div class="mb-1 flex items-center justify-between">
                    <label for="print-image-x" class="text-xs font-medium text-text-secondary">Horizontal</label>
                    <span class="font-mono text-xs text-text-tertiary">{{ xPct() }} %</span>
                  </div>
                  <input id="print-image-x" type="range" min="0" max="100" step="1" [value]="xPct()"
                    (input)="setCustom('watermark_x_pct', $any($event.target).value)"
                    [attr.aria-valuetext]="xPct() + ' por ciento desde la izquierda'"
                    data-testid="print-image-x"
                    class="h-10 w-full cursor-pointer accent-primary" />
                </div>
                <div>
                  <div class="mb-1 flex items-center justify-between">
                    <label for="print-image-y" class="text-xs font-medium text-text-secondary">Vertical</label>
                    <span class="font-mono text-xs text-text-tertiary">{{ yPct() }} %</span>
                  </div>
                  <input id="print-image-y" type="range" min="0" max="100" step="1" [value]="yPct()"
                    (input)="setCustom('watermark_y_pct', $any($event.target).value)"
                    [attr.aria-valuetext]="yPct() + ' por ciento desde arriba'"
                    data-testid="print-image-y"
                    class="h-10 w-full cursor-pointer accent-primary" />
                </div>
              </div>
            }
            <p class="mt-2 text-xs text-text-secondary" data-testid="print-image-watermark-note">
              @if (isRoll()) {
                En rollo la contramarca cubre todo el tiquete y se imprime en escala de grises.
              } @else {
                En hoja la contramarca se repite en cada página impresa; la vista previa la muestra sobre la primera.
              }
            </p>
          </div>
        } @else {
          <!-- Alignment -->
          <div>
            <span id="print-image-align-label" class="mb-1 block text-xs font-medium text-text-secondary">Alineación</span>
            <div class="grid grid-cols-4 gap-1" role="group" aria-labelledby="print-image-align-label">
              @for (option of alignOptions; track option.value) {
                <button
                  type="button"
                  class="flex h-10 flex-col items-center justify-center gap-0.5 rounded-md border text-xs font-medium transition cursor-pointer"
                  [class]="align() === option.value ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-border bg-surface text-text-secondary hover:bg-surface-hover'"
                  [attr.aria-pressed]="align() === option.value"
                  [attr.aria-label]="option.ariaLabel"
                  [title]="option.ariaLabel"
                  [attr.data-testid]="'print-image-align-' + option.value"
                  (click)="setAlign(option.value)"
                >
                  <app-icon [name]="option.icon" [size]="14"></app-icon>
                  {{ option.label }}
                </button>
              }
            </div>
          </div>
        }

        <!-- Width -->
        <div>
          <div class="mb-1 flex items-center justify-between">
            <label for="print-image-width" class="text-xs font-medium text-text-secondary">Ancho (mm)</label>
            <span class="font-mono text-xs font-bold text-primary" data-testid="print-image-width-value">
              {{ isFullWidth() ? 'Ancho completo' : widthMm() + ' mm' }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <input
              id="print-image-width"
              type="range"
              step="1"
              [min]="minWidth"
              [max]="maxWidth()"
              [value]="widthMm()"
              [disabled]="isFullWidth()"
              [attr.aria-valuetext]="widthMm() + ' milímetros'"
              (input)="setWidth($any($event.target).value)"
              data-testid="print-image-width-range"
              class="h-10 flex-1 cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50"
            />
            <input
              type="number"
              step="1"
              [min]="minWidth"
              [max]="maxWidth()"
              [value]="widthMm()"
              [disabled]="isFullWidth()"
              aria-label="Ancho en milímetros"
              (change)="setWidth($any($event.target).value)"
              data-testid="print-image-width-number"
              class="h-10 w-20 rounded-xl border border-border bg-surface-secondary px-2 text-xs text-text-primary focus:border-primary focus:outline-none disabled:opacity-50"
            />
          </div>
          <p class="mt-1 text-xs text-text-tertiary" data-testid="print-image-width-note">
            @if (isFullWidth()) {
              Ocupa todo el ancho imprimible del papel ({{ paperMaxMm() }} mm). La altura sigue la proporción de la imagen.
            } @else {
              Se conserva la proporción. En este papel imprime como máximo a {{ paperMaxMm() }} mm.
            }
          </p>
        </div>

        <!-- Opacity -->
        <div>
          <div class="mb-1 flex items-center justify-between">
            <label for="print-image-opacity" class="flex items-center gap-1 text-xs font-medium text-text-secondary">
              <app-icon name="droplet" [size]="12"></app-icon>
              Opacidad
            </label>
            <span class="font-mono text-xs text-text-tertiary" data-testid="print-image-opacity-value">{{ opacity() }} %</span>
          </div>
          <input
            id="print-image-opacity"
            type="range"
            step="1"
            [min]="minOpacity"
            [max]="maxOpacity()"
            [value]="opacity()"
            [attr.aria-valuetext]="opacity() + ' por ciento'"
            (input)="setOpacity($any($event.target).value)"
            data-testid="print-image-opacity-range"
            class="h-10 w-full cursor-pointer accent-primary"
          />
          <div class="flex justify-between font-mono text-xs text-text-tertiary">
            <span>{{ minOpacity }} %</span>
            <span>{{ maxOpacity() }} %</span>
          </div>
        </div>

        @if (pdfMovesImages() && !isWatermark()) {
          <p class="flex items-start gap-1.5 text-xs text-text-secondary" data-testid="print-image-pdf-order-note">
            <app-icon name="file-text" [size]="12" class="mt-0.5 shrink-0 text-text-tertiary"></app-icon>
            @if (isFiscal()) {
              En el PDF de este documento las imágenes de arriba van bajo el encabezado.
            } @else {
              En el PDF de este documento las imágenes de arriba van bajo el encabezado y las del medio, al final.
            }
          </p>
        }

        @if (isFiscal()) {
          <div class="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/5 p-2.5" data-testid="print-image-fiscal-note">
            <app-icon name="shield-check" [size]="14" class="mt-0.5 shrink-0 text-warning"></app-icon>
            <p class="text-xs leading-relaxed text-text-secondary">
              @if (isWatermark()) {
                Documento fiscal: la contramarca va como máximo al {{ fiscalWatermarkMax }} % y el CUFE, el QR y los datos obligatorios quedan sobre fondo blanco.
              } @else if (misplacedInFiscal()) {
                <span class="font-medium text-error" role="alert" data-testid="print-image-misplaced">Esta imagen está entre los datos fiscales: no se imprime y no podrás guardar hasta moverla antes o después de ellos desde la pestaña Bloques.</span>
              } @else {
                Documento fiscal: la imagen va antes de los datos fiscales o después de ellos, nunca en medio. Ordénala desde la pestaña Bloques.
              }
            </p>
          </div>
        }

        <!-- Alternative text -->
        <div>
          <label for="print-image-alt" class="mb-1 block text-xs font-medium text-text-secondary">Texto alternativo</label>
          <input
            id="print-image-alt"
            type="text"
            [attr.maxlength]="altMax"
            [value]="image().alt ?? ''"
            placeholder="Ej.: Firma del representante legal"
            (change)="setAlt($any($event.target).value)"
            data-testid="print-image-alt"
            class="h-10 w-full rounded-xl border border-border bg-surface-secondary px-2.5 text-xs text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
          />
          <p class="mt-1 text-xs text-text-tertiary">Describe la imagen para lectores de pantalla.</p>
        </div>

        <button
          type="button"
          class="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-error/25 bg-error/10 text-xs font-medium text-error transition hover:bg-error/15 cursor-pointer"
          data-testid="print-image-remove-block"
          (click)="confirmingRemove.set(true)"
        >
          <app-icon name="trash-2" [size]="14"></app-icon>
          Eliminar bloque
        </button>
      } @else {
        <p class="text-xs text-text-tertiary">Bloque no encontrado.</p>
      }
    </section>

    <app-print-image-library-modal
      [open]="libraryOpen()"
      [selectedId]="mediaId()"
      (closed)="libraryOpen.set(false)"
      (picked)="pick($event)"
    />

    <app-confirmation-modal
      [isOpen]="confirmingRemove()"
      (isOpenChange)="confirmingRemove.set($event)"
      title="Eliminar bloque de imagen"
      message="El bloque sale de este formato. La imagen sigue en la galería de la tienda."
      confirmText="Eliminar"
      confirmVariant="danger"
      (confirm)="removeBlock()"
    />
  `,
  host: { class: 'block' },
})
export class PrintImagePanelComponent {
  private readonly images = inject(PrintImagesService);
  private readonly destroyRef = inject(DestroyRef);

  readonly definition = input.required<PrintFormatDefinition>();
  readonly sectionId = input.required<string>();
  readonly formatType = input<PrintFormatType | null>(null);
  /** QUI-1200 (D8): `false` in an organization template, which only takes the store logo. */
  readonly galleryAllowed = input(true);
  readonly definitionChanged = output<PrintFormatDefinition>();
  /** The block was deleted: the parent drops the selection. */
  readonly removed = output<void>();

  readonly accept = PRINT_IMAGE_ACCEPT;
  readonly fileRule = PRINT_IMAGE_FILE_RULE_MESSAGE;
  readonly minWidth = PRINT_IMAGE_MIN_WIDTH_MM;
  readonly minOpacity = PRINT_IMAGE_MIN_OPACITY;
  readonly altMax = PRINT_IMAGE_ALT_MAX_LENGTH;
  readonly fiscalWatermarkMax = PRINT_FISCAL_WATERMARK_MAX_OPACITY;
  readonly watermarkGrid = WATERMARK_GRID;

  readonly sourceOptions: ReadonlyArray<{ value: PrintImageSource; label: string; icon: string }> = [
    { value: 'media', label: 'Galería', icon: 'images' },
    { value: 'store_logo', label: 'Logo de la tienda', icon: 'store' },
  ];

  readonly alignOptions: ReadonlyArray<{ value: PrintImageAlign; label: string; ariaLabel: string; icon: string }> = [
    { value: 'left', label: 'Izq', ariaLabel: 'Alinear a la izquierda', icon: 'align-left' },
    { value: 'center', label: 'Centro', ariaLabel: 'Centrar', icon: 'align-center' },
    { value: 'right', label: 'Der', ariaLabel: 'Alinear a la derecha', icon: 'align-right' },
    { value: 'full', label: 'Ancho', ariaLabel: 'Ocupar todo el ancho', icon: 'maximize' },
  ];

  readonly libraryOpen = signal(false);
  readonly uploading = signal(false);
  readonly uploadError = signal<string | null>(null);
  protected readonly confirmingRemove = signal(false);

  constructor() {
    this.images.warmUp();
  }

  readonly section = computed<PrintSectionDefinition | undefined>(() =>
    this.definition().sections.find((s) => s.id === this.sectionId()),
  );

  readonly image = computed<PrintImageBlock>(() => this.section()?.image ?? {});

  /**
   * A new block has no origin yet: the panel starts on the gallery, or on the
   * store logo in an organization template (D8).
   */
  readonly source = computed<PrintImageSource>(
    () => this.image().source ?? (this.galleryAllowed() ? 'media' : 'store_logo'),
  );
  readonly mediaId = computed<number | null>(() =>
    this.image().source === 'media' && typeof this.image().media_id === 'number' ? this.image().media_id! : null,
  );
  readonly current = computed<PrintImageItem | null>(() => this.images.known(this.mediaId()));

  readonly isWatermark = computed(() => this.image().mode === 'watermark');
  readonly isFiscal = computed(() => isFiscalPrintFormat(this.formatType()));

  /** QUI-1200 (D10, r2 H2) — this inline image sits between the mandatory fiscal data. */
  readonly misplacedInFiscal = computed(
    () => this.isFiscal() && fiscalMisplacedImageSectionIds(this.definition()).includes(this.sectionId()),
  );
  readonly isRoll = computed(() => !!this.definition().paper?.is_roll);

  /**
   * The pdfkit PDF of these documents keeps its legal layout (D11, D26): an
   * image ordered above the header goes under it, one in the middle of the
   * body goes to the end. The panel says so (the preview follows the order).
   */
  readonly pdfMovesImages = computed(() => PDFKIT_DESIGN_FORMATS.has(this.formatType() as PrintFormatType));

  /** Another enabled or disabled block of the format is already the watermark (D5). */
  readonly watermarkTaken = computed(
    () =>
      !this.isWatermark() &&
      this.definition().sections.some(
        (s) => s.id !== this.sectionId() && s.type === PRINT_IMAGE_SECTION_TYPE && s.image?.mode === 'watermark',
      ),
  );

  readonly align = computed<PrintImageAlign>(() => this.image().align ?? 'center');
  readonly isFullWidth = computed(() => !this.isWatermark() && this.align() === 'full');
  readonly position = computed<PrintWatermarkPosition>(() => this.image().watermark_position ?? 'center');
  readonly xPct = computed(() => this.image().watermark_x_pct ?? 50);
  readonly yPct = computed(() => this.image().watermark_y_pct ?? 50);

  /** Printable width of the paper: the composer never prints the image wider. */
  readonly paperMaxMm = computed(() =>
    Math.max(PRINT_IMAGE_MIN_WIDTH_MM, Math.floor(resolvePrintGeometry(this.definition().paper).content_width_mm)),
  );
  readonly maxWidth = computed(() => Math.min(PRINT_IMAGE_MAX_WIDTH_MM, this.paperMaxMm()));

  /** Width as printed: the stored one clamped to the paper (default 40 mm). */
  readonly widthMm = computed(() => {
    const raw = this.image().width_mm ?? PRINT_IMAGE_DEFAULT_WIDTH_MM;
    return Math.max(PRINT_IMAGE_MIN_WIDTH_MM, Math.min(this.maxWidth(), Math.round(raw)));
  });

  readonly maxOpacity = computed(() => {
    if (!this.isWatermark()) return PRINT_IMAGE_MAX_OPACITY;
    return this.isFiscal() ? PRINT_FISCAL_WATERMARK_MAX_OPACITY : PRINT_WATERMARK_MAX_OPACITY;
  });

  /** Opacity as printed (inline default 100 %, watermark default 10 %). */
  readonly opacity = computed(() => {
    const fallback = this.isWatermark() ? PRINT_WATERMARK_DEFAULT_OPACITY : PRINT_IMAGE_MAX_OPACITY;
    const raw = this.image().opacity ?? fallback;
    return Math.max(PRINT_IMAGE_MIN_OPACITY, Math.min(this.maxOpacity(), Math.round(raw)));
  });

  /** An empty name is not saved: the field shows the current one again. */
  updateTitle(field: HTMLInputElement): void {
    const title = field.value.trim();
    if (!title) {
      field.value = this.section()?.title ?? '';
      return;
    }
    this.patchSection({ title });
  }

  setSource(source: PrintImageSource): void {
    if (source === this.image().source) return;
    // The logo of the store needs no gallery reference.
    const { media_id: _media, ...rest } = this.image();
    this.patchImage({ ...rest, source }, true);
  }

  pick(item: PrintImageItem): void {
    this.uploadError.set(null);
    const alt = this.image().alt ?? item.alt ?? undefined;
    this.patchImage({ ...this.image(), source: 'media', media_id: item.id, ...(alt ? { alt } : {}) }, true);
  }

  clearImage(): void {
    const { media_id: _media, ...rest } = this.image();
    this.patchImage({ ...rest, source: 'media' }, true);
  }

  onFile(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    target.value = '';
    if (!file || this.uploading()) return;
    this.uploadError.set(null);
    this.uploading.set(true);
    this.images
      .uploadChecked(file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (item) => {
          this.uploading.set(false);
          this.pick(item);
        },
        error: (error: Error) => {
          this.uploading.set(false);
          this.uploadError.set(error.message);
        },
      });
  }

  /**
   * Turning the watermark on starts centred at 10 % and drops the inline
   * alignment (a watermark is placed by its position; a leftover «Ancho»
   * would ignore the width control). Off goes back to a full-opacity inline
   * image.
   */
  setWatermark(on: boolean): void {
    if (on === this.isWatermark()) return;
    const {
      mode: _mode,
      align: _align,
      opacity: _opacity,
      watermark_position: _position,
      watermark_x_pct: _x,
      watermark_y_pct: _y,
      ...rest
    } = this.image();
    if (on) {
      if (this.watermarkTaken()) return;
      this.patchImage({ ...rest, mode: 'watermark', watermark_position: 'center', opacity: PRINT_WATERMARK_DEFAULT_OPACITY }, true);
    } else {
      this.patchImage({ ...rest, mode: 'inline' }, true);
    }
  }

  setPosition(position: PrintWatermarkPosition): void {
    if (position === 'custom') {
      this.patchImage({ watermark_position: 'custom', watermark_x_pct: this.xPct(), watermark_y_pct: this.yPct() });
      return;
    }
    const { watermark_x_pct: _x, watermark_y_pct: _y, ...rest } = this.image();
    this.patchImage({ ...rest, watermark_position: position }, true);
  }

  setCustom(key: 'watermark_x_pct' | 'watermark_y_pct', value: string | number): void {
    const pct = Math.max(0, Math.min(100, Math.round(Number(value))));
    if (!Number.isFinite(pct)) return;
    this.patchImage({ [key]: pct });
  }

  setAlign(align: PrintImageAlign): void {
    this.patchImage({ align });
  }

  setWidth(value: string | number): void {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed)) return;
    this.patchImage({ width_mm: Math.max(PRINT_IMAGE_MIN_WIDTH_MM, Math.min(this.maxWidth(), parsed)) });
  }

  setOpacity(value: string | number): void {
    const parsed = Math.round(Number(value));
    if (!Number.isFinite(parsed)) return;
    this.patchImage({ opacity: Math.max(PRINT_IMAGE_MIN_OPACITY, Math.min(this.maxOpacity(), parsed)) });
  }

  setAlt(value: string): void {
    const alt = value.trim().slice(0, PRINT_IMAGE_ALT_MAX_LENGTH);
    const { alt: _alt, ...rest } = this.image();
    this.patchImage(alt ? { ...rest, alt } : rest, true);
  }

  /**
   * Deletes the block and closes its panel. An «Imagen» block is never part
   * of a factory base; if a store format inherits one from its template, the
   * save brings it back hidden (`completeOmittedBaseBlocks` of the backend),
   * so deleting is safe in a format and in a template.
   */
  removeBlock(): void {
    const id = this.sectionId();
    const sections = renumberPrintSections(this.definition().sections.filter((s) => s.id !== id));
    this.definitionChanged.emit({ ...this.definition(), sections });
    this.removed.emit();
  }

  /** `replace`: the patch is the whole new block (to drop keys); otherwise merged. */
  private patchImage(patch: PrintImageBlock, replace = false): void {
    const image: PrintImageBlock = replace ? patch : { ...this.image(), ...patch };
    this.patchSection({ image });
  }

  private patchSection(patch: Partial<PrintSectionDefinition>): void {
    const id = this.sectionId();
    this.definitionChanged.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  }
}

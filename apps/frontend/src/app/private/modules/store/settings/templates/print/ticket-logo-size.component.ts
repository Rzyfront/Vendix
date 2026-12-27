import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { PrintFormatDefinition, PrintLogoBlock } from '../../../../../../core/models/print-formats.model';
import { resolvePrintGeometry } from '../../../../../../core/lib/print-geometry';
import {
  PRINT_LOGO_LEGACY_MAX_MM,
  PRINT_LOGO_MAX_SIZE_MM,
  PRINT_LOGO_MIN_SIZE_MM,
  isTicketLogo,
  ticketLogoPresets,
  type TicketLogoPreset,
  type TicketLogoSizeChoice,
} from '../../../../../../core/lib/print-logo-size';
import type { PrintPreviewLogo } from '../../print-formats/services/print-formats.facade';

const MM_PER_INCH = 25.4;
/** The coarsest thermal head we print on: with fewer pixels per inch the logo blurs on every printer. */
const MIN_LOGO_DPI = 180;
/** Common head (203 dpi): what a sharp logo needs. */
const SHARP_LOGO_DPI = 203;
/** Longest side Vendix keeps of a store logo (`ImageContext.STORE_LOGO` in the API): never ask for more. */
const STORED_LOGO_MAX_PX = 640;

const PRESETS: ReadonlyArray<{ id: TicketLogoPreset; label: string }> = [
  { id: 'small', label: 'Pequeño' },
  { id: 'medium', label: 'Mediano' },
  { id: 'large', label: 'Grande' },
];

/** Whether this draft prints the store logo as a ticket, so its size can be picked here. */
export function offersTicketLogoSize(formatType: string | null, definition: PrintFormatDefinition | null): boolean {
  if (!definition || !isTicketLogo(formatType, definition.paper) || definition.custom_template?.trim()) return false;
  return (definition.sections ?? []).some(
    (section) =>
      (section.type === 'header' || section.type === 'fiscal_header') &&
      section.enabled !== false &&
      !(section.fields ?? []).some((field) => field.id === 'f_logo' && field.enabled === false),
  );
}

/**
 * QUI-1442 · The logo size of a ticket, on the first screen of its editor:
 * Pequeño, Mediano, Grande or a size in millimetres. The paper next to it is
 * the preview. Presentational: the page owns the draft and the save.
 */
@Component({
  selector: 'app-ticket-logo-size',
  standalone: true,
  imports: [ButtonComponent, IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="rounded-2xl border border-border bg-surface p-3 md:p-4"
      aria-labelledby="ticket-logo-size-title"
      data-testid="ticket-logo-size"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 id="ticket-logo-size-title" class="flex items-center gap-2 text-sm font-semibold text-text-primary">
          <app-icon name="image" [size]="16" class="text-primary" />
          Tamaño del logo
        </h3>
        @if (hasLogo() && canApplyToAll()) {
          <app-button
            size="sm"
            variant="outline"
            data-testid="ticket-logo-apply-all"
            [disabled]="busy() || isFullWidth()"
            (clicked)="applyToAll.emit(choice())"
          >
            Aplicar a todos mis tickets
          </app-button>
        }
      </div>

      @if (hasLogo()) {
        <div class="mt-3 flex flex-wrap items-end gap-3">
          <div class="grid min-w-[240px] flex-1 grid-cols-3 gap-2" role="group" aria-labelledby="ticket-logo-size-title">
            @for (preset of presets; track preset.id) {
              <button
                type="button"
                class="flex h-11 flex-col items-center justify-center rounded-xl border text-sm font-medium transition"
                [class]="
                  selected() === preset.id
                    ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                    : 'border-border bg-surface text-text-secondary hover:bg-surface-hover'
                "
                [attr.aria-pressed]="selected() === preset.id"
                [attr.data-testid]="'ticket-logo-' + preset.id"
                (click)="setSize(sizes()[preset.id])"
              >
                {{ preset.label }}
              </button>
            }
          </div>
          <label class="flex items-center gap-2 text-sm text-text-secondary">
            A la medida
            <input
              type="number"
              inputmode="numeric"
              step="1"
              class="h-11 w-20 rounded-xl border border-border bg-surface-secondary px-2.5 text-sm text-text-primary focus:border-primary focus:outline-none"
              data-testid="ticket-logo-mm"
              [min]="minSize"
              [max]="maxSize()"
              [value]="isFullWidth() ? '' : sizeMm()"
              (change)="onMeasure($event)"
            />
            mm
          </label>
        </div>

        <p class="mt-2 text-xs text-text-secondary" data-testid="ticket-logo-hint">
          @if (isFullWidth()) {
            Hoy ocupa todo el ancho del ticket. Elige un tamaño para cambiarlo.
          } @else {
            Es la medida del lado más largo del logo en el papel.
          }
        </p>

        @if (neededPx(); as needed) {
          <div
            class="mt-2 flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-text-primary"
            role="status"
            data-testid="ticket-logo-blurry"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
            <p class="min-w-0 flex-1">
              @if (canUploadSharper()) {
                Tu logo es una imagen pequeña y a este tamaño se verá borroso. Sube uno de al menos {{ needed }} píxeles
                en su lado más largo, o elige un tamaño menor.
                @if (!logo().url) {
                  <a [routerLink]="brandRoute" class="font-medium text-primary underline">Cambiar mi logo</a>
                }
              } @else {
                A este tamaño tu logo se verá borroso. Elige un tamaño menor.
              }
            </p>
          </div>
        }
      } @else {
        <p class="mt-2 text-sm text-text-secondary" data-testid="ticket-logo-missing">
          Tu tienda aún no tiene logo y en el ticket sale el de Vendix.
          <a [routerLink]="brandRoute" class="font-medium text-primary underline">Subir mi logo</a>
        </p>
      }
    </section>
  `,
})
export class TicketLogoSizeComponent {
  readonly definition = input.required<PrintFormatDefinition>();
  /** The logo the paper shows; null while it loads. */
  readonly previewLogo = input<PrintPreviewLogo | null>(null);
  readonly canApplyToAll = input(false);
  readonly busy = input(false);

  readonly definitionChanged = output<PrintFormatDefinition>();
  readonly applyToAll = output<TicketLogoSizeChoice>();

  protected readonly presets = PRESETS;
  protected readonly minSize = PRINT_LOGO_MIN_SIZE_MM;
  protected readonly brandRoute = '/admin/settings/general/marca';

  protected readonly logo = computed<PrintLogoBlock>(() => this.definition().logo ?? {});
  protected readonly hasLogo = computed(() => !!this.logo().url || this.previewLogo()?.own !== false);
  protected readonly sizes = computed(() => ticketLogoPresets(this.definition().paper));
  protected readonly maxSize = computed(() =>
    Math.min(PRINT_LOGO_MAX_SIZE_MM, Math.floor(resolvePrintGeometry(this.definition().paper).content_width_mm)),
  );
  protected readonly isFullWidth = computed(() => this.logo().position === 'full');

  /** The size it prints at today. A size saved before QUI-1200 never printed over 17 mm. */
  protected readonly sizeMm = computed(() => {
    const { size_mm, sizing } = this.logo();
    if (typeof size_mm !== 'number') return this.sizes().medium;
    return sizing ? this.clamp(size_mm) : Math.min(size_mm, PRINT_LOGO_LEGACY_MAX_MM);
  });

  protected readonly selected = computed<TicketLogoPreset | null>(() => {
    if (this.isFullWidth()) return null;
    return PRESETS.find(({ id }) => this.sizes()[id] === this.sizeMm())?.id ?? null;
  });

  protected readonly choice = computed<TicketLogoSizeChoice>(() => {
    const preset = this.selected();
    return preset ? { preset } : { size_mm: this.sizeMm() };
  });

  /** Pixels a sharp logo needs on its longest side, or 0 when the current one is enough. */
  protected readonly neededPx = computed(() => {
    const image = this.previewLogo();
    if (!image || image.vector) return 0;
    const sizeMm = this.isFullWidth() ? this.maxSize() : this.sizeMm();
    // `fit` measures the longest side; the other modes, the width.
    const widthOnly = this.isFullWidth() || this.logo().sizing === 'exact';
    const pixels = widthOnly ? image.width_px : Math.max(image.width_px, image.height_px);
    const inches = sizeMm / MM_PER_INCH;
    if (pixels / inches >= MIN_LOGO_DPI) return 0;
    const longest = Math.max(image.width_px, image.height_px) / pixels;
    return Math.ceil((inches * SHARP_LOGO_DPI * longest) / 10) * 10;
  });

  /** Whether a better store logo would fix it: a tall one across the whole paper needs more than Vendix keeps. */
  protected readonly canUploadSharper = computed(() => !!this.logo().url || this.neededPx() <= STORED_LOGO_MAX_PX);

  protected onMeasure(event: Event): void {
    const field = event.target as HTMLInputElement;
    const value = Math.round(Number(field.value));
    if (field.value.trim() && Number.isFinite(value)) this.setSize(value);
    // Out of range or empty: the field goes back to what prints.
    field.value = this.isFullWidth() ? '' : String(this.sizeMm());
  }

  protected setSize(value: number): void {
    const { position, ...logo } = this.logo();
    this.definitionChanged.emit({
      ...this.definition(),
      logo: {
        ...logo,
        // «Ancho» wins over the size: picking one takes the logo back to the centre.
        ...(position && { position: position === 'full' ? 'center' : position }),
        size_mm: this.clamp(value),
        sizing: 'fit',
      },
    });
  }

  private clamp(value: number): number {
    return Math.max(PRINT_LOGO_MIN_SIZE_MM, Math.min(this.maxSize(), value));
  }
}

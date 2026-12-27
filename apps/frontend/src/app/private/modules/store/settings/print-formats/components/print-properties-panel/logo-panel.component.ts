import { Component, computed, input, output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  PrintFormatDefinition,
  PrintLogoBlock,
} from '../../../../../../../core/models/print-formats.model';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { resolvePrintGeometry } from '../../../../../../../core/lib/print-geometry';
import {
  PRINT_LOGO_LEGACY_MAX_MM,
  PRINT_LOGO_MAX_SIZE_MM,
  PRINT_LOGO_MIN_SIZE_MM,
  defaultLogoSizeMm,
  hasChosenLogoSize,
  isTicketLogo,
} from '../../../../../../../core/lib/print-logo-size';

@Component({
  selector: 'app-print-logo-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent],
  template: `
    <section class="space-y-4 rounded-2xl border border-border bg-surface p-3" data-testid="print-logo-panel">
      <div class="flex items-center justify-between border-b border-border pb-2">
        <div>
          <h4 class="text-xs font-bold uppercase tracking-wider text-text-secondary">Logo del documento</h4>
          <span class="text-xs text-text-tertiary">Encabezado gráfico del documento</span>
        </div>
        <app-icon name="image" [size]="16" class="text-primary"></app-icon>
      </div>

      <!-- Store logo -->
      <div class="flex items-start gap-2 rounded-xl border border-border bg-surface-secondary/40 p-2.5">
        <app-icon name="store" [size]="14" class="mt-0.5 shrink-0 text-primary"></app-icon>
        <div class="space-y-0.5">
          <span class="block text-xs font-semibold text-text-primary">Logo de la tienda</span>
          <p class="text-xs leading-relaxed text-text-secondary">
            El documento imprime el logo configurado en los ajustes de tu tienda. Puedes reemplazarlo aquí con una URL específica.
          </p>
        </div>
      </div>

      <!-- Custom URL Override -->
      <div>
        <label for="print-logo-url" class="mb-1 block text-xs font-medium text-text-secondary">
          URL personalizada <span class="text-text-tertiary">(opcional)</span>
        </label>
        <input
          id="print-logo-url"
          type="text"
          [ngModel]="logo().url ?? ''"
          (ngModelChange)="updateUrl($event)"
          placeholder="Vacío = logo de la tienda"
          class="h-10 w-full rounded-xl border border-border bg-surface-secondary px-2.5 text-xs text-text-primary placeholder:text-text-tertiary focus:border-primary focus:outline-none"
        />
      </div>

      <!-- Position -->
      <div>
        <span id="print-logo-align-label" class="mb-1 block text-xs font-medium text-text-secondary">Alineación</span>
        <div class="grid grid-cols-4 gap-1" role="group" aria-labelledby="print-logo-align-label">
          @for (p of positions; track p.value) {
            <button
              type="button"
              (click)="updatePosition(p.value)"
              [attr.aria-pressed]="position() === p.value"
              [attr.aria-label]="p.ariaLabel"
              [title]="p.ariaLabel"
              [class]="position() === p.value ? 'border-primary/25 bg-primary/10 text-primary-on-tint' : 'border-border bg-surface text-text-secondary hover:bg-surface-hover'"
              class="flex h-10 flex-col items-center justify-center gap-0.5 rounded-md border text-xs font-medium transition cursor-pointer"
            >
              <app-icon [name]="p.icon" [size]="14"></app-icon>
              <span>{{ p.label }}</span>
            </button>
          }
        </div>
      </div>

      <!-- Size mm (QUI-1200 D1/D2: ancho impreso real) -->
      <div>
        <div class="mb-1 flex items-center justify-between">
          <label for="print-logo-size" class="text-xs font-medium text-text-secondary">Tamaño (ancho en mm)</label>
          <span class="font-mono text-xs font-bold text-primary" data-testid="logo-size-value">
            {{ isFullWidth() ? 'Ancho completo' : sizeMm() + ' mm' }}
          </span>
        </div>
        <input
          id="print-logo-size"
          type="range"
          [min]="minSize"
          [max]="maxSize"
          step="1"
          [ngModel]="sizeMm()"
          (ngModelChange)="updateSize($event)"
          [disabled]="isFullWidth()"
          [attr.aria-valuetext]="sizeMm() + ' milímetros'"
          data-testid="logo-size-range"
          class="h-10 w-full cursor-pointer accent-primary disabled:cursor-not-allowed disabled:opacity-50"
        />
        <div class="flex justify-between font-mono text-xs text-text-tertiary">
          <span>{{ minSize }} mm</span>
          <span>{{ defaultSize() }} mm (predeterminado)</span>
          <span>{{ maxSize }} mm</span>
        </div>
        @if (isFullWidth() && isLegacySizing()) {
          <div
            class="mt-2 flex items-start gap-2 rounded-xl border border-border bg-surface-secondary/40 p-2.5"
            data-testid="logo-legacy-full-note"
          >
            <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-primary"></app-icon>
            <p class="text-xs leading-relaxed text-text-secondary">
              Este logo usa el modo anterior: imprime a su tamaño original, sin pasar del ancho del papel.
              Pulsa «Ancho» para que ocupe todo el ancho imprimible.
            </p>
          </div>
        } @else if (isFullWidth()) {
          <p class="mt-1.5 text-xs leading-relaxed text-text-secondary" data-testid="logo-full-width-note">
            Con «Ancho» el logo ocupa todo el ancho imprimible del papel.
          </p>
        } @else if (paperMaxMm() < maxSize) {
          <p class="mt-1.5 text-xs leading-relaxed text-text-secondary" data-testid="logo-paper-max-note">
            En este papel el logo imprime como máximo a {{ paperMaxMm() }} mm de ancho.
          </p>
        }
        @if (isLegacySizing() && !isFullWidth()) {
          <div
            class="mt-2 flex items-start gap-2 rounded-xl border border-border bg-surface-secondary/40 p-2.5"
            data-testid="logo-legacy-sizing-note"
          >
            <app-icon name="info" [size]="14" class="mt-0.5 shrink-0 text-primary"></app-icon>
            <p class="text-xs leading-relaxed text-text-secondary">
              Este logo usa el tamaño anterior (máximo {{ legacyMaxMm }} mm). Al cambiarlo pasará a imprimirse al tamaño exacto.
            </p>
          </div>
        }
      </div>

      <!-- Opacity -->
      <div>
        <div class="mb-1 flex items-center justify-between">
          <label for="print-logo-opacity" class="text-xs font-medium text-text-secondary">Opacidad de impresión</label>
          <span class="font-mono text-xs font-bold text-primary">{{ logo().opacity ?? 100 }} %</span>
        </div>
        <input
          id="print-logo-opacity"
          type="range"
          min="10"
          max="100"
          step="5"
          [ngModel]="logo().opacity ?? 100"
          (ngModelChange)="updateOpacity($event)"
          [attr.aria-valuetext]="(logo().opacity ?? 100) + ' por ciento'"
          class="h-10 w-full cursor-pointer accent-primary"
        />
      </div>

      <!-- Clear override -->
      @if (logo().url) {
        <button
          type="button"
          (click)="clearCustomUrl()"
          class="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-surface-secondary px-3 text-xs font-medium text-text-secondary transition hover:bg-error/10 hover:text-error cursor-pointer"
        >
          <app-icon name="rotate-ccw" [size]="12"></app-icon>
          Restablecer al logo de la tienda
        </button>
      }
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
})
export class PrintLogoPanelComponent {
  readonly definition = input.required<PrintFormatDefinition>();
  readonly formatType = input<string | null>(null);
  readonly definitionChanged = output<PrintFormatDefinition>();

  readonly positions: Array<{ value: 'left' | 'center' | 'right' | 'full'; label: string; ariaLabel: string; icon: string }> = [
    { value: 'left', label: 'Izq', ariaLabel: 'Logo a la izquierda', icon: 'align-left' },
    { value: 'center', label: 'Centro', ariaLabel: 'Logo centrado', icon: 'align-center' },
    { value: 'right', label: 'Der', ariaLabel: 'Logo a la derecha', icon: 'align-right' },
    { value: 'full', label: 'Ancho', ariaLabel: 'Logo a todo el ancho', icon: 'maximize' },
  ];

  /**
   * Alignment the logo prints with: without `position` the composer centres it
   * on a roll and left-aligns it on a sheet (r2 N8), so the editor marks that.
   */
  readonly position = computed<'left' | 'center' | 'right' | 'full'>(
    () => this.logo().position ?? (this.definition().paper?.is_roll ? 'center' : 'left'),
  );

  readonly minSize = PRINT_LOGO_MIN_SIZE_MM;
  readonly maxSize = PRINT_LOGO_MAX_SIZE_MM;
  readonly legacyMaxMm = PRINT_LOGO_LEGACY_MAX_MM;

  readonly logo = computed<PrintLogoBlock>(() => {
    return this.definition().logo ?? {};
  });

  /** QUI-1442: en un ticket el logo tiene su propio defecto y tope de alto. */
  private readonly isTicket = computed(() => isTicketLogo(this.formatType(), this.definition().paper));

  readonly defaultSize = computed(() => defaultLogoSizeMm(this.formatType(), this.definition().paper));

  /**
   * Valor efectivo: el mismo con el que imprime el compositor (el defecto del
   * papel si no se eligió, y en tamaño exacto acotado a 5..80 mm aunque lo guardado diga hasta 100).
   */
  readonly sizeMm = computed(() => {
    const size = this.logo().size_mm;
    if (typeof size !== 'number') return this.defaultSize();
    return this.logo().sizing ? Math.max(this.minSize, Math.min(this.maxSize, size)) : size;
  });

  readonly isFullWidth = computed(() => this.logo().position === 'full');

  /**
   * Sin `sizing` el logo imprime en el modo anterior (QUI-1200 D1), salvo en un
   * ticket sin tamaño elegido, que imprime el defecto de los tickets.
   */
  readonly isLegacySizing = computed(
    () => !this.logo().sizing && !(this.isTicket() && !hasChosenLogoSize(this.logo())),
  );

  /** Ancho de contenido del papel: el compositor nunca imprime el logo más ancho. */
  readonly paperMaxMm = computed(() =>
    Math.floor(resolvePrintGeometry(this.definition().paper).content_width_mm),
  );

  emit(next: PrintFormatDefinition): void {
    this.definitionChanged.emit(next);
  }

  withLogo(patch: Partial<PrintLogoBlock>): void {
    const next: PrintLogoBlock = { ...this.logo(), ...patch };
    this.emit({ ...this.definition(), logo: next });
  }

  updateUrl(url: string): void {
    this.withLogo({ url: url.trim() || undefined });
  }

  /**
   * «Ancho» is an explicit choice of the whole printable width, which only
   * the exact mode prints (the previous mode keeps the file's natural size),
   * so choosing it, again included, moves the logo to `sizing: 'exact'`.
   */
  updatePosition(position: 'left' | 'center' | 'right' | 'full'): void {
    this.withLogo(position === 'full' ? { position, sizing: 'exact' } : { position });
  }

  /** Mover el control pasa el logo a su medida real (QUI-1200 D1). */
  updateSize(value: number): void {
    const size_mm = Math.max(
      PRINT_LOGO_MIN_SIZE_MM,
      Math.min(PRINT_LOGO_MAX_SIZE_MM, Math.round(Number(value) || this.defaultSize())),
    );
    const sizing = this.isTicket() && this.logo().sizing !== 'exact' ? 'fit' : 'exact';
    this.withLogo({ size_mm, sizing });
  }

  updateOpacity(value: number): void {
    const opacity = Math.max(10, Math.min(100, Math.round(Number(value) || 100)));
    this.withLogo({ opacity });
  }

  clearCustomUrl(): void {
    this.withLogo({ url: undefined });
  }
}
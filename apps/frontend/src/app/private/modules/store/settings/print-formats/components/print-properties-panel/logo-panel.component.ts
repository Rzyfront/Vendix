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
  PRINT_LOGO_DEFAULT_SIZE_MM,
  PRINT_LOGO_LEGACY_MAX_MM,
  PRINT_LOGO_MAX_SIZE_MM,
  PRINT_LOGO_MIN_SIZE_MM,
} from '../../../../../../../core/lib/print-logo-size';

@Component({
  selector: 'app-print-logo-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent],
  template: `
    <section class="vendix-subpanel space-y-3">
      <div class="flex items-center justify-between pb-2 border-b border-border">
        <div>
          <h4 class="text-xs font-bold uppercase tracking-wider text-text-secondary">
            Logo del Documento
          </h4>
          <span class="text-[10px] text-text-tertiary">
            Personaliza el encabezado gráfico
          </span>
        </div>
        <span class="text-[10px] px-1.5 py-0.5 rounded bg-primary-500/10 text-primary-500 font-mono">
          Header
        </span>
      </div>

      <!-- Store Logo Detection Banner -->
      <div class="p-2.5 rounded-lg bg-surface-secondary border border-border flex items-start gap-2.5">
        <app-icon name="image" [size]="16" class="text-primary-500 shrink-0 mt-0.5"></app-icon>
        <div class="text-xs space-y-1">
          <span class="font-semibold text-text-primary block">Logo de la Tienda</span>
          <p class="text-[11px] text-text-secondary leading-relaxed">
            Por defecto, el documento imprime automáticamente el logo configurado en los ajustes de tu tienda. Puedes sobreescribirlo aquí con una URL específica si lo deseas.
          </p>
        </div>
      </div>

      <!-- Custom URL Override -->
      <div>
        <label class="block text-[11px] font-medium text-text-secondary mb-1">
          URL Personalizada (Opcional)
        </label>
        <input
          type="text"
          [ngModel]="logo().url ?? ''"
          (ngModelChange)="updateUrl($event)"
          placeholder="Dejar vacío para usar el logo de la tienda"
          class="w-full px-2.5 py-1.5 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none placeholder:text-text-tertiary"
        />
      </div>

      <!-- Position -->
      <div>
        <label class="block text-[11px] font-medium text-text-secondary mb-1">
          Alineación del Logo
        </label>
        <div class="grid grid-cols-4 gap-1">
          @for (p of positions; track p.value) {
            <button
              type="button"
              (click)="updatePosition(p.value)"
              [attr.aria-pressed]="(logo().position || 'left') === p.value"
              [class.bg-primary-500]="(logo().position || 'left') === p.value"
              [class.text-white]="(logo().position || 'left') === p.value"
              [class.bg-surface-secondary]="(logo().position || 'left') !== p.value"
              [class.text-text-secondary]="(logo().position || 'left') !== p.value"
              class="py-1.5 text-xs font-medium rounded border border-border hover:bg-surface-hover transition flex items-center justify-center gap-1 cursor-pointer"
            >
              <app-icon [name]="p.icon" [size]="12"></app-icon>
              <span>{{ p.label }}</span>
            </button>
          }
        </div>
      </div>

      <!-- Size mm (QUI-1200 D1/D2: ancho impreso real) -->
      <div>
        <div class="flex items-center justify-between mb-1">
          <label for="print-logo-size" class="block text-[11px] font-medium text-text-secondary">
            Tamaño (ancho en mm)
          </label>
          <span class="text-[10px] font-mono text-primary-500 font-bold" data-testid="logo-size-value">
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
          class="w-full accent-primary-500 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
        />
        <div class="flex justify-between text-[9px] text-text-tertiary font-mono">
          <span>{{ minSize }} mm</span>
          <span>{{ defaultSize }} mm (predeterminado)</span>
          <span>{{ maxSize }} mm</span>
        </div>
        @if (isFullWidth() && isLegacySizing()) {
          <div
            class="mt-2 p-2 rounded-lg bg-surface-secondary border border-border flex items-start gap-2"
            data-testid="logo-legacy-full-note"
          >
            <app-icon name="info" [size]="14" class="text-primary-500 shrink-0 mt-0.5"></app-icon>
            <p class="text-[11px] text-text-secondary leading-relaxed">
              Este logo usa el modo anterior: imprime a su tamaño original, sin pasar del ancho del papel.
              Pulsa «Ancho» para que ocupe todo el ancho imprimible.
            </p>
          </div>
        } @else if (isFullWidth()) {
          <p class="mt-1.5 text-[11px] text-text-secondary leading-relaxed" data-testid="logo-full-width-note">
            Con «Ancho» el logo ocupa todo el ancho imprimible del papel.
          </p>
        } @else if (paperMaxMm() < maxSize) {
          <p class="mt-1.5 text-[11px] text-text-secondary leading-relaxed" data-testid="logo-paper-max-note">
            En este papel el logo imprime como máximo a {{ paperMaxMm() }} mm de ancho.
          </p>
        }
        @if (isLegacySizing() && !isFullWidth()) {
          <div
            class="mt-2 p-2 rounded-lg bg-surface-secondary border border-border flex items-start gap-2"
            data-testid="logo-legacy-sizing-note"
          >
            <app-icon name="info" [size]="14" class="text-primary-500 shrink-0 mt-0.5"></app-icon>
            <p class="text-[11px] text-text-secondary leading-relaxed">
              Este logo usa el tamaño anterior (máximo {{ legacyMaxMm }} mm). Al cambiarlo pasará a imprimirse al tamaño exacto.
            </p>
          </div>
        }
      </div>

      <!-- Opacity -->
      <div>
        <div class="flex items-center justify-between mb-1">
          <label class="block text-[11px] font-medium text-text-secondary">
            Opacidad de Impresión
          </label>
          <span class="text-[10px] font-mono text-text-tertiary">
            {{ logo().opacity ?? 100 }}%
          </span>
        </div>
        <input
          type="range"
          min="10"
          max="100"
          step="5"
          [ngModel]="logo().opacity ?? 100"
          (ngModelChange)="updateOpacity($event)"
          class="w-full accent-primary-500 cursor-pointer"
        />
      </div>

      <!-- Clear override -->
      @if (logo().url) {
        <button
          type="button"
          (click)="clearCustomUrl()"
          class="w-full flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs text-text-secondary hover:text-red-500 bg-surface-secondary hover:bg-red-500/10 border border-border rounded transition cursor-pointer"
        >
          <app-icon name="rotate-ccw" [size]="12"></app-icon>
          Restablecer al logo por defecto de la tienda
        </button>
      }
    </section>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .vendix-subpanel {
        padding: 0.75rem;
        border: 1px solid var(--color-border, #e5e7eb);
        border-radius: 0.5rem;
        background: var(--color-surface, #ffffff);
      }
    `,
  ],
})
export class PrintLogoPanelComponent {
  readonly definition = input.required<PrintFormatDefinition>();
  readonly definitionChanged = output<PrintFormatDefinition>();

  readonly positions: Array<{ value: 'left' | 'center' | 'right' | 'full'; label: string; icon: string }> = [
    { value: 'left', label: 'Izq', icon: 'align-left' },
    { value: 'center', label: 'Centro', icon: 'align-center' },
    { value: 'right', label: 'Der', icon: 'align-right' },
    { value: 'full', label: 'Ancho', icon: 'maximize' },
  ];

  readonly minSize = PRINT_LOGO_MIN_SIZE_MM;
  readonly maxSize = PRINT_LOGO_MAX_SIZE_MM;
  readonly defaultSize = PRINT_LOGO_DEFAULT_SIZE_MM;
  readonly legacyMaxMm = PRINT_LOGO_LEGACY_MAX_MM;

  readonly logo = computed<PrintLogoBlock>(() => {
    return this.definition().logo ?? {};
  });

  /** Valor efectivo: el mismo con el que imprime el compositor (`size_mm ?? 14`). */
  readonly sizeMm = computed(() => {
    const size = this.logo().size_mm;
    return typeof size === 'number' ? size : PRINT_LOGO_DEFAULT_SIZE_MM;
  });

  readonly isFullWidth = computed(() => this.logo().position === 'full');

  /** Sin `sizing: 'exact'` el logo imprime en el modo anterior (QUI-1200 D1). */
  readonly isLegacySizing = computed(() => this.logo().sizing !== 'exact');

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

  /** Mover el control pasa el logo al tamaño exacto (QUI-1200 D1). */
  updateSize(value: number): void {
    const size_mm = Math.max(
      PRINT_LOGO_MIN_SIZE_MM,
      Math.min(PRINT_LOGO_MAX_SIZE_MM, Math.round(Number(value) || PRINT_LOGO_DEFAULT_SIZE_MM)),
    );
    this.withLogo({ size_mm, sizing: 'exact' });
  }

  updateOpacity(value: number): void {
    const opacity = Math.max(10, Math.min(100, Math.round(Number(value) || 100)));
    this.withLogo({ opacity });
  }

  clearCustomUrl(): void {
    this.withLogo({ url: undefined });
  }
}
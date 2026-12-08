import { Component, computed, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TemplateVariableTargetDirective } from '../../../templates/shared/template-variable-target';
import {
  PrintFormatDefinition,
  PrintSectionDefinition,
  PrintSectionStyle,
} from '../../../../../../../core/models/print-formats.model';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ConfirmationModalComponent } from '../../../../../../../shared/components/confirmation-modal/confirmation-modal.component';

/**
 * [print-editor-dsk P5.3] — Section panel.
 *
 * Edits one selected section: title, enabled flag, type, order (display),
 * custom content and CRUD actions (add, remove, duplicate). Type select
 * is locked for fiscal formats where the section is part of the required
 * DIAN layout.
 */
const FISCAL_FORMATS: ReadonlyArray<string> = [
  'fiscal_electronic_invoice',
  'fiscal_credit_note',
];

const SECTION_TYPES: ReadonlyArray<string> = [
  'header',
  'body',
  'items_table',
  'totals',
  'footer',
  'custom_text',
];

@Component({
  selector: 'app-print-section-panel',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, ConfirmationModalComponent, TemplateVariableTargetDirective],
  template: `
    <section class="vendix-subpanel">
      @if (section(); as s) {
        <h4 class="text-xs font-bold uppercase tracking-wider text-text-secondary mb-2">
          Sección
        </h4>

        <div class="space-y-3">
          <!-- Title -->
          <div>
            <label class="block text-[11px] font-medium text-text-secondary mb-1">Título</label>
            <input
              type="text"
              [ngModel]="s.title"
              (ngModelChange)="updateTitle($event)"
              class="w-full px-2 py-1 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
            />
          </div>

          <!-- Enabled -->
          <label class="flex items-center justify-between gap-2 p-2 rounded-lg bg-surface-secondary border border-border">
            <span class="text-xs text-text-primary">Sección activa</span>
            <input
              type="checkbox"
              [checked]="s.enabled"
              (change)="toggleEnabled($event)"
              class="rounded border-border text-primary-600 focus:ring-primary-500 w-4 h-4"
            />
          </label>

          <!-- Type -->
          <div>
            <label class="block text-[11px] font-medium text-text-secondary mb-1">Tipo</label>
            <select
              [ngModel]="s.type"
              (ngModelChange)="updateType($event)"
              [disabled]="isFiscalLocked()"
              class="w-full px-2 py-1 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none disabled:opacity-60"
            >
              @for (t of sectionTypes; track t) {
                <option [value]="t">{{ t }}</option>
              }
            </select>
            @if (isFiscalLocked()) {
              <p class="text-[10px] text-amber-500 mt-1">
                Bloqueado: tipo requerido por el formato fiscal.
              </p>
            }
          </div>

          <!-- Order -->
          <div>
            <label class="block text-[11px] font-medium text-text-secondary mb-1">
              Posición (orden)
            </label>
            <div class="flex items-center gap-2">
              <button
                type="button"
                (click)="moveUp()"
                [disabled]="s.order <= 0"
                class="p-1 rounded text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-30 disabled:pointer-events-none transition"
                title="Subir"
              >
                <app-icon name="chevron-up" [size]="14"></app-icon>
              </button>
              <span class="text-xs font-mono text-text-primary px-2 py-1 bg-surface-secondary rounded border border-border">
                #{{ s.order + 1 }}
              </span>
              <button
                type="button"
                (click)="moveDown()"
                [disabled]="s.order >= maxOrder()"
                class="p-1 rounded text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-30 disabled:pointer-events-none transition"
                title="Bajar"
              >
                <app-icon name="chevron-down" [size]="14"></app-icon>
              </button>
            </div>
          </div>

          <!-- Font size / weight of this block only (r3 H4) -->
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[11px] font-medium text-text-secondary mb-1" for="print-section-font-size">
                Tamaño de letra (pt)
              </label>
              <input
                id="print-section-font-size"
                type="number"
                min="6"
                max="24"
                step="0.5"
                [value]="s.style?.font_size_pt ?? ''"
                (change)="updateFontSize($event)"
                placeholder="Automático"
                data-testid="print-section-font-size"
                class="w-full px-2 py-1 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
              />
            </div>
            <div>
              <label class="block text-[11px] font-medium text-text-secondary mb-1" for="print-section-font-weight">
                Peso de letra
              </label>
              <select
                id="print-section-font-weight"
                [value]="s.style?.font_weight ?? ''"
                (change)="updateFontWeight($event)"
                data-testid="print-section-font-weight"
                class="w-full px-2 py-1 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
              >
                <option value="">Automático</option>
                <option value="normal">Normal</option>
                <option value="bold">Negrita</option>
              </select>
            </div>
            <p class="col-span-2 text-[10px] text-text-tertiary">
              Vacío = como el resto del documento. Aplica a todo el texto de este bloque.
            </p>
          </div>

          <!-- Custom content -->
          @if (s.type === 'custom_text') {
            <div>
              <label class="block text-[11px] font-medium text-text-secondary mb-1">
                Contenido personalizado
              </label>
              <textarea
                appTemplateVariableTarget
                aria-label="Contenido personalizado"
                rows="4"
                [ngModel]="s.custom_content ?? ''"
                (ngModelChange)="updateCustomContent($event)"
                class="w-full px-2 py-1 bg-surface-secondary border border-border rounded text-xs font-mono text-text-primary focus:border-primary-500 focus:outline-none"
                placeholder="Texto del bloque; agrega datos desde Variables"
              ></textarea>
            </div>
          }

          <!-- Actions -->
          <div class="pt-2 border-t border-border flex items-center gap-2 flex-wrap">
            <button
              type="button"
              (click)="duplicate()"
              class="flex items-center gap-1.5 px-2 py-1 text-xs text-text-primary bg-surface-secondary hover:bg-surface-hover border border-border rounded transition"
              title="Duplicar"
            >
              <app-icon name="copy" [size]="12"></app-icon>
              Duplicar
            </button>
            @if (removal() === 'hide') {
              <!-- A store format keeps the sections of its base: a removed one comes
                   back with the overrides merge, so it is hidden instead (r3 H16). -->
              <button
                type="button"
                (click)="hide()"
                [disabled]="!s.enabled"
                class="flex items-center gap-1.5 px-2 py-1 text-xs text-text-primary bg-surface-secondary hover:bg-surface-hover border border-border rounded transition disabled:opacity-40 disabled:pointer-events-none"
                title="Oculta el bloque del documento; puedes volver a mostrarlo cuando quieras"
                data-testid="print-section-hide"
              >
                <app-icon name="eye-off" [size]="12"></app-icon>
                Ocultar
              </button>
            } @else {
              <button
                type="button"
                (click)="confirmingRemove.set(true)"
                class="flex items-center gap-1.5 px-2 py-1 text-xs text-red-500 bg-surface-secondary hover:bg-red-500/10 border border-border rounded transition"
                title="Eliminar"
                data-testid="print-section-remove"
              >
                <app-icon name="trash-2" [size]="12"></app-icon>
                Eliminar
              </button>
            }

            <div class="ml-auto flex items-center gap-1.5">
              <span class="text-[10px] text-text-tertiary">Añadir:</span>
              <select
                [ngModel]="''"
                (ngModelChange)="addAfter($event)"
                class="px-2 py-1 bg-surface-secondary border border-border rounded text-[11px] text-text-primary focus:border-primary-500 focus:outline-none"
              >
                <option value="" disabled>Seleccionar tipo…</option>
                @for (t of sectionTypes; track t) {
                  <option [value]="t">{{ t }}</option>
                }
              </select>
            </div>
          </div>
        </div>
      } @else {
        <p class="text-xs text-text-tertiary">Sección no encontrada.</p>
      }
    </section>

    <app-confirmation-modal
      [isOpen]="confirmingRemove()"
      (isOpenChange)="confirmingRemove.set($event)"
      title="Eliminar bloque"
      message="El bloque se quita de esta plantilla. Esta acción no se puede deshacer al guardar."
      confirmText="Eliminar"
      confirmVariant="danger"
      (confirm)="remove()"
    />
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .vendix-subpanel {
        padding: 0.625rem;
        border: 1px solid var(--color-border, #e5e7eb);
        border-radius: 0.5rem;
        background: var(--color-surface, #ffffff);
      }
    `,
  ],
})
export class PrintSectionPanelComponent {
  readonly definition = input.required<PrintFormatDefinition>();
  readonly sectionId = input.required<string>();
  readonly definitionChanged = output<PrintFormatDefinition>();

  readonly sectionTypes = SECTION_TYPES;

  /**
   * `hide` in a format of the store (its sections come from the base and a
   * removed one returns with the overrides merge, E-P11); `delete` in a
   * library template, which really owns its list (r3 H16).
   */
  readonly removal = input<'hide' | 'delete'>('delete');
  protected readonly confirmingRemove = signal(false);

  readonly section = computed<PrintSectionDefinition | undefined>(() => {
    const def = this.definition();
    return def.sections.find((s) => s.id === this.sectionId());
  });

  readonly maxOrder = computed<number>(() => {
    return Math.max(0, (this.definition().sections?.length ?? 1) - 1);
  });

  readonly isFiscalLocked = computed<boolean>(() => {
    const detail = (this.definition() as any)?.formatType;
    if (detail && FISCAL_FORMATS.includes(detail)) return true;
    return false;
  });

  emit(next: PrintFormatDefinition): void {
    this.definitionChanged.emit(next);
  }

  updateTitle(title: string): void {
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) =>
        s.id === id ? { ...s, title } : s,
      ),
    });
  }

  toggleEnabled(event: Event): void {
    const enabled = (event.target as HTMLInputElement).checked;
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) =>
        s.id === id ? { ...s, enabled } : s,
      ),
    });
  }

  updateType(type: string): void {
    if (this.isFiscalLocked()) return;
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) =>
        s.id === id ? { ...s, type } : s,
      ),
    });
  }

  moveUp(): void {
    const s = this.section();
    if (!s) return;
    const newOrder = Math.max(0, (s.order ?? 0) - 1);
    this.reorder(s.id, newOrder);
  }

  moveDown(): void {
    const s = this.section();
    if (!s) return;
    const newOrder = Math.min(this.maxOrder(), (s.order ?? 0) + 1);
    this.reorder(s.id, newOrder);
  }

  private reorder(targetId: string, newOrder: number): void {
    const sections = this.cloneSections();
    const idx = sections.findIndex((s) => s.id === targetId);
    if (idx < 0) return;
    const target = sections[idx];
    const currentOrder = target.order ?? 0;
    sections.forEach((s) => {
      if (s.id === targetId) {
        s.order = newOrder;
      } else if (
        newOrder > currentOrder &&
        (s.order ?? 0) > currentOrder &&
        (s.order ?? 0) <= newOrder
      ) {
        s.order = (s.order ?? 0) - 1;
      } else if (
        newOrder < currentOrder &&
        (s.order ?? 0) >= newOrder &&
        (s.order ?? 0) < currentOrder
      ) {
        s.order = (s.order ?? 0) + 1;
      }
    });
    sections.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.emit({ ...this.definition(), sections });
  }

  updateCustomContent(content: string): void {
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) =>
        s.id === id ? { ...s, custom_content: content } : s,
      ),
    });
  }

  duplicate(): void {
    const s = this.section();
    if (!s) return;
    const id = this.sectionId();
    // Clones, so renumbering never mutates the objects of the draft signal (r3 H16).
    const sections = this.cloneSections();
    const idx = sections.findIndex((sec) => sec.id === id);
    if (idx < 0) return;
    const clone: PrintSectionDefinition = {
      ...(JSON.parse(JSON.stringify(s)) as PrintSectionDefinition),
      id: `${s.id}_copy_${Date.now()}`,
      title: `${s.title} (copia)`,
    };
    sections.splice(idx + 1, 0, clone);
    this.renumber(sections);
    this.emit({ ...this.definition(), sections });
  }

  /** Hides the block (`enabled: false`): the same switch as «Sección activa». */
  hide(): void {
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) => (s.id === id ? { ...s, enabled: false } : s)),
    });
  }

  remove(): void {
    const id = this.sectionId();
    const sections = this.cloneSections().filter((s) => s.id !== id);
    this.renumber(sections);
    this.emit({ ...this.definition(), sections });
  }

  updateFontSize(event: Event): void {
    const raw = (event.target as HTMLInputElement).value.trim();
    const parsed = raw === '' ? undefined : Number(raw);
    const size =
      parsed !== undefined && Number.isFinite(parsed) ? Math.min(24, Math.max(6, parsed)) : undefined;
    this.patchStyle({ font_size_pt: size });
    // Shows the value that was kept (clamped, or cleared when it was not a number).
    (event.target as HTMLInputElement).value = size === undefined ? '' : String(size);
  }

  updateFontWeight(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.patchStyle({ font_weight: value === 'normal' || value === 'bold' ? value : undefined });
  }

  /** Sets or clears one style key; an empty style is dropped so the block prints as before. */
  private patchStyle(patch: PrintSectionStyle): void {
    const id = this.sectionId();
    this.emit({
      ...this.definition(),
      sections: this.definition().sections.map((s) => {
        if (s.id !== id) return s;
        const style: PrintSectionStyle = { ...s.style, ...patch };
        (Object.keys(style) as Array<keyof PrintSectionStyle>).forEach((key) => {
          if (style[key] === undefined) delete style[key];
        });
        const { style: _previous, ...rest } = s;
        return Object.keys(style).length > 0 ? { ...rest, style } : rest;
      }),
    });
  }

  private cloneSections(): PrintSectionDefinition[] {
    return JSON.parse(JSON.stringify(this.definition().sections)) as PrintSectionDefinition[];
  }

  /** Renumbers in list order, from the base the document already used (0 or 1). */
  private renumber(sections: PrintSectionDefinition[]): void {
    const base = this.definition().sections.some((s) => s.order === 0) ? 0 : 1;
    sections.forEach((sec, i) => (sec.order = base + i));
  }

  addAfter(type: string): void {
    if (!type) return;
    const s = this.section();
    const baseOrder = s ? (s.order ?? 0) + 1 : this.definition().sections.length;
    const sections = this.cloneSections();
    const newSection: PrintSectionDefinition = {
      id: `sec_new_${Date.now()}`,
      type,
      title: defaultTitleFor(type),
      enabled: true,
      order: baseOrder,
    };
    sections.push(newSection);
    sections.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    this.renumber(sections);
    this.emit({ ...this.definition(), sections });
  }
}

function defaultTitleFor(type: string): string {
  switch (type) {
    case 'header':
      return 'Encabezado';
    case 'body':
      return 'Cuerpo';
    case 'items_table':
      return 'Items';
    case 'totals':
      return 'Totales';
    case 'footer':
      return 'Pie';
    case 'custom_text':
      return 'Texto personalizado';
    default:
      return type;
  }
}
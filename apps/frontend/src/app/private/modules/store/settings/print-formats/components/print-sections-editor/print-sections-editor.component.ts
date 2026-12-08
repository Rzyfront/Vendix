import { Component, inject, computed, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CdkDrag, CdkDragDrop, CdkDragHandle, CdkDropList } from '@angular/cdk/drag-drop';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { PrintFormatsFacade } from '../../services/print-formats.facade';
import {
  catalogFieldsForSectionType,
  defaultFieldsForSectionType,
  mergeSectionFields,
} from '../../services/section-field-catalog';
import {
  PrintSectionDefinition,
  PrintFieldDefinition,
  PrintFormatDefinition,
} from '../../../../../../../core/models/print-formats.model';

@Component({
  selector: 'app-print-sections-editor',
  standalone: true,
  imports: [CommonModule, FormsModule, IconComponent, CdkDropList, CdkDrag, CdkDragHandle],
  template: `
    <div class="space-y-4">
      <div class="flex items-center justify-between pb-2 border-b border-border">
        <div>
          <h3 class="text-sm font-bold text-text-primary">Estructura y bloques</h3>
          <p class="text-xs text-text-secondary">
            Cambia el orden, muestra u oculta bloques y edita cada dato de la factura o ticket.
          </p>
        </div>
      </div>

      <!-- QUI-1199 (r3 H4): the logo and the company data open their properties
           from here too, so the keyboard reaches what a click on the paper opens. -->
      @if (hasLogo() || hasCompanyFields()) {
        <div class="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface p-3" data-testid="print-brand-blocks">
          <span class="flex-1 text-xs font-bold text-text-primary">Logo y datos de la empresa</span>
          @if (hasLogo()) {
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-secondary px-2 py-1 text-xs font-medium text-text-primary hover:bg-surface-hover cursor-pointer"
              aria-label="Propiedades del logo"
              data-testid="print-logo-properties"
              (click)="openLogoProperties()"
            >
              <app-icon name="image" [size]="12"></app-icon>
              Logo
            </button>
          }
          @if (hasCompanyFields()) {
            <button
              type="button"
              class="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-secondary px-2 py-1 text-xs font-medium text-text-primary hover:bg-surface-hover cursor-pointer"
              aria-label="Propiedades de los datos de la empresa"
              data-testid="print-company-properties"
              (click)="openCompanyProperties()"
            >
              <app-icon name="building" [size]="12"></app-icon>
              Datos de la empresa
            </button>
          }
        </div>
      }

      <!-- QUI-1199 (S6): blocks are reordered by dragging their grip or, from
           the keyboard, with the up/down buttons; both go through moveSectionTo. -->
      <div
        class="space-y-3"
        cdkDropList
        cdkDropListLockAxis="y"
        aria-label="Bloques del documento"
        [cdkDropListDisabled]="readOnly()"
        (cdkDropListDropped)="dropSection($event)"
      >
        @for (section of sections(); track section.id || section.type || idx; let idx = $index) {
          <div
            cdkDrag
            [cdkDragDisabled]="readOnly()"
            [attr.data-testid]="'print-section-' + (section.id || section.type)"
            class="rounded-xl border transition-all duration-200 overflow-hidden shadow-xs"
            [class.bg-surface]="section.enabled"
            [class.border-border]="section.enabled && !isExpanded(section.id)"
            [class.border-primary-500]="section.enabled && isExpanded(section.id)"
            [class.bg-surface-secondary]="!section.enabled"
            [class.border-border]="!section.enabled"
            [class.opacity-60]="!section.enabled"
          >
            <!-- Section Header Row -->
            <div class="p-3 flex items-center justify-between gap-2.5 bg-surface-secondary/40">
              <!-- Left controls & title -->
              <div class="flex items-center gap-2 flex-1 min-w-0">
                <button
                  type="button"
                  cdkDragHandle
                  [disabled]="readOnly()"
                  class="p-0.5 rounded text-text-tertiary hover:text-text-primary cursor-grab active:cursor-grabbing touch-none shrink-0"
                  [attr.aria-label]="'Arrastrar ' + (section.title || sectionName(section.type))"
                  title="Arrastra para cambiar el orden"
                >
                  <app-icon name="grip-vertical" [size]="14"></app-icon>
                </button>
                <!-- Move buttons -->
                <div class="flex flex-col gap-0.5 shrink-0">
                  <button
                    type="button"
                    (click)="moveSection(idx, -1)"
                    [disabled]="readOnly() || idx === 0"
                    [attr.aria-label]="'Subir el bloque ' + (section.title || sectionName(section.type))"
                    class="p-0.5 rounded text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-20 disabled:pointer-events-none transition cursor-pointer"
                    title="Subir sección"
                  >
                    <app-icon name="chevron-up" [size]="12"></app-icon>
                  </button>
                  <button
                    type="button"
                    (click)="moveSection(idx, 1)"
                    [disabled]="readOnly() || idx === sections().length - 1"
                    [attr.aria-label]="'Bajar el bloque ' + (section.title || sectionName(section.type))"
                    class="p-0.5 rounded text-text-secondary hover:text-text-primary hover:bg-surface-hover disabled:opacity-20 disabled:pointer-events-none transition cursor-pointer"
                    title="Bajar sección"
                  >
                    <app-icon name="chevron-down" [size]="12"></app-icon>
                  </button>
                </div>

                <span class="font-mono text-xs text-text-tertiary px-1.5 py-0.5 bg-surface rounded border border-border shrink-0">
                  #{{ idx + 1 }}
                </span>

                <!-- Clickable Title & Expand -->
                <button
                  type="button"
                  (click)="toggleExpand(section.id)"
                  class="flex items-center gap-2 flex-1 min-w-0 text-left cursor-pointer group"
                >
                  <app-icon
                    [name]="isExpanded(section.id) ? 'chevron-down' : 'chevron-right'"
                    [size]="14"
                    class="text-text-tertiary group-hover:text-primary-500 transition"
                  ></app-icon>
                  <div class="min-w-0">
                    <span class="text-xs font-bold text-text-primary block truncate group-hover:text-primary-500 transition">
                      {{ section.title || sectionName(section.type) }}
                    </span>
                    <span class="text-xs text-text-tertiary font-mono block truncate">
                      {{ section.type }}
                    </span>
                  </div>
                </button>
              </div>

              <button
                type="button"
                class="shrink-0 rounded p-1 text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer"
                [attr.aria-label]="'Propiedades del bloque ' + (section.title || sectionName(section.type))"
                title="Propiedades del bloque"
                [attr.data-testid]="'print-section-properties-' + section.id"
                (click)="openSectionProperties(section.id)"
              >
                <app-icon name="sliders" [size]="14"></app-icon>
              </button>

              <!-- Toggle switch -->
              <label class="relative inline-flex items-center cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  [checked]="section.enabled"
                  [disabled]="readOnly()"
                  [attr.aria-label]="'Mostrar el bloque ' + (section.title || sectionName(section.type))"
                  [attr.data-testid]="'print-section-toggle-' + section.id"
                  (change)="toggleSection(section.id, $event)"
                  class="sr-only peer"
                />
                <div class="w-8 h-4 bg-slate-600 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-primary-600"></div>
              </label>
            </div>

            <!-- Expanded Section Editor (Fields & Properties) -->
            @if (section.enabled && isExpanded(section.id)) {
              <fieldset
                class="m-0 min-w-0 p-3.5 border-0 border-t border-border bg-surface space-y-3 animate-fade-in"
                [disabled]="readOnly()"
                [attr.data-testid]="'print-section-body-' + (section.id || section.type)"
              >
                <!-- Section Title Edit -->
                <div>
                  <label class="block text-xs font-medium text-text-secondary mb-1">
                    Título del bloque
                  </label>
                  <input
                    type="text"
                    [ngModel]="section.title"
                    (ngModelChange)="updateSectionTitle(section.id, $event)"
                    placeholder="Título visible"
                    aria-label="Título visible del bloque"
                    class="w-full px-2.5 py-1.5 bg-surface-secondary border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
                  />
                </div>

                <!-- Fields list -->
                @if (section.fields && section.fields.length > 0) {
                  <div class="space-y-2 pt-2 border-t border-border/60">
                    <span class="text-xs font-bold text-text-tertiary uppercase tracking-wider block">
                      Campos y datos de este bloque:
                    </span>

                    <div class="space-y-2">
                      @for (field of section.fields; track field.id || field.key || f_idx; let f_idx = $index) {
                        <div class="p-2.5 rounded-lg border border-border bg-surface-secondary/40 space-y-2">
                          <!-- Field top bar -->
                          <div class="flex items-center justify-between gap-2">
                            <label class="flex items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                [checked]="field.enabled !== false"
                                [attr.aria-label]="'Mostrar ' + (field.label || field.key)"
                                [attr.data-testid]="'print-field-toggle-' + field.id"
                                (change)="toggleField(section.id, field.id, $event)"
                                class="rounded border-border text-primary-600 focus:ring-primary-500 w-3.5 h-3.5 cursor-pointer"
                              />
                              <span class="text-xs font-semibold text-text-primary">
                                {{ field.label || field.key }}
                              </span>
                            </label>

                            <div class="flex items-center gap-1.5">
                              @if (field.enabled !== false) {
                                <button
                                  type="button"
                                  class="rounded p-1 text-text-secondary hover:bg-surface-hover hover:text-text-primary cursor-pointer"
                                  [attr.aria-label]="'Propiedades de ' + (field.label || field.key)"
                                  title="Propiedades del campo"
                                  [attr.data-testid]="'print-field-properties-' + field.id"
                                  (click)="openFieldProperties(section.id, field.id || field.key)"
                                >
                                  <app-icon name="sliders" [size]="12"></app-icon>
                                </button>
                              }
                              <span class="text-xs font-mono text-primary-500 bg-primary-500/10 px-1.5 py-0.5 rounded">
                                {{ '{{ ' + field.key + ' }}' }}
                              </span>
                            </div>
                          </div>

                          @if (field.enabled !== false) {
                            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                              <!-- Custom Label Input -->
                              <div>
                                <label class="block text-xs font-medium text-text-secondary mb-0.5">
                                  Texto / Etiqueta
                                </label>
                                <input
                                  type="text"
                                  [ngModel]="field.custom_label ?? field.label"
                                  [attr.aria-label]="'Texto o etiqueta de ' + (field.label || field.key)"
                                  (ngModelChange)="updateFieldLabel(section.id, field.id, $event)"
                                  [placeholder]="field.label || 'Etiqueta'"
                                  class="w-full px-2 py-1 bg-surface border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
                                />
                              </div>

                              <!-- Format Selector -->
                              <div>
                                <label class="block text-xs font-medium text-text-secondary mb-0.5">
                                  Formato
                                </label>
                                <select
                                  [ngModel]="field.format ?? 'text'"
                                  [attr.aria-label]="'Formato de ' + (field.label || field.key)"
                                  (ngModelChange)="updateFieldFormat(section.id, field.id, $event)"
                                  class="w-full px-2 py-1 bg-surface border border-border rounded text-xs text-text-primary focus:border-primary-500 focus:outline-none"
                                >
                                  <option value="text">Texto</option>
                                  <option value="currency">Moneda ($ COP)</option>
                                  <option value="date">Fecha (DD/MM/AAAA)</option>
                                  <option value="number">Número</option>
                                  <option value="percent">Porcentaje (%)</option>
                                </select>
                              </div>
                            </div>

                            <!-- Alignment Buttons -->
                            <div>
                              <span class="block text-xs font-medium text-text-secondary mb-0.5" aria-hidden="true">
                                Alineación
                              </span>
                              <div class="grid grid-cols-4 gap-1" role="group" [attr.aria-label]="'Alineación de ' + (field.label || field.key)">
                                @for (pos of alignOptions; track pos.value) {
                                  <button
                                    type="button"
                                    [attr.aria-label]="pos.ariaLabel"
                                    [attr.aria-pressed]="(field.position || 'left') === pos.value"
                                    [title]="pos.ariaLabel"
                                    [attr.data-testid]="'print-field-align-' + field.id + '-' + pos.value"
                                    (click)="updateFieldAlign(section.id, field.id, pos.value)"
                                    [class.bg-primary-500]="(field.position || 'left') === pos.value"
                                    [class.text-white]="(field.position || 'left') === pos.value"
                                    [class.bg-surface]="(field.position || 'left') !== pos.value"
                                    [class.text-text-secondary]="(field.position || 'left') !== pos.value"
                                    class="py-1 text-xs font-medium rounded border border-border hover:bg-surface-hover transition flex items-center justify-center gap-1 cursor-pointer"
                                  >
                                    <app-icon [name]="pos.icon" [size]="11"></app-icon>
                                    <span>{{ pos.label }}</span>
                                  </button>
                                }
                              </div>
                            </div>
                          }
                        </div>
                      }
                    </div>
                  </div>
                }
                @if (defaultFields(section).length > 0) {
                  <div class="space-y-2 pt-2 border-t border-border/60">
                    <span class="text-xs font-bold text-text-tertiary uppercase tracking-wider block">
                      Incluidos por defecto en este documento:
                    </span>
                    <div class="space-y-1.5">
                      @for (d of defaultFields(section); track d.id) {
                        <label class="flex items-center gap-2 cursor-pointer p-2 rounded-lg border border-border bg-surface-secondary/40">
                          <input
                            type="checkbox"
                            checked
                            (change)="disableDefault(section.id, d.id, $event)"
                            class="rounded border-border text-primary-600 focus:ring-primary-500 w-3.5 h-3.5 cursor-pointer"
                          />
                          <span class="text-xs font-semibold text-text-primary flex-1">{{ d.label }}</span>
                          <span class="text-xs font-medium text-text-tertiary bg-surface px-1.5 py-0.5 rounded border border-border">Por defecto</span>
                        </label>
                      }
                    </div>
                  </div>
                }
                @if (availableFields(section).length > 0) {
                  <div class="space-y-2 pt-2">
                    <span class="text-xs font-bold text-text-tertiary uppercase tracking-wider block">
                      Agregar un dato disponible:
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                      @for (opt of availableFields(section); track opt.id) {
                        <button
                          type="button"
                          (click)="addField(section.id, opt.id)"
                          class="px-2 py-1 text-xs font-medium rounded-full border border-dashed border-border text-text-secondary hover:text-primary-500 hover:border-primary-500 transition cursor-pointer"
                          [title]="opt.key"
                        >
                          + {{ opt.label }}
                        </button>
                      }
                    </div>
                  </div>
                }
              </fieldset>
            }
          </div>
        }
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
      }
    `,
  ],
})
export class PrintSectionsEditorComponent {
  readonly facade = inject(PrintFormatsFacade);

  /**
   * QUI-1199 (r1 H5): a read-only template (no permission, or one the store
   * may not edit) can be read but nothing here changes the draft.
   */
  readonly readOnly = input(false);

  /**
   * A block or field asked for its properties (the editor opens its Diseño tab,
   * the same panels a click on the paper opens). QUI-1199 (r3 H4).
   */
  readonly propertiesRequested = output<void>();

  /** `false` when the change did not reach the draft (read-only, or rejected). */
  private update(updater: Parameters<PrintFormatsFacade['updateDraftDefinition']>[0]): boolean {
    if (this.readOnly()) return false;
    return this.facade.updateDraftDefinition(updater);
  }
  readonly expandedSections = signal<Set<string>>(new Set(['sec_header', 'header', 'sec_doc_info', 'document_info']));

  readonly alignOptions: Array<{
    value: 'left' | 'center' | 'right' | 'full';
    label: string;
    ariaLabel: string;
    icon: string;
  }> = [
    { value: 'left', label: 'Izq', ariaLabel: 'Alinear a la izquierda', icon: 'align-left' },
    { value: 'center', label: 'Centro', ariaLabel: 'Centrar', icon: 'align-center' },
    { value: 'right', label: 'Der', ariaLabel: 'Alinear a la derecha', icon: 'align-right' },
    { value: 'full', label: 'Ancho', ariaLabel: 'Ocupar todo el ancho', icon: 'maximize' },
  ];

  readonly hasLogo = computed<boolean>(() => !!this.facade.draftDefinition()?.logo);

  readonly hasCompanyFields = computed<boolean>(() =>
    (this.facade.draftDefinition()?.company_block?.fields ?? []).some((field) => field.enabled),
  );

  readonly sections = computed<PrintSectionDefinition[]>(() => {
    const draft = this.facade.draftDefinition();
    return draft?.sections || [];
  });

  isExpanded(sectionId: string): boolean {
    return this.expandedSections().has(sectionId);
  }

  toggleExpand(sectionId: string): void {
    this.expandedSections.update((set) => {
      const next = new Set(set);
      if (next.has(sectionId)) {
        next.delete(sectionId);
      } else {
        next.add(sectionId);
      }
      return next;
    });
  }

  sectionName(type: string): string {
    switch (type) {
      case 'header':
      case 'fiscal_header':
        return 'Cabecera & Datos de Tienda';
      case 'document_info':
      case 'doc_info':
        return 'Información del Documento';
      case 'customer_info':
      case 'fiscal_buyer_info':
        return 'Datos del Cliente / Adquirente';
      case 'items_table':
      case 'kitchen_items':
        return 'Tabla de Productos / Servicios';
      case 'totals_summary':
      case 'totals':
        return 'Totales & Desglose de Pago';
      case 'taxes_breakdown':
      case 'fiscal_tax_breakdown':
        return 'Discriminación de Impuestos';
      case 'fiscal_cufe_box':
      case 'cufe_box':
        return 'Código Criptográfico CUFE / CUDE';
      case 'fiscal_qr_section':
      case 'qr_code':
        return 'Código QR Validación DIAN';
      case 'footer':
        return 'Pie de Página & Mensaje Legal';
      default:
        return type;
    }
  }

  toggleSection(sectionId: string, event: Event): void {
    const input = event.target as HTMLInputElement;
    const enabled = input.checked;
    const applied = this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s) s.enabled = enabled;
      return def;
    });
    // A rejected change (the POS legend cannot be hidden) leaves the draft as it
    // was: the checkbox must not keep showing what did not happen (r3 H3).
    if (!applied) {
      input.checked = this.sections().find((item) => item.id === sectionId)?.enabled ?? !enabled;
    }
  }

  updateSectionTitle(sectionId: string, title: string): void {
    this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s) s.title = title;
      return def;
    });
  }

  toggleField(sectionId: string, fieldId: string, event: Event): void {
    const input = event.target as HTMLInputElement;
    const enabled = input.checked;
    const applied = this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s && s.fields) {
        const f = s.fields.find((field) => field.id === fieldId || field.key === fieldId);
        if (f) f.enabled = enabled;
      }
      return def;
    });
    if (!applied) {
      const current = this.sections()
        .find((item) => item.id === sectionId)
        ?.fields?.find((field) => field.id === fieldId || field.key === fieldId);
      input.checked = current ? current.enabled !== false : !enabled;
    }
  }

  openSectionProperties(sectionId: string): void {
    this.facade.selectElement({ sectionId });
    this.propertiesRequested.emit();
  }

  openFieldProperties(sectionId: string, fieldId: string): void {
    this.facade.selectElement({ elementId: fieldId, sectionId });
    this.propertiesRequested.emit();
  }

  openLogoProperties(): void {
    this.facade.selectElement({ elementId: 'f_logo' });
    this.propertiesRequested.emit();
  }

  openCompanyProperties(): void {
    const first = this.facade.draftDefinition()?.company_block?.fields?.find((field) => field.enabled);
    if (!first) return;
    this.facade.selectElement({ elementId: `comp_${first.key}` });
    this.propertiesRequested.emit();
  }

  updateFieldLabel(sectionId: string, fieldId: string, custom_label: string): void {
    this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s && s.fields) {
        const f = s.fields.find((field) => field.id === fieldId || field.key === fieldId);
        if (f) f.custom_label = custom_label;
      }
      return def;
    });
  }

  updateFieldFormat(sectionId: string, fieldId: string, format: 'text' | 'currency' | 'date' | 'number' | 'percent'): void {
    this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s && s.fields) {
        const f = s.fields.find((field) => field.id === fieldId || field.key === fieldId);
        if (f) f.format = format;
      }
      return def;
    });
  }

  updateFieldAlign(sectionId: string, fieldId: string, position: 'left' | 'center' | 'right' | 'full'): void {
    this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (s && s.fields) {
        const f = s.fields.find((field) => field.id === fieldId || field.key === fieldId);
        if (f) f.position = position;
      }
      return def;
    });
  }

  moveSection(currentIndex: number, delta: number): void {
    this.moveSectionTo(currentIndex, currentIndex + delta);
  }

  dropSection(event: CdkDragDrop<unknown>): void {
    this.moveSectionTo(event.previousIndex, event.currentIndex);
  }

  /** Moves one block and renumbers `order` so the print follows the list. */
  moveSectionTo(from: number, to: number): void {
    if (from === to) return;
    this.update((def) => {
      if (from < 0 || to < 0 || from >= def.sections.length || to >= def.sections.length) return def;
      const [moved] = def.sections.splice(from, 1);
      def.sections.splice(to, 0, moved);
      def.sections.forEach((s, idx) => (s.order = idx + 1));
      return def;
    });
  }

  availableFields(section: PrintSectionDefinition): Array<{ id: string; key: string; label: string }> {
    return mergeSectionFields(section.fields as any, section.type);
  }

  /** Fijos que el documento ya trae aunque la plantilla no guarde `fields`. */
  defaultFields(section: PrintSectionDefinition): Array<{ id: string; key: string; label: string }> {
    const storedIds = new Set((section.fields ?? []).map((f) => f.id));
    return defaultFieldsForSectionType(section.type).filter((d) => !storedIds.has(d.id));
  }

  /** Apagar un "Por defecto" lo persiste con `enabled:false` (no duplica). */
  disableDefault(sectionId: string, catalogId: string, event?: Event): void {
    const draft = this.facade.draftDefinition();
    const sec = draft?.sections.find((s) => s.id === sectionId);
    if (!sec) return;
    const opt =
      defaultFieldsForSectionType(sec.type).find((c) => c.id === catalogId) ??
      catalogFieldsForSectionType(sec.type).find((c) => c.id === catalogId);
    if (!opt) return;
    const applied = this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (!s) return def;
      s.fields = s.fields ?? [];
      if (s.fields.some((f) => f.id === opt.id)) return def;
      s.fields.push({
        id: opt.id,
        key: opt.key,
        label: opt.label,
        enabled: false,
        position: (opt.position ?? 'left') as any,
        format: (opt.format ?? 'text') as any,
      } as any);
      return def;
    });
    // Rejected (the legend of the POS ticket): the box goes back to checked (r3 H3).
    if (!applied && event) (event.target as HTMLInputElement).checked = true;
  }

  addField(sectionId: string, catalogId: string): void {
    const draft = this.facade.draftDefinition();
    const sec = draft?.sections.find((s) => s.id === sectionId);
    if (!sec) return;
    const opt = catalogFieldsForSectionType(sec.type).find((c) => c.id === catalogId);
    if (!opt) return;
    this.update((def) => {
      const s = def.sections.find((item) => item.id === sectionId);
      if (!s) return def;
      s.fields = s.fields ?? [];
      if (s.fields.some((f) => f.id === opt.id)) return def;
      s.fields.push({
        id: opt.id,
        key: opt.key,
        label: opt.label,
        enabled: true,
        position: (opt.position ?? 'left') as any,
        format: (opt.format ?? 'text') as any,
      } as any);
      return def;
    });
  }
}

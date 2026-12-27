import {Component, ChangeDetectionStrategy, signal, computed, inject, OnInit, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { HttpClient } from '@angular/common/http';
import { map } from 'rxjs/operators';
import {
  DataCollectionTemplate,
  TemplateTab,
  TemplateSection,
  TemplateItem,
} from '../../interfaces/data-collection-template.interface';
import { EntityType, FIELD_TYPE_LABELS, MetadataField } from '../../interfaces/metadata-field.interface';
import {
  SERVICE_FIELD_GROUPS,
  SERVICE_FIELD_PRESETS,
  STATION_TEMPLATE_TYPES,
  presetEntityType,
} from '../../utils/service-field-presets';
import { DataCollectionTemplatesService } from '../../services/data-collection-templates.service';
import { MetadataFieldsService } from '../../services/metadata-fields.service';
import { FieldModalComponent } from '../../fields/field-modal/field-modal.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { forkJoin, of } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { IconPickerComponent } from '../../../../../../shared/components/icon-picker/icon-picker.component';
import {
  StickyHeaderComponent,
  StickyHeaderActionButton,
} from '../../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { environment } from '../../../../../../../environments/environment';
import { DynamicFieldComponent } from '../../../../ecommerce/pages/data-collection-form/components/dynamic-field/dynamic-field.component';
import { getItemWidth } from '../../utils/item-width.util';
import {
  defaultItemWidth,
  defaultValidationRules,
  duplicateSectionStructure,
  isPanelReturnUrl,
  moveInList,
  patchDocumentsRules,
  reindexSortOrder,
  toggleAcceptedKind,
} from '../../utils/template-editor.util';
import {
  DOCUMENT_KINDS,
  DOCUMENT_KIND_KEYS,
  DOCUMENT_MAX_FILES,
  DOCUMENT_MAX_SIZE_MB_LIMIT,
  DocumentKind,
  resolveDocumentConfig,
  resolveItemDocumentConfig,
  templateToJson,
} from '../../utils/template-json.contract';
import { templateJsonFilename } from '../../utils/template-json-import.util';
import { copyTextToClipboard, downloadTextFile } from '../../utils/browser-file.util';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';
import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { SelectorComponent } from '../../../../../../shared/components/selector/selector.component';
import { SettingToggleComponent } from '../../../../../../shared/components/setting-toggle/setting-toggle.component';
import {
  ScrollableTabsComponent,
  ScrollableTab,
} from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';

interface ItemForm {
  metadata_field_id: number;
  sort_order: number;
  is_required: boolean;
  include_in_summary: boolean;
  width: string;
  icon: string;
  help_text: string;
  placeholder: string;
  /** Per-item rules; documents fields keep their config in `documents`. */
  validation_rules: Record<string, unknown> | null;
}

interface SectionForm {
  id?: number;
  title: string;
  description: string;
  icon: string;
  sort_order: number;
  items: ItemForm[];
  child_sections: SectionForm[];
  expanded: boolean;
}

interface TabForm {
  id?: number;
  title: string;
  icon: string;
  sort_order: number;
  sections: SectionForm[];
}

interface Selection {
  type: 'tab' | 'section' | 'item';
  tabIndex?: number;
  sectionIndex?: number;
  childSectionIndex?: number;
  itemIndex?: number;
}

@Component({
  selector: 'app-template-editor',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    IconComponent,
    IconPickerComponent,
    StickyHeaderComponent,
    DynamicFieldComponent,
    SpinnerComponent,
    EmptyStateComponent,
    BadgeComponent,
    ButtonComponent,
    InputComponent,
    TextareaComponent,
    SelectorComponent,
    SettingToggleComponent,
    ScrollableTabsComponent,
    FieldModalComponent,
    ModalComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (loading()) {
      <div class="flex items-center justify-center h-64">
        <app-spinner size="md" />
      </div>
    } @else if (template() || isNew()) {
      <app-sticky-header
        [title]="templateName()"
        subtitle="Editor de plantilla"
        icon="layout-template"
        [showBackButton]="true"
        [backRoute]="returnPath()"
        [backQueryParams]="returnQuery()"
        [backExplicit]="!!returnTo()"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      />

      <div class="flex flex-col lg:flex-row gap-0 h-[calc(100vh-140px)]">
        @if (showPreview()) {
          <!-- Preview Mode: Full width -->
          <div
            class="flex-1 overflow-y-auto"
            style="background: var(--color-background)"
          >
            <!-- Preview content -->
            <div class="px-4 sm:px-6 py-6">
              @if (previewSteps()[previewStep()]; as step) {
                @if (previewSteps().length > 1 && step.title) {
                  <div class="mb-5">
                    <h2
                      class="text-lg font-bold flex items-center gap-2"
                      style="color: var(--color-text)"
                    >
                      @if (step.icon) {
                        <app-icon
                          [name]="step.icon"
                          [size]="20"
                          color="var(--color-primary)"
                        ></app-icon>
                      }
                      {{ step.title }}
                    </h2>
                  </div>
                }
                @for (section of step.sections; track section.title; let i = $index) {
                  @if (showCustomerFinderBefore(step, i)) {
                    <div
                      class="mb-4 rounded-xl p-4"
                      style="background: var(--color-surface); border: 1px dashed var(--color-primary)"
                    >
                      <span
                        class="block text-xs font-semibold mb-2"
                        style="color: var(--color-text)"
                        >Cliente registrado (opcional)</span
                      >
                      <div
                        class="flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm"
                        style="border: 1px solid var(--color-border); background: var(--color-surface-secondary); color: var(--color-text-muted)"
                      >
                        <app-icon name="search" [size]="14"></app-icon>
                        <span>Buscar cliente (opcional)...</span>
                      </div>
                      <p
                        class="text-xs mt-2"
                        style="color: var(--color-text-muted)"
                      >
                        Busca o crea el cliente para vincular la atención a su perfil. Puedes continuar sin cliente.
                      </p>
                      <p
                        class="text-[11px] mt-1"
                        style="color: var(--vx-primary-text, var(--color-primary))"
                      >
                        Vista previa: en Asignar estación este buscador aparece una sola vez, arriba de los campos de cliente.
                      </p>
                    </div>
                  }
                  <div
                    class="mb-6 rounded-xl p-4"
                    style="background: var(--color-surface); border: 1px solid var(--color-border)"
                  >
                    <div class="flex items-center gap-2 mb-3">
                      @if (section.icon) {
                        <app-icon
                          [name]="section.icon"
                          [size]="16"
                          color="var(--color-primary)"
                        ></app-icon>
                      }
                      <h3
                        class="text-sm font-semibold"
                        style="color: var(--color-text)"
                      >
                        {{ section.title }}
                      </h3>
                    </div>
                    @if (section.description) {
                      <p
                        class="text-xs mb-3"
                        style="color: var(--color-text-muted)"
                      >
                        {{ section.description }}
                      </p>
                    }
                    <div class="flex flex-wrap gap-3">
                      @for (
                        item of section.items;
                        track item.metadata_field_id
                      ) {
                        @if (resolveField(item.metadata_field_id); as field) {
                          <div [style.width]="getItemWidth(item.width)">
                            <app-dynamic-field
                              [field]="field"
                              [required]="item.is_required"
                              value=""
                              [validationRules]="item.validation_rules"
                            />
                          </div>
                        } @else {
                          <div
                            [style.width]="getItemWidth(item.width)"
                            class="mb-4"
                          >
                            <label
                              class="block text-sm font-medium mb-1"
                              style="color: var(--color-text-muted)"
                              >Campo no disponible</label
                            >
                            <div
                              class="px-3 py-2.5 border rounded-lg text-sm"
                              style="border-color: var(--color-border); background: var(--color-surface-secondary); color: var(--color-text-muted)"
                            >
                              El campo seleccionado ya no existe
                            </div>
                          </div>
                        }
                      }
                    </div>
                    <!-- Child sections -->
                    @for (child of section.child_sections; track child.title) {
                      <div
                        class="ml-4 pl-4 mt-4"
                        style="border-left: 2px solid var(--color-border)"
                      >
                        <div class="flex items-center gap-2 mb-3">
                          @if (child.icon) {
                            <app-icon
                              [name]="child.icon"
                              [size]="14"
                              color="var(--color-text-muted)"
                            ></app-icon>
                          }
                          <h4
                            class="text-sm font-semibold"
                            style="color: var(--color-text)"
                          >
                            {{ child.title }}
                          </h4>
                        </div>
                        <div class="flex flex-wrap gap-3">
                          @for (
                            item of child.items;
                            track item.metadata_field_id
                          ) {
                            @if (
                              resolveField(item.metadata_field_id);
                              as field
                            ) {
                              <div [style.width]="getItemWidth(item.width)">
                                <app-dynamic-field
                                  [field]="field"
                                  [required]="item.is_required"
                                  value=""
                                  [validationRules]="item.validation_rules"
                                />
                              </div>
                            }
                          }
                        </div>
                      </div>
                    }
                  </div>
                }
                @if (step.sections.length === 0) {
                  <app-empty-state
                    icon="file-text"
                    title="Sin campos"
                    description="Este paso no tiene campos asignados."
                    [showActionButton]="false"
                  />
                }
              } @else {
                <!-- Plantilla aún sin campos (p. ej. recién creada desde una estación) -->
                <app-empty-state
                  icon="clipboard-list"
                  title="Esta plantilla aún no tiene campos"
                  description="Agrega los datos que quieres pedir (placa, documento, correo…) con Campos sugeridos o Crear campo, y vuelve a la vista previa."
                  [showActionButton]="true"
                  actionButtonText="Campos sugeridos"
                  actionButtonIcon="sparkles"
                  (actionClick)="showPreview.set(false); openSuggested()"
                />
              }
              @if (showFixedCheckinBlocks()) {
                <div
                  class="mb-6 rounded-xl p-4"
                  style="background: var(--color-surface); border: 1px dashed var(--color-border)"
                >
                  <div class="flex items-center gap-2 mb-1">
                    <app-icon name="list-checks" [size]="16" color="var(--color-primary)"></app-icon>
                    <h3
                      class="text-sm font-semibold"
                      style="color: var(--color-text)"
                    >
                      En Asignar estación también se pide
                    </h3>
                  </div>
                  <p
                    class="text-xs mb-3"
                    style="color: var(--color-text-muted)"
                  >
                    Bloques fijos de la recepción, en el mismo orden: se activan o quitan en el editor, bloque "Bloques fijos de Asignar".
                  </p>
                  <div class="space-y-2">
                    @if (formData().checkin_show_budget) {
                    <div
                      class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg"
                      style="background: var(--color-surface-secondary); border: 1px solid var(--color-border)"
                    >
                      <div>
                        <p class="text-sm font-medium" style="color: var(--color-text)">Presupuesto del cliente</p>
                        <p class="text-xs" style="color: var(--color-text-muted)">Monto máximo que autoriza gastar</p>
                      </div>
                      <span
                        class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                        style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                        >Opcional</span
                      >
                    </div>
                    }
                    <div
                      class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg"
                      style="background: var(--color-surface-secondary); border: 1px solid var(--color-border)"
                    >
                      <div>
                        <p class="text-sm font-medium" style="color: var(--color-text)">Servicio</p>
                        <p class="text-xs" style="color: var(--color-text-muted)">Servicio inicial de la atención</p>
                      </div>
                      <span
                        class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                        style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                        >Según la estación</span
                      >
                    </div>
                    @if (formData().checkin_show_products) {
                    <div
                      class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg"
                      style="background: var(--color-surface-secondary); border: 1px solid var(--color-border)"
                    >
                      <div>
                        <p class="text-sm font-medium" style="color: var(--color-text)">Productos de la cuenta</p>
                        <p class="text-xs" style="color: var(--color-text-muted)">Insumos que entran a la cuenta</p>
                      </div>
                      <span
                        class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                        style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                        >Opcional</span
                      >
                    </div>
                    }
                    <div
                      class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg"
                      style="background: var(--color-surface-secondary); border: 1px solid var(--color-border)"
                    >
                      <div>
                        <p class="text-sm font-medium" style="color: var(--color-text)">Técnico / Especialista asignado</p>
                        <p class="text-xs" style="color: var(--color-text-muted)">Personal de servicio que atiende</p>
                      </div>
                      <span
                        class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                        style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                        >Según la estación</span
                      >
                    </div>
                    @if (formData().checkin_show_notes) {
                    <div
                      class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg"
                      style="background: var(--color-surface-secondary); border: 1px solid var(--color-border)"
                    >
                      <div>
                        <p class="text-sm font-medium" style="color: var(--color-text)">Notas</p>
                        <p class="text-xs" style="color: var(--color-text-muted)">Instrucciones y estado inicial</p>
                      </div>
                      <span
                        class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                        style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                        >Opcional</span
                      >
                    </div>
                    }
                    @if (hiddenCheckinBlocks().length) {
                      <p
                        class="text-[11px]"
                        style="color: var(--color-text-muted)"
                      >
                        Ocultos en Asignar: {{ hiddenCheckinBlocks().join(', ') }}.
                      </p>
                    }
                  </div>
                </div>
              }
            </div>
          </div>
        } @else {
          <!-- Editor Mode: 2-column layout -->

          <!-- Left Canvas (65%) -->
          <div class="flex-1 lg:w-[65%] overflow-y-auto p-4 sm:p-6 space-y-4">
            <!-- Tab Bar -->
            @if (formData().use_tabs) {
              <div class="flex items-center gap-2 mb-3">
                <div class="flex-1 min-w-0">
                  <app-scrollable-tabs
                    [tabs]="editorTabsList()"
                    [activeTab]="activeTabId()"
                    size="sm"
                    (tabChange)="selectTabById($event)"
                  />
                </div>
                <app-button variant="ghost" size="sm" (clicked)="addTab()">
                  <app-icon name="plus" [size]="14" slot="icon" ></app-icon>
                  Pestaña
                </app-button>
                @if (formData().tabs.length > 0) {
                  <app-button variant="ghost" size="sm" (clicked)="removeTab(activeTabIndex())">
                    <app-icon name="trash-2" [size]="14" slot="icon" ></app-icon>
                  </app-button>
                }
              </div>
            }

            <!-- Sections -->
            @if (activeSections().length === 0) {
              <app-empty-state
                icon="layers"
                [title]="formData().use_tabs && !formData().tabs.length ? 'Agrega una pestaña primero' : 'No hay secciones'"
                [description]="formData().use_tabs && !formData().tabs.length ? 'Crea una pestaña para comenzar a agregar secciones.' : 'Agrega secciones para organizar los campos del formulario.'"
                [showActionButton]="!formData().use_tabs || formData().tabs.length > 0"
                actionButtonText="Agregar Sección"
                actionButtonIcon="plus"
                (actionClick)="addSection()"
              />
            }

            @for (section of activeSections(); track $index; let si = $index) {
              <ng-container
                *ngTemplateOutlet="
                  sectionCard;
                  context: {
                    $implicit: section,
                    si: si,
                    isChild: false,
                    parentIndex: -1,
                  }
                "
              ></ng-container>
            }

            <!-- Bloques fijos predefinidos (fuera de secciones y pestañas) -->
            @if (formData().entity_type === 'service_session') {
              <div
                class="rounded-xl p-4"
                style="background: var(--color-surface); border: 1px dashed var(--color-primary)"
              >
                <div class="flex items-center gap-2 mb-1">
                  <app-icon name="list-checks" [size]="16" color="var(--color-primary)"></app-icon>
                  <h3
                    class="text-sm font-semibold"
                    style="color: var(--color-text)"
                  >
                    Bloques fijos de Asignar
                  </h3>
                </div>
                <p
                  class="text-xs mb-3"
                  style="color: var(--color-text-muted)"
                >
                  Predefinidos de la recepción: aparecen en Asignar en este orden, fuera de las pestañas. Servicio y técnico son obligatorios salvo en las estaciones marcadas «Usar sin servicio» o «Usar sin responsable» (Configurar estación).
                </p>
                <div class="space-y-2">
                  <app-setting-toggle
                    label="Presupuesto del cliente"
                    description="Monto máximo que autoriza gastar"
                    [ngModel]="formData().checkin_show_budget"
                    (ngModelChange)="updateFormData('checkin_show_budget', $event)"
                  />
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <p class="text-xs font-semibold" style="color: var(--color-text)">Servicio</p>
                      <p class="text-[11px]" style="color: var(--color-text-muted)">Servicio inicial de la atención</p>
                    </div>
                    <span
                      class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                      style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                      >Según la estación</span
                    >
                  </div>
                  <app-setting-toggle
                    label="Productos de la cuenta"
                    description="Insumos que entran a la cuenta"
                    [ngModel]="formData().checkin_show_products"
                    (ngModelChange)="updateFormData('checkin_show_products', $event)"
                  />
                  <div class="flex items-center justify-between gap-2">
                    <div>
                      <p class="text-xs font-semibold" style="color: var(--color-text)">Técnico / Especialista asignado</p>
                      <p class="text-[11px]" style="color: var(--color-text-muted)">Personal de servicio que atiende</p>
                    </div>
                    <span
                      class="text-[11px] font-semibold px-2 py-0.5 rounded-full shrink-0"
                      style="color: var(--color-text-muted); border: 1px solid var(--color-border)"
                      >Según la estación</span
                    >
                  </div>
                  <app-setting-toggle
                    label="Notas"
                    description="Instrucciones y estado inicial"
                    [ngModel]="formData().checkin_show_notes"
                    (ngModelChange)="updateFormData('checkin_show_notes', $event)"
                  />
                </div>
              </div>
            }

            <!-- Add Section Button -->
            <div class="flex flex-col sm:flex-row gap-2">
              <app-button variant="outline" [fullWidth]="true" (clicked)="addSection()">
                <app-icon name="plus" [size]="16" slot="icon" ></app-icon>
                Agregar Sección
              </app-button>
              <app-button variant="primary" [fullWidth]="true" (clicked)="openSuggested()">
                <app-icon name="sparkles" [size]="16" slot="icon" ></app-icon>
                Campos sugeridos
              </app-button>
            </div>
          </div>

          <!-- Right Properties Panel (35%) -->
          <div
            class="lg:w-[35%] lg:min-w-[300px] lg:max-w-[420px] overflow-y-auto"
            style="border-left: 1px solid var(--color-border); background: var(--color-surface-secondary)"
          >
            <div class="p-4 space-y-4">
              <!-- Template Settings (always visible) -->
              <div>
                <h3
                  class="text-xs font-semibold uppercase tracking-wider mb-3"
                  style="color: var(--color-text-muted)"
                >
                  Configuración General
                </h3>
                <div class="space-y-3">
                  <div>
                    <label
                      class="block text-xs font-medium mb-1"
                      style="color: var(--color-text)"
                      >Nombre *</label
                    >
                    <div class="flex items-center gap-2">
                      <app-icon-picker
                        [value]="formData().icon"
                        (valueChange)="updateFormData('icon', $event)"
                        placeholder="Icono"
                      />
                      <div class="flex-1">
                        <app-input
                          [ngModel]="formData().name"
                          (ngModelChange)="updateFormData('name', $event)"
                          placeholder="Nombre de la plantilla"
                        />
                      </div>
                    </div>
                  </div>
                  <app-textarea
                    label="Descripción"
                    [ngModel]="formData().description"
                    (ngModelChange)="updateFormData('description', $event)"
                    [rows]="2"
                    placeholder="Descripción opcional"
                  />
                  <div class="grid grid-cols-2 gap-3">
                    <app-selector
                      label="Tipo de Entidad"
                      [ngModel]="formData().entity_type"
                      (ngModelChange)="onEntityTypeChange($event)"
                      [options]="entityTypeOptions"
                    />
                    <app-selector
                      label="Estado"
                      [ngModel]="formData().status"
                      (ngModelChange)="updateFormData('status', $event)"
                      [options]="statusOptions"
                    />
                  </div>
                  @if (formData().entity_type === 'service_session') {
                    <app-selector
                      label="Tipo de estación"
                      [ngModel]="formData().station_type || ''"
                      (ngModelChange)="updateFormData('station_type', $event || null)"
                      [options]="stationTypeOptions"
                    />
                  }
                  <app-setting-toggle
                    label="Por defecto en reservas"
                    description="Se usa en reservas de servicios sin plantilla propia."
                    [ngModel]="formData().is_default"
                    (ngModelChange)="updateFormData('is_default', $event)"
                  />
                  @if (canBeCrmDefault()) {
                    <app-setting-toggle
                      label="Predeterminada del CRM"
                      description="Es la planilla del cliente en el pipeline y en su ficha."
                      [ngModel]="formData().is_crm_default"
                      (ngModelChange)="updateFormData('is_crm_default', $event)"
                    />
                  }
                  <app-setting-toggle
                    label="Organizar con pestañas"
                    [ngModel]="formData().use_tabs"
                    (ngModelChange)="updateFormData('use_tabs', $event)"
                  />

                  <!-- Products -->
                  <div>
                    <label
                      class="block text-xs font-medium mb-1"
                      style="color: var(--color-text)"
                      >Productos Vinculados</label
                    >
                    @if (selectedProductIds().length > 0) {
                      <div class="flex flex-wrap gap-1.5 mb-2">
                        @for (pid of selectedProductIds(); track pid) {
                          <div
                            class="flex items-center gap-1 px-2 py-0.5 rounded-full text-xs"
                            style="background: var(--color-surface); color: var(--color-text)"
                          >
                            <span class="font-medium">{{
                              getProductName(pid)
                            }}</span>
                            <app-button variant="ghost" size="xsm" (clicked)="removeProduct(pid)">
                              <app-icon name="x" [size]="10" slot="icon" ></app-icon>
                            </app-button>
                          </div>
                        }
                      </div>
                    }
                    <app-selector
                      [ngModel]="''"
                      (ngModelChange)="onProductSelectByValue($event)"
                      [options]="getUnselectedProductOptions()"
                      placeholder="+ Vincular producto..."
                    />
                  </div>
                </div>
              </div>

              <div style="border-top: 1px solid var(--color-border)"></div>

              <!-- Contextual Properties -->
              @if (selection()) {
                <div>
                  <h3
                    class="text-xs font-semibold uppercase tracking-wider mb-3"
                    style="color: var(--color-text-muted)"
                  >
                    {{ selectionTypeLabel() }}
                  </h3>

                  <!-- Tab Properties -->
                  @if (selection()?.type === 'tab') {
                    <div class="space-y-3">
                      <app-input
                        label="Título"
                        [ngModel]="selectedTab()?.title"
                        (ngModelChange)="updateSelectedTab('title', $event)"
                      />
                      <div>
                        <label
                          class="block text-xs font-medium mb-1"
                          style="color: var(--color-text)"
                          >Icono</label
                        >
                        <app-icon-picker
                          [value]="selectedTab()?.icon || ''"
                          (valueChange)="updateSelectedTab('icon', $event)"
                          placeholder="Icono tab"
                        />
                      </div>
                      <p class="text-xs" style="color: var(--color-text-muted)">
                        {{ selectedTab()?.sections?.length || 0 }} secciones en
                        esta pestaña
                      </p>
                    </div>
                  }

                  <!-- Section Properties -->
                  @if (selection()?.type === 'section') {
                    <div class="space-y-3">
                      <app-input
                        label="Título"
                        [ngModel]="selectedSection()?.title"
                        (ngModelChange)="updateSelectedSection('title', $event)"
                      />
                      <app-textarea
                        label="Descripción"
                        [ngModel]="selectedSection()?.description"
                        (ngModelChange)="updateSelectedSection('description', $event)"
                        [rows]="2"
                        placeholder="Descripción de la sección"
                      />
                      <div>
                        <label
                          class="block text-xs font-medium mb-1"
                          style="color: var(--color-text)"
                          >Icono</label
                        >
                        <app-icon-picker
                          [value]="selectedSection()?.icon || ''"
                          (valueChange)="updateSelectedSection('icon', $event)"
                          placeholder="Icono sección"
                        />
                      </div>
                      <p class="text-xs" style="color: var(--color-text-muted)">
                        {{ selectedSection()?.items?.length || 0 }} campos
                        &middot;
                        {{ selectedSection()?.child_sections?.length || 0 }}
                        subsecciones
                      </p>
                    </div>
                  }

                  <!-- Item Properties -->
                  @if (selection()?.type === 'item') {
                    <div class="space-y-3">
                      <div>
                        <label
                          class="block text-xs font-medium mb-1"
                          style="color: var(--color-text)"
                          >Campo</label
                        >
                        <div
                          class="px-3 py-2 border rounded-lg text-sm"
                          style="border-color: var(--color-border); background: var(--color-surface); color: var(--color-text)"
                        >
                          {{
                            getFieldLabel(selectedItem()?.metadata_field_id!)
                          }}
                          <span
                            class="text-xs ml-1"
                            style="color: var(--color-text-muted)"
                          >
                            ({{
                              getFieldType(selectedItem()?.metadata_field_id!)
                            }})
                          </span>
                        </div>
                      </div>
                      <app-selector
                        label="Ancho"
                        [ngModel]="selectedItem()?.width"
                        (ngModelChange)="updateSelectedItem('width', $event)"
                        [options]="widthOptions"
                      />
                      <div>
                        <label
                          class="block text-xs font-medium mb-1"
                          style="color: var(--color-text)"
                          >Icono</label
                        >
                        <app-icon-picker
                          [value]="selectedItem()?.icon || ''"
                          (valueChange)="updateSelectedItem('icon', $event)"
                          placeholder="Icono campo"
                        />
                      </div>
                      <app-setting-toggle
                        label="Requerido"
                        [ngModel]="selectedItem()?.is_required"
                        (ngModelChange)="updateSelectedItem('is_required', $event)"
                      />
                      <app-setting-toggle
                        label="Incluir en resumen"
                        [ngModel]="selectedItem()?.include_in_summary"
                        (ngModelChange)="updateSelectedItem('include_in_summary', $event)"
                      />
                      @if (selectedDocsConfig(); as docs) {
                        <div
                          class="space-y-3 p-3 rounded-xl"
                          style="background: var(--color-surface); border: 1px solid var(--color-border)"
                        >
                          <div class="flex items-center gap-2">
                            <app-icon name="paperclip" [size]="14" color="var(--color-primary)"></app-icon>
                            <h4 class="text-xs font-semibold" style="color: var(--color-text)">
                              Configuración de documentos
                            </h4>
                          </div>
                          <app-setting-toggle
                            label="Permitir varios archivos"
                            [description]="docs.multiple ? 'Hasta ' + documentMaxFiles + ' archivos por respuesta.' : 'Solo un archivo por respuesta.'"
                            [ngModel]="docs.multiple"
                            (ngModelChange)="setDocsMultiple($event)"
                          />
                          <fieldset>
                            <legend class="block text-xs font-medium mb-1" style="color: var(--color-text)">
                              Tipos de archivo permitidos
                            </legend>
                            <div class="space-y-1">
                              @for (kind of documentKindOptions; track kind.key) {
                                <label class="flex items-center gap-2 text-sm cursor-pointer" style="color: var(--color-text)">
                                  <input
                                    type="checkbox"
                                    [checked]="docs.accept.includes(kind.key)"
                                    (change)="toggleDocsKind(kind.key)"
                                  />
                                  {{ kind.label }}
                                </label>
                              }
                            </div>
                          </fieldset>
                          <app-input
                            label="Tamaño máximo (MB)"
                            type="number"
                            [ngModel]="docs.max_size_mb"
                            (ngModelChange)="setDocsMaxSize($event)"
                            [placeholder]="'1 a ' + documentMaxSizeLimit"
                          />
                          <p class="text-[11px]" style="color: var(--color-text-muted)">
                            Máximo {{ documentMaxSizeLimit }} MB por archivo. Marca «Requerido» para que sea obligatorio.
                          </p>
                        </div>
                      }
                      <app-input
                        label="Texto de ayuda"
                        [ngModel]="selectedItem()?.help_text"
                        (ngModelChange)="updateSelectedItem('help_text', $event)"
                        placeholder="Texto de ayuda para el campo"
                      />
                      <app-input
                        label="Placeholder"
                        [ngModel]="selectedItem()?.placeholder"
                        (ngModelChange)="updateSelectedItem('placeholder', $event)"
                        placeholder="Placeholder del campo"
                      />
                    </div>
                  }
                </div>
              } @else {
                <app-empty-state
                  icon="mouse-pointer-click"
                  title="Sin selección"
                  description="Selecciona un elemento del canvas para ver sus propiedades."
                  [showActionButton]="false"
                />
              }
            </div>
          </div>
        }
      </div>

      <ng-template
        #sectionCard
        let-section
        let-si="si"
        let-isChild="isChild"
        let-parentIndex="parentIndex"
      >
        <div
          class="border rounded-xl mb-3 overflow-hidden transition-all"
          [class.ml-4]="isChild"
          [style.border-color]="
            isElementSelected('section', si, isChild, parentIndex)
              ? 'var(--color-primary)'
              : isChild
                ? 'color-mix(in srgb, var(--color-primary) 20%, transparent)'
                : 'var(--color-border)'
          "
          [style.border-left]="
            isChild
              ? '2px solid color-mix(in srgb, var(--color-primary) 20%, transparent)'
              : ''
          "
        >
          <!-- Section Header -->
          <div
            class="flex items-center gap-2 px-3 py-2.5 cursor-pointer"
            style="background: var(--color-surface-secondary)"
            (click)="
              toggleSection(si, isChild, parentIndex);
              selectSectionElement(si, isChild, parentIndex)
            "
          >
            <app-icon
              [name]="section.expanded ? 'chevron-down' : 'chevron-right'"
              [size]="14"
              color="var(--color-text-muted)"
            ></app-icon>
            <app-input
              class="flex-1"
              [ngModel]="section.title"
              (ngModelChange)="updateSectionTitle(si, $event, isChild, parentIndex)"
              placeholder="Nombre de la sección"
              (click)="$event.stopPropagation()"
            />
            @if (section.icon) {
              <app-icon
                [name]="section.icon"
                [size]="14"
                color="var(--color-text-muted)"
              ></app-icon>
            }
            <app-badge variant="neutral">{{ section.items.length }} campos</app-badge>
            <app-button
              variant="ghost"
              size="xsm"
              [disabled]="si === 0"
              (click)="$event.stopPropagation()"
              (clicked)="moveSection(si, -1, isChild, parentIndex)"
            >
              <app-icon name="arrow-up" [size]="14" slot="icon"></app-icon>
            </app-button>
            <app-button
              variant="ghost"
              size="xsm"
              [disabled]="si >= sectionCount(isChild, parentIndex) - 1"
              (click)="$event.stopPropagation()"
              (clicked)="moveSection(si, 1, isChild, parentIndex)"
            >
              <app-icon name="arrow-down" [size]="14" slot="icon"></app-icon>
            </app-button>
            <app-button
              variant="ghost"
              size="xsm"
              (click)="$event.stopPropagation()"
              (clicked)="duplicateSection(si, isChild, parentIndex)"
            >
              <app-icon name="copy" [size]="14" slot="icon"></app-icon>
            </app-button>
            <app-button
              variant="ghost"
              size="xsm"
              (click)="$event.stopPropagation()"
              (clicked)="isChild ? removeChildSection(parentIndex, si) : removeSection(si)"
            >
              <app-icon name="trash-2" [size]="14" slot="icon" style="color: var(--color-error)"></app-icon>
            </app-button>
          </div>

          <!-- Section Body (expandable) -->
          @if (section.expanded) {
            <div
              class="px-3 py-3 space-y-2"
              style="background: var(--color-surface)"
            >
              <!-- Items -->
              @if (section.items.length > 0) {
                <div class="space-y-1.5">
                  @for (item of section.items; track $index; let fi = $index) {
                    <div
                      class="flex items-center gap-2 px-3 py-2 rounded-lg text-xs cursor-pointer transition-colors"
                      [style.background]="
                        isItemSelected(si, fi, isChild, parentIndex)
                          ? 'color-mix(in srgb, var(--color-primary) 10%, transparent)'
                          : 'var(--color-surface-secondary)'
                      "
                      [style.border]="
                        isItemSelected(si, fi, isChild, parentIndex)
                          ? '1px solid var(--color-primary)'
                          : '1px solid transparent'
                      "
                      (click)="selectItem(si, fi, isChild, parentIndex)"
                    >
                      <span class="opacity-50">{{
                        getFieldType(item.metadata_field_id)
                      }}</span>
                      <span
                        class="font-medium flex-1"
                        style="color: var(--color-text)"
                        >{{ getFieldLabel(item.metadata_field_id) }}</span
                      >
                      <app-badge variant="neutral">{{ item.width }}%</app-badge>
                      @if (item.is_required) {
                        <app-badge variant="error">Req</app-badge>
                      }
                      <app-button
                        variant="ghost"
                        size="xsm"
                        [disabled]="fi === 0"
                        (click)="$event.stopPropagation()"
                        (clicked)="moveItem(si, fi, -1, isChild, parentIndex)"
                      >
                        <app-icon name="arrow-up" [size]="12" slot="icon"></app-icon>
                      </app-button>
                      <app-button
                        variant="ghost"
                        size="xsm"
                        [disabled]="fi >= section.items.length - 1"
                        (click)="$event.stopPropagation()"
                        (clicked)="moveItem(si, fi, 1, isChild, parentIndex)"
                      >
                        <app-icon name="arrow-down" [size]="12" slot="icon"></app-icon>
                      </app-button>
                      <app-button
                        variant="ghost"
                        size="xsm"
                        (click)="$event.stopPropagation()"
                        (clicked)="isChild ? removeFieldFromChildSection(parentIndex, si, fi) : removeFieldFromSection(si, fi)"
                      >
                        <app-icon name="x" [size]="12" slot="icon" ></app-icon>
                      </app-button>
                    </div>
                  }
                </div>
              } @else {
                <p
                  class="text-xs py-2 text-center"
                  style="color: var(--color-text-muted)"
                >
                  Sin campos asignados
                </p>
              }

              <!-- Add field dropdown + crear campo nuevo sin salir del editor -->
              <div class="flex flex-col sm:flex-row sm:items-start gap-2">
                @if (
                  getAvailableFieldsForSection(si, isChild, parentIndex).length >
                  0
                ) {
                  <div class="flex-1 min-w-0">
                    <app-selector
                      [ngModel]="''"
                      (ngModelChange)="isChild ? onFieldSelectByValue(parentIndex, si, $event) : onFieldSelectByValue(-1, si, $event)"
                      [options]="getFieldOptionsForSection(si, isChild, parentIndex)"
                      placeholder="+ Agregar campo existente..."
                    />
                  </div>
                }
                <app-button variant="outline" size="sm" (clicked)="openCreateField(isChild ? parentIndex : -1, si)">
                  <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                  Crear campo
                </app-button>
              </div>

              <!-- Child Sections -->
              @if (!isChild) {
                @for (
                  child of section.child_sections;
                  track $index;
                  let ci = $index
                ) {
                  <ng-container
                    *ngTemplateOutlet="
                      sectionCard;
                      context: {
                        $implicit: child,
                        si: ci,
                        isChild: true,
                        parentIndex: si,
                      }
                    "
                  ></ng-container>
                }

                <app-button variant="ghost" size="sm" (clicked)="addChildSection(si)">
                  <app-icon name="plus" [size]="12" slot="icon" ></app-icon>
                  Subsección
                </app-button>
              }
            </div>
          }
        </div>
      </ng-template>
    }
    @if (fieldModalTarget()) {
      <app-field-modal
        [defaultEntityType]="formData().entity_type"
        (save)="onCreateField($event)"
        (close)="fieldModalTarget.set(null)"
      />
    }

    @if (exportOpen()) {
      <app-modal [isOpen]="true" (isOpenChange)="!$event && exportOpen.set(false)" title="Exportar plantilla (JSON)" subtitle="Versión guardada de la plantilla. Puedes importarla en otra tienda con «Crear desde JSON»." size="lg">
        <textarea
          readonly
          rows="16"
          class="w-full p-3 rounded-xl text-xs font-mono"
          style="border: 1px solid var(--color-border); background: var(--color-surface-secondary); color: var(--color-text)"
          aria-label="JSON de la plantilla"
          [value]="exportText()"
        ></textarea>
        <div slot="footer" class="flex flex-col sm:flex-row justify-end gap-2">
          <app-button variant="outline" (clicked)="exportOpen.set(false)">Cerrar</app-button>
          <app-button variant="outline" (clicked)="copyExport()">
            <app-icon name="copy" [size]="16" slot="icon"></app-icon>
            Copiar
          </app-button>
          <app-button variant="primary" (clicked)="downloadExport()">
            <app-icon name="download" [size]="16" slot="icon"></app-icon>
            Descargar .json
          </app-button>
        </div>
      </app-modal>
    }

    @if (showSuggested()) {
      <app-modal [isOpen]="true" (isOpenChange)="!$event && showSuggested.set(false)" title="Campos sugeridos" subtitle="Marca los que quieres pedir; se crean si no existen y se agregan a la primera sección" size="lg">
        <div class="space-y-4">
          @for (group of suggestedGroups; track group.title) {
            <div>
              <h4 class="text-xs font-bold uppercase tracking-wider text-[var(--color-text-secondary)] mb-2">{{ group.title }}</h4>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                @for (f of group.fields; track f.field_key) {
                  <label class="flex items-start gap-2 p-2 rounded-lg border border-[var(--color-border)] cursor-pointer text-sm">
                    <input type="checkbox" class="mt-1" [checked]="suggestedPicked().has(f.field_key)" (change)="toggleSuggested(f.field_key)" />
                    <span>
                      <span class="font-semibold text-[var(--color-text-primary)]">{{ f.label }}</span>
                      <span class="block text-xs text-[var(--color-text-secondary)]">{{ f.hint }}</span>
                    </span>
                  </label>
                }
              </div>
            </div>
          }
        </div>
        <div slot="footer" class="flex justify-end gap-2">
          <app-button variant="outline" (clicked)="showSuggested.set(false)">Cancelar</app-button>
          <app-button variant="primary" [disabled]="!suggestedPicked().size" [loading]="addingSuggested()" (clicked)="applySuggested()">
            Agregar {{ suggestedPicked().size }} campo(s)
          </app-button>
        </div>
      </app-modal>
    }
  `,
})
export class TemplateEditorComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private templatesService = inject(DataCollectionTemplatesService);
  private fieldsService = inject(MetadataFieldsService);
  private toastService = inject(ToastService);
  private http = inject(HttpClient);

  template = signal<DataCollectionTemplate | null>(null);
  loading = signal(true);
  /** True while the route is `templates/new/edit` and nothing was saved yet. */
  isNew = signal(false);
  saving = signal(false);
  availableFields = signal<MetadataField[]>([]);
  availableProducts = signal<any[]>([]);
  activeTabIndex = signal(0);
  selectedProductIds = signal<number[]>([]);
  selection = signal<Selection | null>(null);
  showPreview = signal(false);
  previewStep = signal(0);
  getItemWidth = getItemWidth;

  // Options for selectors
  entityTypeOptions = [
    { value: 'customer', label: 'Cliente' },
    { value: 'booking', label: 'Reserva' },
    { value: 'order', label: 'Orden' },
    { value: 'service_session', label: 'Atención de servicio' },
  ];

  statusOptions = [
    { value: 'active', label: 'Activo' },
    { value: 'inactive', label: 'Inactivo' },
    { value: 'archived', label: 'Archivado' },
  ];

  widthOptions = [
    { value: '100', label: '100%' },
    { value: '75', label: '75%' },
    { value: '50', label: '50%' },
    { value: '33', label: '33%' },
    { value: '25', label: '25%' },
  ];

  formData = signal<{
    name: string;
    description: string;
    icon: string;
    entity_type: string;
    station_type: string | null;
    status: string;
    is_default: boolean;
    is_crm_default: boolean;
    checkin_show_budget: boolean;
    checkin_show_products: boolean;
    checkin_show_notes: boolean;
    use_tabs: boolean;
    tabs: TabForm[];
    sections: SectionForm[];
  }>({
    name: '',
    description: '',
    icon: '',
    entity_type: 'booking',
    station_type: null,
    status: 'active',
    is_default: false,
    is_crm_default: false,
    checkin_show_budget: true,
    checkin_show_products: true,
    checkin_show_notes: true,
    use_tabs: false,
    tabs: [],
    sections: [],
  });

  templateName = computed(() => this.formData().name || 'Nueva plantilla');
  /** Same rule as the backend (DCOL_CRM_001): active customer templates only. */
  readonly canBeCrmDefault = computed(
    () => this.formData().entity_type === 'customer' && this.formData().status === 'active',
  );

  /**
   * Pantalla que abrió el editor (p. ej. Estaciones de servicio al diseñar la
   * plantilla de una estación): Volver y Guardar regresan ahí. Solo rutas internas
   * del panel, para no convertir el parámetro en una redirección abierta.
   */
  readonly returnTo = signal<string | null>(null);
  /** returnTo partido en ruta + query: routerLink codificaría el "?" dentro de la ruta. */
  readonly returnPath = computed(() => (this.returnTo() ?? '/admin/data-collection/templates').split('?')[0]);
  readonly returnQuery = computed<Record<string, string> | undefined>(() => {
    const query = this.returnTo()?.split('?')[1];
    return query ? Object.fromEntries(new URLSearchParams(query)) : undefined;
  });

  previewSteps = computed(() => {
    const fd = this.formData();
    if (fd.use_tabs && fd.tabs.length > 0) {
      return fd.tabs
        .map((tab) => ({
          title: tab.title,
          icon: tab.icon,
          sections: tab.sections.filter(
            (s) => s.items.length > 0 || s.child_sections?.length,
          ),
        }))
        .filter((tab) => tab.sections.length > 0);
    }
    const sections = fd.sections.filter(
      (s) => s.items.length > 0 || s.child_sections?.length,
    );
    if (sections.length === 0) return [];
    return [{ title: fd.name || 'Formulario', icon: '', sections }];
  });

  headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'save',
      label: 'Guardar',
      variant: 'primary',
      icon: 'save',
      loading: this.saving(),
      disabled: !this.formData().name,
    },
    {
      id: 'preview',
      label: this.showPreview() ? 'Cerrar Previa' : 'Vista Previa',
      variant: 'outline',
      icon: this.showPreview() ? 'pencil' : 'eye',
    },
    // Only a saved template can be exported (the JSON is built from the loaded copy).
    ...(this.template()
      ? [{ id: 'export', label: 'Exportar JSON', variant: 'outline' as const, icon: 'download' }]
      : []),
  ]);

  activeSections = computed<SectionForm[]>(() => {
    const fd = this.formData();
    if (fd.use_tabs && fd.tabs.length) {
      return fd.tabs[this.activeTabIndex()]?.sections || [];
    }
    return fd.sections;
  });

  selectionTypeLabel = computed(() => {
    const s = this.selection();
    if (!s) return '';
    if (s.type === 'tab') return 'Propiedades de Pestaña';
    if (s.type === 'section') return 'Propiedades de Sección';
    return 'Propiedades del Campo';
  });

  selectedTab = computed<TabForm | null>(() => {
    const s = this.selection();
    if (s?.type !== 'tab') return null;
    return this.formData().tabs[s.tabIndex!] ?? null;
  });

  selectedSection = computed<SectionForm | null>(() => {
    const s = this.selection();
    if (s?.type !== 'section') return null;
    return this.resolveSection(s);
  });

  selectedItem = computed<ItemForm | null>(() => {
    const s = this.selection();
    if (s?.type !== 'item') return null;
    const section = this.resolveSection(s);
    return section?.items[s.itemIndex!] ?? null;
  });

  // Computed for scrollable tabs
  readonly editorTabsList = computed<ScrollableTab[]>(() =>
    this.formData().tabs.map((tab, i) => ({
      id: String(i),
      label: tab.title || `Pestaña ${i + 1}`,
      icon: tab.icon || undefined,
    }))
  );

  readonly activeTabId = computed(() => String(this.activeTabIndex()));

  ngOnInit() {
    const returnTo = this.route.snapshot.queryParamMap.get('returnTo');
    if (isPanelReturnUrl(returnTo)) this.returnTo.set(returnTo);
    const rawId = this.route.snapshot.paramMap.get('id');
    if (rawId === 'new') {
      this.isNew.set(true);
      this.loading.set(false);
      this.loadAvailableFields();
      this.loadAvailableProducts();
      return;
    }
    const id = Number(rawId);
    if (!id) {
      this.toastService.error('ID de plantilla no válido');
      this.router.navigate(['/admin/data-collection/templates']);
      return;
    }

    this.templatesService.getOne(id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (t) => {
        this.template.set(t);
        this.initFormData(t);
        // Plantilla guía de estación (borrador) abierta desde Estaciones: al guardarla
        // queda activa y ya se puede elegir al crear estaciones.
        if (this.returnTo() && t.status === 'inactive' && t.entity_type === 'service_session') {
          this.updateFormData('status', 'active');
        }
        this.loading.set(false);
      },
      error: (err) => {
        this.toastService.error(extractApiErrorMessage(err));
        this.loading.set(false);
        this.router.navigate(['/admin/data-collection/templates']);
      },
    });

    this.loadAvailableFields();
    this.loadAvailableProducts();
  }

  private initFormData(t: DataCollectionTemplate) {
    if (t.tabs?.length) {
      this.formData.set({
        name: t.name,
        description: t.description || '',
        icon: t.icon || '',
        entity_type: t.entity_type,
        station_type: t.station_type ?? null,
        status: t.status,
        is_default: t.is_default,
        is_crm_default: t.is_crm_default ?? false,
        checkin_show_budget: t.checkin_show_budget ?? true,
        checkin_show_products: t.checkin_show_products ?? true,
        checkin_show_notes: t.checkin_show_notes ?? true,
        use_tabs: true,
        tabs: t.tabs.map((tab) => ({
          id: tab.id,
          title: tab.title,
          icon: tab.icon || '',
          sort_order: tab.sort_order,
          sections: (tab.sections || []).map((s) => this.mapSectionForm(s)),
        })),
        sections: [],
      });
    } else {
      this.formData.set({
        name: t.name,
        description: t.description || '',
        icon: t.icon || '',
        entity_type: t.entity_type,
        station_type: t.station_type ?? null,
        status: t.status,
        is_default: t.is_default,
        is_crm_default: t.is_crm_default ?? false,
        checkin_show_budget: t.checkin_show_budget ?? true,
        checkin_show_products: t.checkin_show_products ?? true,
        checkin_show_notes: t.checkin_show_notes ?? true,
        use_tabs: false,
        tabs: [],
        sections: (t.sections || []).map((s) => this.mapSectionForm(s)),
      });
    }
    this.selectedProductIds.set((t.products || []).map((p) => p.product.id));
  }

  private mapSectionForm(s: TemplateSection): SectionForm {
    return {
      id: s.id,
      title: s.title,
      description: s.description || '',
      icon: s.icon || '',
      sort_order: s.sort_order,
      expanded: true,
      items: (s.items || []).map((i) => ({
        metadata_field_id: i.metadata_field_id,
        sort_order: i.sort_order,
        is_required: i.is_required,
        include_in_summary: i.include_in_summary ?? false,
        width: i.width || '100',
        icon: i.icon || '',
        help_text: i.help_text || '',
        placeholder: i.placeholder || '',
        validation_rules: i.validation_rules ?? null,
      })),
      child_sections: (s.child_sections || []).map((cs) =>
        this.mapSectionForm(cs),
      ),
    };
  }

  private resolveSection(s: Selection): SectionForm | null {
    const fd = this.formData();
    let sections: SectionForm[];
    if (
      s.childSectionIndex !== undefined &&
      s.childSectionIndex !== null &&
      s.childSectionIndex >= 0
    ) {
      const parent = this.getSectionsList(fd)[s.sectionIndex!];
      return parent?.child_sections?.[s.childSectionIndex!] ?? null;
    }
    sections = this.getSectionsList(fd);
    return sections[s.sectionIndex!] ?? null;
  }

  private getSectionsList(fd: {
    use_tabs: boolean;
    tabs: TabForm[];
    sections: SectionForm[];
  }): SectionForm[] {
    if (fd.use_tabs && fd.tabs.length) {
      return fd.tabs[this.activeTabIndex()]?.sections || [];
    }
    return fd.sections;
  }

  private mutateActiveSections(updater: (sections: SectionForm[]) => void) {
    this.formData.update((fd) => {
      const copy = { ...fd };
      if (copy.use_tabs && copy.tabs.length) {
        const tabs = [...copy.tabs];
        const ti = this.activeTabIndex();
        tabs[ti] = { ...tabs[ti], sections: [...tabs[ti].sections] };
        updater(tabs[ti].sections);
        copy.tabs = tabs;
      } else {
        copy.sections = [...copy.sections];
        updater(copy.sections);
      }
      return copy;
    });
  }

  // --- Header Actions ---

  onHeaderAction(id: string) {
    if (id === 'save') this.save();
    if (id === 'preview') this.togglePreview();
    if (id === 'export') this.openExport();
  }

  private goBackIfRequested(): void {
    const target = this.returnTo();
    if (target) this.router.navigateByUrl(target);
  }

  save() {
    const fd = this.formData();
    if (!fd.name) return;
    this.saving.set(true);

    const t = this.template();
    const payload: any = {
      name: fd.name,
      description: fd.description,
      icon: fd.icon || undefined,
      entity_type: fd.entity_type,
      station_type: fd.entity_type === 'service_session' ? fd.station_type || null : undefined,
      status: fd.status,
      is_default: fd.is_default,
      // Only an active customer template can be the CRM default: archiving or
      // deactivating it from here sends false, so the backend unmarks it.
      is_crm_default:
        fd.entity_type === 'customer' && fd.status === 'active' ? fd.is_crm_default : false,
      checkin_show_budget: fd.entity_type === 'service_session' ? fd.checkin_show_budget : undefined,
      checkin_show_products: fd.entity_type === 'service_session' ? fd.checkin_show_products : undefined,
      checkin_show_notes: fd.entity_type === 'service_session' ? fd.checkin_show_notes : undefined,
    };

    if (fd.use_tabs && fd.tabs.length) {
      payload.tabs = fd.tabs.map((tab) => ({
        ...tab,
        sections: tab.sections.map((s) => this.cleanSectionForPayload(s)),
      }));
    } else {
      payload.sections = fd.sections.map((s) => this.cleanSectionForPayload(s));
    }

    const productIds = this.selectedProductIds();

    if (!t) {
      this.createTemplate(payload, productIds);
      return;
    }

    this.templatesService.update(t.id, payload).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        if (productIds.length >= 0) {
          this.templatesService.assignProducts(t.id, productIds).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
            next: () => {
              this.saving.set(false);
              this.toastService.success('Plantilla actualizada');
              this.goBackIfRequested();
            },
            error: () => {
              this.saving.set(false);
              this.toastService.warning(
                'Plantilla guardada, pero error asignando productos',
              );
            },
          });
        } else {
          this.saving.set(false);
          this.toastService.success('Plantilla actualizada');
        }
      },
      error: (err) => {
        this.saving.set(false);
        this.toastService.error(extractApiErrorMessage(err));
      },
    });
  }

  private createTemplate(payload: any, productIds: number[]) {
    this.templatesService.create(payload).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (created) => {
        // From now on this editor behaves as an existing template, so next saves update it.
        this.template.set(created);
        this.isNew.set(false);
        const finish = () => {
          this.saving.set(false);
          if (this.returnTo()) {
            this.goBackIfRequested();
            return;
          }
          this.router.navigate(['/admin', 'data-collection', 'templates', created.id, 'edit'], {
            replaceUrl: true,
          });
        };
        if (productIds.length === 0) {
          this.toastService.success('Plantilla creada');
          finish();
          return;
        }
        this.templatesService.assignProducts(created.id, productIds).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
          next: () => {
            this.toastService.success('Plantilla creada');
            finish();
          },
          error: () => {
            this.toastService.warning('Plantilla guardada, pero error asignando productos');
            finish();
          },
        });
      },
      error: (err) => {
        this.saving.set(false);
        this.toastService.error(extractApiErrorMessage(err));
      },
    });
  }

  private cleanSectionForPayload(s: SectionForm): any {
    return {
      title: s.title,
      description: s.description,
      icon: s.icon,
      sort_order: s.sort_order,
      items: s.items.map((i) => ({
        metadata_field_id: i.metadata_field_id,
        sort_order: i.sort_order,
        is_required: i.is_required,
        include_in_summary: i.include_in_summary,
        width: i.width,
        icon: i.icon,
        help_text: i.help_text,
        placeholder: i.placeholder,
        // Without this the documents config (and any other rule) was lost on save.
        validation_rules: i.validation_rules ?? undefined,
      })),
      child_sections: (s.child_sections || []).map((cs) =>
        this.cleanSectionForPayload(cs),
      ),
    };
  }

  preview() {
    if (this.previewSteps().length === 0) {
      this.toastService.info('La plantilla no tiene campos para previsualizar');
      return;
    }
    this.previewStep.set(0);
    this.showPreview.set(true);
  }

  togglePreview() {
    if (this.showPreview()) {
      this.showPreview.set(false);
    } else {
      // Sin campos también se abre: la vista previa explica qué agregar.
      this.previewStep.set(0);
      this.showPreview.set(true);
    }
  }

  nextPreviewStep() {
    this.previewStep.update((s) =>
      Math.min(s + 1, this.previewSteps().length - 1),
    );
  }

  prevPreviewStep() {
    this.previewStep.update((s) => Math.max(0, s - 1));
  }

  previewProgressPercent(): number {
    const steps = this.previewSteps();
    if (steps.length <= 1) return 100;
    return Math.round(((this.previewStep() + 1) / steps.length) * 100);
  }

  resolveField(fieldId: number): MetadataField | null {
    return this.availableFields().find((f) => f.id === fieldId) || null;
  }

  /** ¿Esta sección (o sus hijas) trae campos que se guardan en el perfil del cliente? */
  private sectionHasCustomerField(section: SectionForm): boolean {
    for (const item of section.items ?? []) {
      if (this.resolveField(item.metadata_field_id)?.entity_type === 'customer') return true;
    }
    for (const child of section.child_sections ?? []) {
      if (this.sectionHasCustomerField(child)) return true;
    }
    return false;
  }

  /**
   * En plantillas de estación, la recepción (Asignar) muestra el buscador de
   * cliente registrado una sola vez, arriba de los campos de cliente. La vista
   * previa lo refleja para que diseñar sea WYSIWYG.
   */
  showCustomerFinderBefore(step: { sections: SectionForm[] }, index: number): boolean {
    if (this.formData().entity_type !== 'service_session') return false;
    const sections = step.sections ?? [];
    if (!sections[index] || !this.sectionHasCustomerField(sections[index])) return false;
    return !sections.slice(0, index).some((s) => this.sectionHasCustomerField(s));
  }

  /**
   * Bloques fijos de la recepción (Asignar): en plantillas de estación la
   * vista previa los muestra una sola vez, al final del último paso, con su
   * marca de requerido/opcional para que diseñar sea WYSIWYG.
   */
  showFixedCheckinBlocks(): boolean {
    if (this.formData().entity_type !== 'service_session') return false;
    const steps = this.previewSteps();
    if (steps.length === 0) return true;
    return this.previewStep() >= steps.length - 1;
  }

  /** Nombres de los bloques fijos ocultos en Asignar según los toggles (previa). */
  hiddenCheckinBlocks = computed(() => {
    const fd = this.formData();
    const hidden: string[] = [];
    if (!fd.checkin_show_budget) hidden.push('presupuesto');
    if (!fd.checkin_show_products) hidden.push('productos');
    if (!fd.checkin_show_notes) hidden.push('notas');
    return hidden;
  });

  // --- Form Data Updates ---

  updateFormData(key: string, value: any) {
    this.formData.update((fd) => ({ ...fd, [key]: value }));
  }

  onEntityTypeChange(value: string) {
    this.formData.update((fd) => ({
      ...fd,
      entity_type: value,
      is_crm_default: value === 'customer' ? fd.is_crm_default : false,
    }));
  }

  // --- Tab Management ---

  selectTab(index: number) {
    this.activeTabIndex.set(index);
    this.selection.set({ type: 'tab', tabIndex: index });
  }

  selectTabById(tabId: string): void {
    this.selectTab(Number(tabId));
  }

  addTab() {
    this.formData.update((fd) => ({
      ...fd,
      tabs: [
        ...fd.tabs,
        {
          title: '',
          icon: '',
          sort_order: fd.tabs.length,
          sections: [],
        },
      ],
    }));
    this.activeTabIndex.set(this.formData().tabs.length - 1);
  }

  removeTab(index: number) {
    this.formData.update((fd) => {
      const tabs = fd.tabs.filter((_, i) => i !== index);
      tabs.forEach((t, i) => (t.sort_order = i));
      return { ...fd, tabs };
    });
    const ati = this.activeTabIndex();
    if (ati >= this.formData().tabs.length) {
      this.activeTabIndex.set(Math.max(0, this.formData().tabs.length - 1));
    }
  }

  updateTabTitle(tabIndex: number, title: string) {
    this.formData.update((fd) => {
      const tabs = [...fd.tabs];
      tabs[tabIndex] = { ...tabs[tabIndex], title };
      return { ...fd, tabs };
    });
  }

  updateSelectedTab(key: string, value: any) {
    const s = this.selection();
    if (!s || s.type !== 'tab') return;
    this.formData.update((fd) => {
      const tabs = [...fd.tabs];
      tabs[s.tabIndex!] = { ...tabs[s.tabIndex!], [key]: value };
      return { ...fd, tabs };
    });
  }

  // --- Section Management ---

  addSection() {
    this.mutateActiveSections((sections) => {
      sections.push({
        title: '',
        description: '',
        icon: '',
        sort_order: sections.length,
        items: [],
        child_sections: [],
        expanded: true,
      });
    });
  }

  removeSection(index: number) {
    this.mutateActiveSections((sections) => {
      sections.splice(index, 1);
      sections.forEach((s, i) => (s.sort_order = i));
    });
    this.clearSelectionIfMatches('section', index);
  }

  addChildSection(sectionIndex: number) {
    this.mutateActiveSections((sections) => {
      const section = {
        ...sections[sectionIndex],
        child_sections: [...sections[sectionIndex].child_sections],
      };
      section.child_sections.push({
        title: '',
        description: '',
        icon: '',
        sort_order: section.child_sections.length,
        items: [],
        child_sections: [],
        expanded: true,
      });
      sections[sectionIndex] = section;
    });
  }

  removeChildSection(parentIndex: number, childIndex: number) {
    this.mutateActiveSections((sections) => {
      const parent = {
        ...sections[parentIndex],
        child_sections: [...sections[parentIndex].child_sections],
      };
      parent.child_sections.splice(childIndex, 1);
      parent.child_sections.forEach((cs, i) => (cs.sort_order = i));
      sections[parentIndex] = parent;
    });
  }

  toggleSection(si: number, isChild: boolean, parentIndex: number) {
    this.mutateActiveSections((sections) => {
      if (isChild && parentIndex >= 0) {
        const parent = {
          ...sections[parentIndex],
          child_sections: [...sections[parentIndex].child_sections],
        };
        const child = {
          ...parent.child_sections[si],
          expanded: !parent.child_sections[si].expanded,
        };
        parent.child_sections[si] = child;
        sections[parentIndex] = parent;
      } else {
        sections[si] = { ...sections[si], expanded: !sections[si].expanded };
      }
    });
  }

  updateSectionTitle(
    si: number,
    title: string,
    isChild: boolean,
    parentIndex: number,
  ) {
    this.mutateActiveSections((sections) => {
      if (isChild && parentIndex >= 0) {
        const parent = {
          ...sections[parentIndex],
          child_sections: [...sections[parentIndex].child_sections],
        };
        parent.child_sections[si] = { ...parent.child_sections[si], title };
        sections[parentIndex] = parent;
      } else {
        sections[si] = { ...sections[si], title };
      }
    });
  }

  updateSelectedSection(key: string, value: any) {
    const s = this.selection();
    if (!s || s.type !== 'section') return;
    this.mutateActiveSections((sections) => {
      if (s.childSectionIndex !== undefined && s.childSectionIndex >= 0) {
        const parent = {
          ...sections[s.sectionIndex!],
          child_sections: [...sections[s.sectionIndex!].child_sections],
        };
        parent.child_sections[s.childSectionIndex] = {
          ...parent.child_sections[s.childSectionIndex],
          [key]: value,
        };
        sections[s.sectionIndex!] = parent;
      } else {
        sections[s.sectionIndex!] = {
          ...sections[s.sectionIndex!],
          [key]: value,
        };
      }
    });
  }

  /** Siblings count of a section (top level or inside its parent). */
  sectionCount(isChild: boolean, parentIndex: number): number {
    const list = this.getSectionsList(this.formData());
    return isChild ? (list[parentIndex]?.child_sections?.length ?? 0) : list.length;
  }

  /** Moves a section one place up (-1) or down (+1) among its siblings and keeps it selected. */
  moveSection(si: number, delta: -1 | 1, isChild: boolean, parentIndex: number) {
    const to = si + delta;
    if (to < 0 || to >= this.sectionCount(isChild, parentIndex)) return;
    this.mutateActiveSections((sections) => {
      if (isChild && parentIndex >= 0) {
        const parent = { ...sections[parentIndex] };
        parent.child_sections = reindexSortOrder(moveInList(parent.child_sections, si, to));
        sections[parentIndex] = parent;
      } else {
        sections.splice(0, sections.length, ...reindexSortOrder(moveInList(sections, si, to)));
      }
    });
    this.selectSectionElement(to, isChild, parentIndex);
  }

  /**
   * Duplicates a section's structure (title, description, icon, subsections)
   * right after it, without fields: a field can appear only once per template.
   */
  duplicateSection(si: number, isChild: boolean, parentIndex: number) {
    this.mutateActiveSections((sections) => {
      if (isChild && parentIndex >= 0) {
        const parent = { ...sections[parentIndex], child_sections: [...sections[parentIndex].child_sections] };
        parent.child_sections.splice(si + 1, 0, duplicateSectionStructure(parent.child_sections[si]));
        parent.child_sections = reindexSortOrder(parent.child_sections);
        sections[parentIndex] = parent;
      } else {
        sections.splice(si + 1, 0, duplicateSectionStructure(sections[si]));
        sections.splice(0, sections.length, ...reindexSortOrder(sections));
      }
    });
    this.selectSectionElement(si + 1, isChild, parentIndex);
    this.toastService.info('Sección duplicada sin campos: cada campo solo puede estar una vez en la plantilla.', undefined, 5000);
  }

  /** Moves a field one place up (-1) or down (+1) inside its section and keeps it selected. */
  moveItem(si: number, fi: number, delta: -1 | 1, isChild: boolean, parentIndex: number) {
    const to = fi + delta;
    const list = this.getSectionsList(this.formData());
    const owner = isChild ? list[parentIndex]?.child_sections?.[si] : list[si];
    if (!owner || to < 0 || to >= owner.items.length) return;
    this.mutateActiveSections((sections) => {
      const reorder = (section: SectionForm): SectionForm =>
        to < 0 || to >= section.items.length
          ? section
          : { ...section, items: reindexSortOrder(moveInList(section.items, fi, to)) };
      if (isChild && parentIndex >= 0) {
        const parent = { ...sections[parentIndex], child_sections: [...sections[parentIndex].child_sections] };
        parent.child_sections[si] = reorder(parent.child_sections[si]);
        sections[parentIndex] = parent;
      } else {
        sections[si] = reorder(sections[si]);
      }
    });
    this.selectItem(si, to, isChild, parentIndex);
  }

  // --- Documents field config (item properties panel) ---

  readonly documentKindOptions = DOCUMENT_KIND_KEYS.map((key) => ({ key, label: DOCUMENT_KINDS[key].label }));
  readonly documentMaxSizeLimit = DOCUMENT_MAX_SIZE_MB_LIMIT;
  readonly documentMaxFiles = DOCUMENT_MAX_FILES;

  /** Documents config of the selected item, or null when it is not a documents field. */
  readonly selectedDocsConfig = computed(() => {
    const item = this.selectedItem();
    if (!item || this.getFieldType(item.metadata_field_id) !== 'file') return null;
    return resolveItemDocumentConfig(item.validation_rules);
  });

  setDocsMultiple(multiple: boolean) {
    this.patchSelectedDocs({ multiple });
  }

  toggleDocsKind(kind: DocumentKind) {
    const config = this.selectedDocsConfig();
    if (!config) return;
    this.patchSelectedDocs({ accept: toggleAcceptedKind(config.accept, kind) });
  }

  setDocsMaxSize(value: string | number | null) {
    // Ignore the transient empty value while the user retypes the number.
    if (value === '' || value === null) return;
    const size = Number(value);
    if (!Number.isFinite(size)) return;
    this.patchSelectedDocs({ max_size_mb: size });
  }

  private patchSelectedDocs(patch: Partial<ReturnType<typeof resolveDocumentConfig>>) {
    const item = this.selectedItem();
    if (!item) return;
    this.updateSelectedItem('validation_rules', patchDocumentsRules(item.validation_rules, patch));
  }

  // --- Export JSON ---

  readonly exportOpen = signal(false);
  readonly exportText = signal('');

  openExport() {
    const t = this.template();
    if (!t) return;
    this.exportText.set(JSON.stringify(templateToJson(t), null, 2));
    this.exportOpen.set(true);
  }

  async copyExport() {
    const ok = await copyTextToClipboard(this.exportText());
    if (ok) this.toastService.success('JSON copiado');
    else this.toastService.error('No se pudo copiar; selecciona el texto y cópialo manualmente.');
  }

  downloadExport() {
    downloadTextFile(templateJsonFilename(this.template()?.name), this.exportText());
  }

  // --- Item/Field Management ---

  onFieldSelect(sectionIndex: number, event: Event) {
    const select = event.target as HTMLSelectElement;
    const fieldId = parseInt(select.value, 10);
    if (fieldId) {
      this.addFieldToSection(sectionIndex, fieldId);
      select.value = '';
    }
  }

  onFieldSelectChild(parentIndex: number, childIndex: number, event: Event) {
    const select = event.target as HTMLSelectElement;
    const fieldId = parseInt(select.value, 10);
    if (fieldId) {
      this.addFieldToChildSection(parentIndex, childIndex, fieldId);
      select.value = '';
    }
  }

  onFieldSelectByValue(parentIndex: number, sectionIndex: number, value: string | number | null) {
    const fieldId = parseInt(String(value), 10);
    if (!fieldId) return;
    const list = this.getSectionsList(this.formData());
    const target = parentIndex >= 0 ? list[parentIndex]?.child_sections?.[sectionIndex] : list[sectionIndex];
    const newIndex = target?.items.length ?? 0;
    if (parentIndex >= 0) {
      this.addFieldToChildSection(parentIndex, sectionIndex, fieldId);
    } else {
      this.addFieldToSection(sectionIndex, fieldId);
    }
    // Select the new field so its properties (width, required, documents…) are one step away.
    this.selectItem(sectionIndex, newIndex, parentIndex >= 0, parentIndex);
  }

  getFieldOptionsForSection(si: number, isChild: boolean, parentIndex: number) {
    return this.getAvailableFieldsForSection(si, isChild, parentIndex).map((f) => ({
      value: String(f.id),
      label: `${f.label} (${FIELD_TYPE_LABELS[f.field_type] ?? f.field_type})`,
    }));
  }

  /** New item with defaults by field type (width, documents config). */
  private newItem(fieldId: number, sortOrder: number): ItemForm {
    const type = this.availableFields().find((f) => f.id === fieldId)?.field_type;
    return {
      metadata_field_id: fieldId,
      sort_order: sortOrder,
      is_required: false,
      include_in_summary: false,
      width: defaultItemWidth(type),
      icon: '',
      help_text: '',
      placeholder: '',
      validation_rules: defaultValidationRules(type),
    };
  }

  addFieldToSection(sectionIndex: number, fieldId: number) {
    this.mutateActiveSections((sections) => {
      const section = sections[sectionIndex];
      if (!section.items.find((i) => i.metadata_field_id === fieldId)) {
        sections[sectionIndex] = {
          ...section,
          items: [
            ...section.items,
            this.newItem(fieldId, section.items.length),
          ],
        };
      }
    });
  }

  addFieldToChildSection(
    parentIndex: number,
    childIndex: number,
    fieldId: number,
  ) {
    this.mutateActiveSections((sections) => {
      const parent = {
        ...sections[parentIndex],
        child_sections: [...sections[parentIndex].child_sections],
      };
      const child = parent.child_sections[childIndex];
      if (!child.items.find((i) => i.metadata_field_id === fieldId)) {
        parent.child_sections[childIndex] = {
          ...child,
          items: [
            ...child.items,
            this.newItem(fieldId, child.items.length),
          ],
        };
        sections[parentIndex] = parent;
      }
    });
  }

  removeFieldFromSection(sectionIndex: number, itemIndex: number) {
    this.mutateActiveSections((sections) => {
      const section = sections[sectionIndex];
      const items = section.items.filter((_, i) => i !== itemIndex);
      items.forEach((item, i) => (item.sort_order = i));
      sections[sectionIndex] = { ...section, items };
    });
    // Indexes shift after a removal: drop a stale item selection.
    if (this.selection()?.type === 'item') this.selection.set(null);
  }

  removeFieldFromChildSection(
    parentIndex: number,
    childIndex: number,
    itemIndex: number,
  ) {
    this.mutateActiveSections((sections) => {
      const parent = {
        ...sections[parentIndex],
        child_sections: [...sections[parentIndex].child_sections],
      };
      const child = parent.child_sections[childIndex];
      const items = child.items.filter((_, i) => i !== itemIndex);
      items.forEach((item, i) => (item.sort_order = i));
      parent.child_sections[childIndex] = { ...child, items };
      sections[parentIndex] = parent;
    });
    if (this.selection()?.type === 'item') this.selection.set(null);
  }

  updateSelectedItem(key: string, value: any) {
    const s = this.selection();
    if (!s || s.type !== 'item') return;
    this.mutateActiveSections((sections) => {
      if (s.childSectionIndex !== undefined && s.childSectionIndex >= 0) {
        const parent = {
          ...sections[s.sectionIndex!],
          child_sections: [...sections[s.sectionIndex!].child_sections],
        };
        const child = parent.child_sections[s.childSectionIndex];
        const items = [...child.items];
        items[s.itemIndex!] = { ...items[s.itemIndex!], [key]: value };
        parent.child_sections[s.childSectionIndex] = { ...child, items };
        sections[s.sectionIndex!] = parent;
      } else {
        const section = sections[s.sectionIndex!];
        const items = [...section.items];
        items[s.itemIndex!] = { ...items[s.itemIndex!], [key]: value };
        sections[s.sectionIndex!] = { ...section, items };
      }
    });
  }

  // --- Selection ---

  selectSectionElement(si: number, isChild: boolean, parentIndex: number) {
    if (isChild) {
      this.selection.set({
        type: 'section',
        sectionIndex: parentIndex,
        childSectionIndex: si,
      });
    } else {
      this.selection.set({
        type: 'section',
        sectionIndex: si,
        childSectionIndex: -1,
      });
    }
  }

  selectItem(si: number, fi: number, isChild: boolean, parentIndex: number) {
    if (isChild) {
      this.selection.set({
        type: 'item',
        sectionIndex: parentIndex,
        childSectionIndex: si,
        itemIndex: fi,
      });
    } else {
      this.selection.set({
        type: 'item',
        sectionIndex: si,
        childSectionIndex: -1,
        itemIndex: fi,
      });
    }
  }

  isElementSelected(
    type: string,
    si: number,
    isChild: boolean,
    parentIndex: number,
  ): boolean {
    const s = this.selection();
    if (!s || s.type !== type) return false;
    if (isChild) {
      return s.sectionIndex === parentIndex && s.childSectionIndex === si;
    }
    return s.sectionIndex === si && (s.childSectionIndex ?? -1) < 0;
  }

  isItemSelected(
    si: number,
    fi: number,
    isChild: boolean,
    parentIndex: number,
  ): boolean {
    const s = this.selection();
    if (!s || s.type !== 'item') return false;
    if (isChild) {
      return (
        s.sectionIndex === parentIndex &&
        s.childSectionIndex === si &&
        s.itemIndex === fi
      );
    }
    return (
      s.sectionIndex === si &&
      (s.childSectionIndex ?? -1) < 0 &&
      s.itemIndex === fi
    );
  }

  private clearSelectionIfMatches(type: string, index: number) {
    const s = this.selection();
    if (s && s.type === type && s.sectionIndex === index) {
      this.selection.set(null);
    }
  }

  // --- Field Helpers ---

  private getAllUsedFieldIds(): Set<number> {
    const ids = new Set<number>();
    const fd = this.formData();
    const collectFromSections = (sections: SectionForm[]) => {
      for (const s of sections) {
        for (const item of s.items) {
          ids.add(item.metadata_field_id);
        }
        if (s.child_sections) {
          collectFromSections(s.child_sections);
        }
      }
    };
    collectFromSections(fd.sections);
    for (const tab of fd.tabs) {
      collectFromSections(tab.sections);
    }
    return ids;
  }

  getAvailableFieldsForSection(
    _sectionIndex: number,
    _isChild = false,
    _parentIndex = -1,
  ): MetadataField[] {
    const allUsedIds = this.getAllUsedFieldIds();
    return this.availableFields().filter((f) => !allUsedIds.has(f.id));
  }

  getFieldLabel(fieldId: number): string {
    return (
      this.availableFields().find((f) => f.id === fieldId)?.label ||
      'Campo desconocido'
    );
  }

  getFieldType(fieldId: number): string {
    const type = this.availableFields().find((f) => f.id === fieldId)?.field_type;
    return type ? FIELD_TYPE_LABELS[type] ?? type : '';
  }

  // --- Product Helpers ---

  getProductName(id: number): string {
    return (
      this.availableProducts().find((p) => p.id === id)?.name ||
      'Producto desconocido'
    );
  }

  getUnselectedProducts(): any[] {
    return this.availableProducts().filter(
      (p) => !this.selectedProductIds().includes(p.id),
    );
  }

  getUnselectedProductOptions() {
    return this.getUnselectedProducts().map((p) => ({
      value: String(p.id),
      label: p.name,
    }));
  }

  onProductSelect(event: Event) {
    const select = event.target as HTMLSelectElement;
    const productId = parseInt(select.value, 10);
    if (productId && !this.selectedProductIds().includes(productId)) {
      this.selectedProductIds.update((ids) => [...ids, productId]);
    }
    select.value = '';
  }

  onProductSelectByValue(value: string | number | null) {
    const productId = parseInt(String(value), 10);
    if (productId && !this.selectedProductIds().includes(productId)) {
      this.selectedProductIds.update((ids) => [...ids, productId]);
    }
  }

  removeProduct(id: number) {
    this.selectedProductIds.update((ids) => ids.filter((pid) => pid !== id));
  }

  // --- Data Loading ---

  // --- Crear campos sin salir del editor ---

  /** Sección donde se agregará el campo recién creado. */
  readonly fieldModalTarget = signal<{ parentIndex: number; sectionIndex: number } | null>(null);

  openCreateField(parentIndex: number, sectionIndex: number) {
    this.fieldModalTarget.set({ parentIndex, sectionIndex });
  }

  onCreateField(data: Partial<MetadataField>) {
    const target = this.fieldModalTarget();
    this.fieldsService.createField(data).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (field) => {
        this.availableFields.update((fields) => [...fields, field]);
        if (target) this.onFieldSelectByValue(target.parentIndex, target.sectionIndex, field.id);
        this.fieldModalTarget.set(null);
        this.toastService.success(`Campo "${field.label}" creado y agregado`);
      },
      error: (err) => this.toastService.error(extractApiErrorMessage(err)),
    });
  }

  // --- Campos sugeridos (atención de servicio) ---

  /**
   * Campos típicos para recibir un servicio. Los de "Cliente" se guardan en el
   * perfil del cliente (se prellenan la próxima vez); el resto queda en la
   * atención. Placa y marca van primero: con ellas se arma el nombre de lo
   * atendido ("ABC123 · Yamaha NMAX").
   */
  /** Grupos de "Campos sugeridos" (lista compartida con Estaciones de servicio). */
  readonly suggestedGroups = SERVICE_FIELD_GROUPS.map((group) => ({
    title: group.title,
    fields: group.keys.map((key) => SERVICE_FIELD_PRESETS[key]),
  }));

  /** Tipos de estación para plantillas de atención: la estación creada con ella lo hereda. */
  readonly stationTypeOptions = [
    { value: '', label: 'Sin tipo (general)' },
    ...STATION_TEMPLATE_TYPES.map((t) => ({ value: t.value, label: t.label })),
  ];

  readonly showSuggested = signal(false);
  readonly suggestedPicked = signal<Set<string>>(new Set());
  readonly addingSuggested = signal(false);

  openSuggested() {
    this.suggestedPicked.set(new Set());
    this.showSuggested.set(true);
  }

  toggleSuggested(key: string) {
    this.suggestedPicked.update((set) => {
      const next = new Set(set);
      next.has(key) ? next.delete(key) : next.add(key);
      return next;
    });
  }

  /** Reutiliza los campos que ya existen (misma clave y entidad) y crea los que falten. */
  applySuggested() {
    const picked = this.suggestedPicked();
    const templateEntity = (this.formData().entity_type || 'service_session') as EntityType;
    const wanted = this.suggestedGroups.flatMap((group) =>
      group.fields
        .filter((f) => picked.has(f.field_key))
        .map((f) => ({ ...f, entity_type: presetEntityType(f, templateEntity) })),
    );
    if (!wanted.length) return;
    this.addingSuggested.set(true);
    const requests = wanted.map((f) => {
      const existing = this.availableFields().find((af) => af.field_key === f.field_key && af.entity_type === f.entity_type);
      return existing
        ? of(existing)
        : this.fieldsService.createField({
            label: f.label,
            field_key: f.field_key,
            entity_type: f.entity_type as MetadataField['entity_type'],
            field_type: f.field_type as MetadataField['field_type'],
            display_mode: 'detail',
            is_required: false,
            ...(f.options ? { options: f.options } : {}),
          } as Partial<MetadataField>);
    });
    forkJoin(requests).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (fields) => {
        this.availableFields.update((current) => [
          ...current,
          ...fields.filter((f) => !current.some((c) => c.id === f.id)),
        ]);
        if (!this.activeSections().length) {
          this.addSection();
          this.mutateActiveSections((sections) => {
            sections[0] = { ...sections[0], title: 'Datos de ingreso' };
          });
        }
        for (const field of fields) this.addFieldToSection(0, field.id);
        this.addingSuggested.set(false);
        this.showSuggested.set(false);
        this.toastService.success(`${fields.length} campo(s) agregados. Guarda la plantilla para conservarlos.`);
      },
      error: (err) => {
        this.addingSuggested.set(false);
        this.toastService.error(extractApiErrorMessage(err));
      },
    });
  }

  private loadAvailableFields() {
    this.fieldsService.getFields().pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (fields) => this.availableFields.set(fields),
      error: () => {},
    });
  }

  private loadAvailableProducts() {
    this.http
      .get<any>(`${environment.apiUrl}/store/products?limit=200`)
      .pipe(map((r) => r.data))
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (products) => this.availableProducts.set(products),
        error: () => {},
      });
  }
}

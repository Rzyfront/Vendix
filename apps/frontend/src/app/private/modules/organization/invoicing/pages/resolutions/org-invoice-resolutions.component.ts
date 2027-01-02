import { Component, DestroyRef, computed, inject, signal, viewChild } from '@angular/core';
import { ReactiveFormsModule, FormBuilder, FormControl, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { EMPTY, map, startWith } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  ConfirmationModalComponent,
  FilterConfig,
  FilterValues,
  InputComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  ModalComponent,
  ResponsiveDataViewComponent,
  SaveRequirementsModalComponent,
  SelectorComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components/index';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { FiscalRequirementsService } from '../../../../../../shared/services/fiscal-requirements.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';
import { formatDateOnlyUTC, toLocalDateString } from '../../../../../../shared/utils/date.util';
import {
  NotePrefixNoticeComponent,
  ResolutionsInUseCardComponent,
  deactivatedResolutionsToast,
  extractDeactivatedResolutionIds,
  findNoteSeriesConflicts,
  formatArchivedAt,
  isFiscalDocumentType,
  isResolutionInUse,
  noteSeriesActivationMessage,
  requirementsFor,
  RESOLUTION_DOCUMENT_TYPES,
  type FiscalDocumentType,
  type NotePrefixLookup,
  type NotePrefixTaken,
  ResolutionArchiveModalComponent,
  type ResolutionsInUseResponse,
} from '../../../../../../shared/components/dian';
import {
  INTERNAL_SERIES_INITIAL_RANGE,
  INTERNAL_SERIES_VALIDITY_YEARS,
} from '../../../../../../shared/components/dian/fiscal-document-requirements';
import { OrgFiscalScopeSelectorComponent } from '../../../shared/components/org-fiscal-scope-selector.component';
import {
  OrgInvoicingService,
  OrgResolutionPayload,
  OrgResolutionRow,
} from '../../services/org-invoicing.service';
import {
  renewalCandidates,
  renewalOptionLabel,
  suggestedPredecessor,
} from './resolution-renewal.util';

@Component({
  selector: 'vendix-org-invoice-resolutions',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    ConfirmationModalComponent,
    InputComponent,
    ListSearchBarComponent,
    ModalComponent,
    NotePrefixNoticeComponent,
    ReactiveFormsModule,
    ResponsiveDataViewComponent,
    SaveRequirementsModalComponent,
    SelectorComponent,
    StatsComponent,
    OrgFiscalScopeSelectorComponent,
    ResolutionsInUseCardComponent,
    ResolutionArchiveModalComponent,
    ToggleComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <app-org-fiscal-scope-selector
        [selectedStoreId]="selectedStoreId()"
        [showHeader]="false"
        (storeChange)="onFiscalStoreChange($event)"
      />

      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Resoluciones"
          [value]="rows().length"
          smallText="Registros DIAN"
          iconName="hash"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="Activas"
          [value]="activeCount()"
          smallText="Disponibles para numeración"
          iconName="check-circle"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [loading]="loading()"
        />
        <app-stats
          title="Facturas"
          [value]="invoiceCount()"
          smallText="Documentos asociados"
          iconName="receipt"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
        <app-stats
          title="Por vencer"
          [value]="expiringCount()"
          smallText="Vencen en 30 días"
          iconName="alert-triangle"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudieron cargar resoluciones">
          {{ msg }}
        </app-alert-banner>
      }

      <div class="mb-3">
        <app-resolutions-in-use-card
          [data]="inUse()"
          [loading]="inUseLoading()"
          [canCreateSeries]="canCreate()"
          (createSeries)="openCreateModalForType($event)"
        />
      </div>

      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          label="Resoluciones"
          placeholder="Buscar resolución, prefijo o tienda..."
          (searchChange)="onSearch($event)"
          [filters]="filterConfigs()"
          [filterValues]="filterValues()"
          [actions]="dropdownActions()"
          [isLoading]="loading()"
          triggerLabel="Filtros"
          triggerIcon="filter"
          (filterChange)="onFilterChange($event)"
          (clearAllFilters)="clearFilters()"
          (actionClick)="onActionClick($event)"
        >
          <app-toggle
            label="Ver archivadas"
            ariaLabel="Ver resoluciones archivadas"
            [checked]="showArchived()"
            (toggled)="onToggleArchived($event)"
          />
        </app-list-search-bar>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="filteredRows()"
            [columns]="tableColumns"
            [actions]="tableActions"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin resoluciones"
            emptyMessage="Sin resoluciones"
            emptyDescription="No hay resoluciones para el alcance fiscal seleccionado."
            emptyIcon="hash"
            [showEmptyAction]="false"
            [showEmptyClearFilters]="hasActiveFilters()"
            (emptyClearFiltersClick)="clearFilters()"
          />
        </div>
      </app-card>

      <app-modal
        [isOpen]="resolutionModalOpen()"
        (isOpenChange)="resolutionModalOpen.set($event)"
        (cancel)="closeResolutionModal()"
        [title]="editingResolution() ? 'Editar resolución' : 'Nueva resolución'"
        size="md"
      >
        <form
          class="space-y-4 p-4"
          [formGroup]="resolutionForm"
          (ngSubmit)="submitResolution()"
        >
          <app-selector
            label="Tipo de documento"
            formControlName="document_type"
            [required]="true"
            [options]="documentTypeOptions()"
          />

          @if (isInternalSeries()) {
            <p class="text-xs font-medium text-text-secondary">
              Serie interna: no se valida ante la DIAN
            </p>
          }

          @if (usedSeriesNotice(); as notice) {
            <div class="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800">
              {{ notice }}
            </div>
          }

          @if (editingSharedNotice(); as notice) {
            <p class="truncate rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800" [title]="notice">
              {{ notice }}
            </p>
          }

          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            @if (!isInternalSeries()) {
              <app-input
                label="Número de resolución"
                formControlName="resolution_number"
                placeholder="18764000001"
                [required]="true"
              />
            }
            <app-input
              label="Prefijo"
              formControlName="prefix"
              placeholder="FE"
              [required]="true"
            />
          </div>

          @if (resolutionModalOpen()) {
            <app-note-prefix-notice
              [documentType]="selectedType()"
              [prefix]="usedSeries() ? null : formValue().prefix"
              [lookup]="notePrefixLookup()"
              (taken)="onNotePrefixTaken($event)"
            />
          }

          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            <app-input
              label="Rango desde"
              type="number"
              formControlName="range_from"
              [required]="true"
            />
            <app-input
              label="Rango hasta"
              type="number"
              formControlName="range_to"
              [required]="true"
            />
          </div>

          <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
            <app-input
              label="Fecha resolución"
              type="date"
              formControlName="resolution_date"
              [required]="true"
            />
            <app-input
              label="Válida desde"
              type="date"
              formControlName="valid_from"
              [required]="true"
            />
            <app-input
              label="Válida hasta"
              type="date"
              formControlName="valid_to"
              [required]="true"
            />
          </div>

          @if (showRenewalField()) {
            <app-selector
              label="Reemplaza a la resolución"
              helpText="Se proponen las tiendas de la resolución que reemplaza. Revísalas y guarda; puedes cambiarlas."
              [options]="renewalOptions()"
              [formControl]="replacesControl"
            />
          }

          <app-selector
            label="Tienda"
            placeholder="Elige la tienda"
            helpText="Cada numeración pertenece a una sola tienda: solo esa tienda emite con ella."
            formControlName="store_id"
            [required]="true"
            [options]="storeOptions()"
          />

          @if (!isInternalSeries()) {
            <app-input
              label="Clave técnica"
              formControlName="technical_key"
              [placeholder]="editingResolution() ? 'Vacío = conservar la clave guardada' : 'Opcional'"
            />
          }
        </form>

        <div slot="footer" class="flex items-center justify-end gap-3 border-t border-border bg-surface p-3">
          <app-button variant="outline" (clicked)="closeResolutionModal()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            [loading]="savingResolution()"
            [disabled]="!formValid() || savingResolution() || checkingPrefix()"
            (clicked)="submitResolution()"
          >
            {{ editingResolution() ? 'Actualizar' : 'Crear' }}
          </app-button>
        </div>
      </app-modal>

      <!-- Activar una serie de notas desactiva la otra del mismo tipo. -->
      @if (pendingConfirm(); as pending) {
        <app-confirmation-modal
          [isOpen]="true"
          title="Activar serie de notas"
          [message]="pending.message"
          confirmText="Activar"
          cancelText="Cancelar"
          confirmVariant="primary"
          (confirm)="confirmSave()"
          (cancel)="pendingConfirm.set(null)"
          (isOpenChange)="$event || pendingConfirm.set(null)"
        />
      }

      <!-- Archivar (las resoluciones no se borran) -->
      @if (pendingArchive(); as row) {
        <vendix-resolution-archive-modal
          [resolution]="row"
          [busy]="archiveBusy()"
          [requirePrefix]="archiveRequirePrefix()"
          [errorMessage]="archiveError()"
          [notePrefixLookup]="archivePrefixLookup()"
          (confirmed)="confirmArchive(row, $event)"
          (cancelled)="cancelArchive()"
        />
      }

      <!-- Modal de requisitos fiscales: explica un 4xx fiscal que bloquea
           crear/actualizar/archivar una resolucion DIAN con su CTA. -->
      <app-save-requirements-modal
        [(isOpen)]="fiscalReq.isOpen"
        [requirements]="fiscalReq.requirements()"
        (action)="fiscalReq.handleAction($event)"
      />
    </div>
  `,
})
export class OrgInvoiceResolutionsComponent {
  private readonly service = inject(OrgInvoicingService);
  private readonly auth = inject(AuthFacade);
  private readonly errors = inject(ApiErrorService);
  readonly fiscalReq = inject(FiscalRequirementsService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly fb = inject(FormBuilder);
  private readonly toast = inject(ToastService);
  private readonly storesService = inject(OrganizationStoresService);

  readonly loading = signal(false);
  readonly savingResolution = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly resolutionModalOpen = signal(false);
  readonly editingResolution = signal<OrgResolutionRow | null>(null);
  readonly selectedStoreId = signal<number | null>(null);
  readonly searchTerm = signal('');
  readonly filterValues = signal<FilterValues>({});
  readonly rows = signal<OrgResolutionRow[]>([]);
  readonly inUse = signal<ResolutionsInUseResponse | null>(null);
  readonly inUseLoading = signal(false);
  readonly showArchived = signal(false);
  readonly pendingArchive = signal<OrgResolutionRow | null>(null);
  readonly archiveBusy = signal(false);
  readonly archiveError = signal<string | null>(null);
  readonly archiveRequirePrefix = signal(false);
  readonly pendingConfirm = signal<{
    payload: OrgResolutionPayload;
    message: string;
  } | null>(null);
  /** Tipo de documento elegido en el form (se mantiene en sync a mano y por valueChanges). */
  readonly selectedType = signal<string>('sales_invoice');
  private seededInternal: {
    prefix: string;
    range_from: number;
    range_to: number;
    valid_from: string;
    valid_to: string;
    resolution_date: string;
  } | null = null;

  readonly requiresStoreSelector = computed(() => this.auth.fiscalScope() === 'STORE');

  /**
   * F8 · Resoluciones por establecimiento. En modo organización cada tienda
   * factura solo con la resolución que se le asigna aquí (factura, documento
   * soporte y POS); sin asignación no emite. Nunca se muestran ids: tiendas
   * por nombre.
   */
  readonly isOrgScope = computed(() => this.auth.fiscalScope() === 'ORGANIZATION');
  readonly orgStores = signal<Array<{ id: number; name: string }>>([]);
  readonly storeOptions = computed<Array<{ value: number; label: string }>>(() =>
    this.orgStores().map((store) => ({ value: store.id, label: store.name })),
  );
  /**
   * QUI-1141 · Resolución que la nueva reemplaza (renovación). Elegirla copia
   * sus tiendas al establecimiento; `0` = ninguna (resolución nueva).
   */
  readonly replacesControl = new FormControl<number>(0, { nonNullable: true });
  private readonly renewalRows = computed(() =>
    renewalCandidates(this.rows(), this.selectedType(), new Date()),
  );
  readonly renewalOptions = computed(() => [
    { value: 0, label: 'Ninguna (resolución nueva)' },
    ...this.renewalRows().map((row) => ({
      value: row.id,
      label: renewalOptionLabel(row, new Date()),
    })),
  ]);
  /** Renewal (replaces) proposal only applies to ranges authorized by the DIAN. */
  readonly supportsRenewal = computed(
    () =>
      this.isOrgScope() &&
      isFiscalDocumentType(this.selectedType()) &&
      requirementsFor(this.selectedType() as FiscalDocumentType).requires_authorized_range,
  );
  readonly showRenewalField = computed(
    () =>
      !this.editingResolution() &&
      this.supportsRenewal() &&
      this.renewalRows().length > 0,
  );
  readonly canCreate = computed(
    () => !this.requiresStoreSelector() || !!this.selectedStoreId(),
  );
  readonly isInternalSeries = computed(() => {
    const type = this.selectedType();
    if (!isFiscalDocumentType(type)) return false;
    const req = requirementsFor(type);
    return !req.requires_authorized_range && !!req.internal_series_prefix;
  });
  /** Serie ya usada: `current_number >= range_from` de la fila editada. */
  readonly usedSeries = computed(() => {
    const row = this.editingResolution();
    return !!row && Number(row.current_number) >= Number(row.range_from);
  });
  readonly usedSeriesNotice = computed(() => {
    const row = this.editingResolution();
    if (!row || !this.usedSeries()) return null;
    return `Esta serie ya emitió documentos (va en el consecutivo ${row.current_number}): el prefijo, el tipo y el número inicial no se pueden cambiar. Puedes ampliar el número final, cambiar la vigencia o archivarla.`;
  });
  /** P1-2 · Aviso de una línea si la fila en edición la comparten varias tiendas. */
  readonly editingSharedNotice = computed(() => {
    const row = this.editingResolution();
    return row ? this.sharedNotice(row) : null;
  });
  readonly documentTypeOptions = computed(() => {
    // F-03 (F7a): the organization creates every numbered type its API
    // accepts (support document, adjustment notes, POS), not only invoices.
    const types: FiscalDocumentType[] = [...RESOLUTION_DOCUMENT_TYPES];
    const current = this.editingResolution()?.document_type;
    if (isFiscalDocumentType(current) && !types.includes(current)) {
      types.push(current);
    }
    return types.map((value) => ({ value, label: requirementsFor(value).label }));
  });
  /** Las archivadas no cuentan en los stats: ya no son parte de la numeración. */
  private readonly liveRows = computed(() => this.rows().filter((row) => !row.archived_at));
  readonly activeCount = computed(() => this.liveRows().filter((row) => row.is_active).length);
  readonly invoiceCount = computed(() =>
    this.liveRows().reduce((total, row) => total + Number(row._count?.invoices || 0), 0),
  );
  readonly expiringCount = computed(() => {
    const now = new Date();
    const limit = new Date(now);
    limit.setDate(limit.getDate() + 30);
    return this.liveRows().filter((row) => {
      if (!row.valid_to || !row.is_active) return false;
      const validTo = new Date(row.valid_to);
      return validTo >= now && validTo <= limit;
    }).length;
  });

  readonly filteredRows = computed(() => {
    const search = this.searchTerm().trim().toLowerCase();
    const state = this.filterValues()['state'] as string | undefined;
    const storeFilter = this.filterValues()['store'] as string | undefined;
    const inUse = this.inUse();
    // La tabla puede mezclar entidades: `isResolutionInUse` solo marca las de
    // la `accounting_entity_id` devuelta cuando la fila la trae.
    const decorated = this.rows().map((row) => ({
      ...row,
      in_use: !row.archived_at && isResolutionInUse(row, inUse),
      state_label: row.archived_at ? 'Archivada' : row.is_test_numbering ? 'Pruebas' : row.is_active ? 'Activa' : 'Inactiva',
      store_label: this.sharedNotice(row) ?? this.storeLabel(row),
    }));
    return decorated.filter((row) => {
      if (state === 'active' && !row.is_active) return false;
      if (state === 'inactive' && row.is_active) return false;
      if (storeFilter && this.rowStoreId(row) !== Number(storeFilter)) return false;
      if (!search) return true;
      return [
        row.resolution_number,
        row.prefix,
        row.store_label,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search));
    });
  });

  readonly filterConfigs = computed<FilterConfig[]>(() => [
    {
      key: 'state',
      label: 'Estado',
      type: 'select',
      options: [
        { value: '', label: 'Todas' },
        { value: 'active', label: 'Activas' },
        { value: 'inactive', label: 'Inactivas' },
      ],
    },
    ...(this.isOrgScope()
      ? [
          {
            key: 'store',
            label: 'Tienda',
            type: 'select' as const,
            options: [
              { value: '', label: 'Todas las tiendas' },
              ...this.orgStores().map((store) => ({
                value: String(store.id),
                label: store.name,
              })),
            ],
          },
        ]
      : []),
  ]);

  readonly dropdownActions = computed(() => [
    {
      label: 'Crear resolución',
      icon: 'plus',
      action: 'create-resolution',
      variant: 'primary' as const,
      disabled: this.requiresStoreSelector() && !this.selectedStoreId(),
    },
    { label: 'Configurar DIAN', icon: 'settings', action: 'dian-config', variant: 'outline' as const },
  ]);

  readonly tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'pencil',
      variant: 'secondary',
      show: (row: OrgResolutionRow) => !row.archived_at,
      opensDetail: true,
      action: (row: OrgResolutionRow) => this.openEditModal(row),
    },
    {
      // «Ya no la voy a usar más». Las resoluciones DIAN nunca se borran.
      label: 'Archivar',
      icon: 'archive',
      variant: 'danger',
      show: (row: OrgResolutionRow) => !row.archived_at,
      action: (row: OrgResolutionRow) => this.askArchive(row),
    },
    {
      label: 'Config DIAN',
      icon: 'settings',
      variant: 'secondary',
      action: () => this.onActionClick('dian-config'),
    },
  ];

  readonly tableColumns: TableColumn[] = [
    { key: 'prefix', label: 'Prefijo', priority: 1 },
    {
      key: 'document_type',
      label: 'Documento',
      priority: 2,
      transform: (value) => this.documentTypeLabel(value),
    },
    { key: 'resolution_number', label: 'Resolución', priority: 1 },
    { key: 'store_label', label: 'Tienda', priority: 2 },
    {
      key: 'current_number',
      label: 'Consecutivo',
      align: 'right',
      priority: 2,
      transform: (value, row) => `${value || 0} / ${row?.range_to || 0}`,
    },
    {
      key: 'valid_to',
      label: 'Vigente hasta',
      align: 'center',
      priority: 2,
      transform: (value) => this.formatDate(value),
    },
    {
      key: 'in_use',
      label: 'Numeración',
      align: 'center',
      priority: 1,
      badge: true,
      badgeConfig: {
        type: 'custom',
        colorMap: { 'En uso': '#2563eb', '—': '#cbd5e1' },
      },
      transform: (value) => (value ? 'En uso' : '—'),
    },
    {
      key: 'is_active',
      label: 'Estado',
      align: 'center',
      priority: 1,
      badgeConfig: {
        type: 'status',
        colorMap: { true: 'success', false: 'default' },
      },
      transform: (value, row) =>
        row?.archived_at ? 'Archivada' : row?.is_test_numbering ? 'Pruebas' : value ? 'Activa' : 'Inactiva',
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'resolution_number',
    titleTransform: (item) => `${item?.prefix || ''} ${item?.resolution_number || ''}`.trim(),
    subtitleTransform: (item) => item?.store_label || '-',
    avatarFallbackIcon: 'hash',
    avatarShape: 'square',
    badgeKey: 'state_label',
    badgeConfig: {
      type: 'status',
      colorMap: { Activa: 'success', Inactiva: 'default', Pruebas: 'warn', Archivada: 'default' },
    },
    badgeTransform: (value) => String(value ?? ''),
    detailKeys: [
      { key: 'document_type', label: 'Documento', icon: 'file-text', transform: (value) => this.documentTypeLabel(value) },
      { key: 'store_label', label: 'Tienda', icon: 'store' },
      { key: 'in_use', label: 'Numeración', icon: 'hash', transform: (value) => (value ? 'En uso' : '-') },
      { key: 'current_number', label: 'Consecutivo', icon: 'hash', transform: (value, item) => `${value || 0} / ${item?.range_to || 0}` },
      { key: 'valid_to', label: 'Vigente hasta', icon: 'calendar', transform: (value) => this.formatDate(value) },
      { key: 'archived_at', label: 'Archivada', icon: 'archive', transform: (value) => (value ? formatArchivedAt(value) : '-') },
      { key: '_count.invoices', label: 'Facturas', icon: 'receipt', transform: (value) => String(value || 0) },
    ],
  };

  readonly resolutionForm = this.fb.group({
    document_type: ['sales_invoice' as string, Validators.required],
    resolution_number: ['', [Validators.required, Validators.maxLength(100)]],
    prefix: ['', [Validators.required, Validators.maxLength(10)]],
    range_from: [null as number | null, [Validators.required, Validators.min(1)]],
    range_to: [null as number | null, [Validators.required, Validators.min(1)]],
    resolution_date: ['', Validators.required],
    valid_from: ['', Validators.required],
    valid_to: ['', Validators.required],
    technical_key: [''],
    store_id: [null as number | null, Validators.required],
  });

  private readonly formStatus = toSignal(
    this.resolutionForm.statusChanges.pipe(startWith(this.resolutionForm.status)),
    { initialValue: this.resolutionForm.status },
  );
  readonly formValue = toSignal(
    this.resolutionForm.valueChanges.pipe(
      map(() => this.resolutionForm.getRawValue()),
    ),
    { initialValue: this.resolutionForm.getRawValue() },
  );
  private readonly formStoreId = computed(() => this.formValue().store_id);
  /** QUI-1431 · El NIT es el de la tienda elegida: sin tienda no hay qué revisar. */
  readonly notePrefixLookup = computed(() => this.prefixLookupFor(this.formStoreId()));
  readonly archivePrefixLookup = computed(() => {
    const row = this.pendingArchive();
    return this.prefixLookupFor(row ? this.rowStoreId(row) : null);
  });

  private readonly notePrefixNotice = viewChild(NotePrefixNoticeComponent);
  /** El aviso de prefijo aún no llega: «Guardar» lo espera. */
  readonly checkingPrefix = computed(() => this.notePrefixNotice()?.checking() ?? false);

  readonly formValid = computed(() => this.formStatus() === 'VALID');

  private pendingEdit: { id: number; storeId: number | null } | null = null;

  constructor() {
    this.loadOrgStores();

    this.resolutionForm.controls.document_type.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        // En edición también: el tipo define validadores y payload. La siembra
        // de serie interna ya se salta sola cuando hay una fila en edición.
        this.selectedType.set(type ?? 'sales_invoice');
        this.applyTypeRules();
      });

    // QUI-1431 · El prefijo libre propuesto era para el NIT de la tienda anterior.
    this.resolutionForm.controls.store_id.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.restoreDefaultPrefix());

    // QUI-1141 · Elegir la resolución reemplazada propone sus mismas tiendas.
    this.replacesControl.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((id) => {
        const row = this.renewalRows().find((candidate) => candidate.id === id);
        const control = this.resolutionForm.controls.store_id;
        control.setValue(row ? this.rowStoreId(row) : this.selectedStoreId());
        control.markAsPristine();
      });

    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        const storeId = params.get('store_id');
        this.selectedStoreId.set(storeId ? Number(storeId) : null);
        const edit = Number(params.get('edit'));
        if (edit > 0) {
          this.pendingEdit = {
            id: edit,
            storeId: Number(params.get('establishment_store_id')) || null,
          };
        }
        this.loadData();
        if (edit > 0) {
          this.updateQuery({ edit: null, establishment_store_id: null });
        }

        const create = params.get('create');
        if (create) {
          this.openCreateFromLink(create, params.get('establishment_store_id'));
          this.updateQuery({ create: null, establishment_store_id: null });
        }
      });
  }

  /**
   * P1-2 (F8) · Enlace del bloqueo `ESTABLISHMENT_002`: abre el alta de una
   * resolución NUEVA con la tienda ya marcada. Nunca reutiliza una existente.
   */
  openCreateFromLink(type: string, establishmentStoreId: string | null): void {
    this.openCreateModalForType(
      isFiscalDocumentType(type) ? type : 'sales_invoice',
    );
    if (!this.resolutionModalOpen()) return;
    const storeId = Number(establishmentStoreId);
    if (Number.isInteger(storeId) && storeId > 0) {
      // El enlace trae la tienda exacta: manda sobre la renovación propuesta.
      this.replacesControl.setValue(0, { emitEvent: false });
      this.resolutionForm.controls.store_id.setValue(storeId);
      // Treated as a manual pick: changing the type keeps it.
      this.resolutionForm.controls.store_id.markAsDirty();
    }
  }

  /**
   * QUI-1451 · Enlace de Establecimientos a una numeración que YA existe: abre
   * su edición, con la tienda que la va a usar si venía sin tienda. Espera a que
   * cargue la lista y solo se abre una vez.
   */
  private openPendingEdit(): void {
    const pending = this.pendingEdit;
    if (!pending) return;
    this.pendingEdit = null;
    const row = this.rows().find((candidate) => candidate.id === pending.id);
    if (!row) {
      this.errorMessage.set('Esa numeración ya no está disponible. Revisa la lista.');
      return;
    }
    this.openEditModal(row);
    if (pending.storeId && this.rowStoreId(row) === null) {
      const control = this.resolutionForm.controls.store_id;
      control.setValue(pending.storeId);
      control.markAsDirty();
    }
  }

  onFiscalStoreChange(storeId: number | null): void {
    if (storeId === this.selectedStoreId()) return;
    this.updateQuery({ store_id: storeId || null });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
  }

  onFilterChange(values: FilterValues): void {
    this.filterValues.set({ ...values });
  }

  clearFilters(): void {
    this.searchTerm.set('');
    this.filterValues.set({});
  }

  onActionClick(action: string): void {
    if (action === 'create-resolution') {
      this.openCreateModal();
      return;
    }

    this.router.navigate([`../${action}`], {
      relativeTo: this.route,
      queryParamsHandling: 'preserve',
    });
  }

  openCreateModal(): void {
    this.openCreateModalForType('sales_invoice');
  }

  /** Alta con el tipo sembrado (CTA de la tarjeta "en uso" o selector). */
  openCreateModalForType(type: FiscalDocumentType): void {
    if (!this.canCreate()) return;
    const docType = (RESOLUTION_DOCUMENT_TYPES as readonly FiscalDocumentType[]).includes(type)
      ? type
      : 'sales_invoice';
    this.editingResolution.set(null);
    this.seededInternal = null;
    this.setLocked(false);
    this.resolutionForm.reset(
      {
        document_type: docType,
        resolution_number: '',
        prefix: '',
        range_from: null,
        range_to: null,
        resolution_date: '',
        valid_from: '',
        valid_to: '',
        technical_key: '',
        store_id: this.selectedStoreId(),
      },
      { emitEvent: false },
    );
    this.selectedType.set(docType);
    this.setStoreRequired(true);
    this.applyTypeRules();
    this.resolutionModalOpen.set(true);
  }

  private setStoreRequired(required: boolean): void {
    const control = this.resolutionForm.controls.store_id;
    control.setValidators(required ? [Validators.required] : []);
    control.updateValueAndValidity({ emitEvent: false });
  }

  openEditModal(row: OrgResolutionRow): void {
    this.editingResolution.set(row);
    this.seededInternal = null;
    const docType = isFiscalDocumentType(row.document_type)
      ? row.document_type
      : 'sales_invoice';
    this.selectedType.set(docType);
    this.setLocked(false);
    this.resolutionForm.reset(
      {
        document_type: docType,
        resolution_number: row.resolution_number,
        prefix: row.prefix,
        range_from: row.range_from,
        range_to: row.range_to,
        resolution_date: this.toDateInput(row.resolution_date),
        valid_from: this.toDateInput(row.valid_from),
        valid_to: this.toDateInput(row.valid_to),
        technical_key: row.technical_key || '',
        store_id: this.rowStoreId(row) ?? this.selectedStoreId(),
      },
      { emitEvent: false },
    );
    this.setLocked(this.usedSeries());
    // P1-2 (d) · Una fila heredada sin tienda ni asignación se puede editar
    // (vigencia, rango final…) sin obligar a elegir tienda.
    this.setStoreRequired(this.rowStoreId(row) !== null);
    this.applyTypeRules();
    this.resolutionModalOpen.set(true);
  }

  closeResolutionModal(): void {
    this.resolutionModalOpen.set(false);
    this.savingResolution.set(false);
    this.pendingConfirm.set(null);
  }

  /** Prefijo, tipo y número inicial no cambian en una serie que ya emitió. */
  private setLocked(locked: boolean): void {
    const c = this.resolutionForm.controls;
    for (const control of [c.prefix, c.document_type, c.range_from]) {
      if (locked) control.disable({ emitEvent: false });
      else control.enable({ emitEvent: false });
    }
  }

  /** Validadores y siembra según el tipo elegido; refresca el estado del form. */
  private applyTypeRules(): void {
    const c = this.resolutionForm.controls;
    const type = this.selectedType();
    const internal = this.isInternalSeries();
    const editing = this.editingResolution();

    c.resolution_number.setValidators(
      internal ? [Validators.maxLength(100)] : [Validators.required, Validators.maxLength(100)],
    );
    const minTo = editing && this.usedSeries() ? Math.max(1, Number(editing.current_number)) : 1;
    c.range_to.setValidators([Validators.required, Validators.min(minTo)]);

    if (!editing) {
      const prev = this.seededInternal;
      const clearIfSeeded = (control: { value: unknown; setValue: (v: any) => void }, seeded: unknown, empty: unknown) => {
        if (prev && control.value === seeded) control.setValue(empty);
      };
      if (internal && isFiscalDocumentType(type)) {
        const today = new Date();
        const end = new Date(today);
        end.setFullYear(today.getFullYear() + INTERNAL_SERIES_VALIDITY_YEARS);
        const seed = {
          prefix: requirementsFor(type).internal_series_prefix ?? '',
          range_from: 1,
          range_to: INTERNAL_SERIES_INITIAL_RANGE,
          valid_from: toLocalDateString(today),
          valid_to: toLocalDateString(end),
          resolution_date: toLocalDateString(today),
        };
        const fill = (control: { value: unknown; setValue: (v: any) => void }, key: keyof typeof seed) => {
          const empty = control.value === '' || control.value === null;
          if (empty || (prev && control.value === prev[key])) control.setValue(seed[key]);
        };
        fill(c.prefix, 'prefix');
        fill(c.range_from, 'range_from');
        fill(c.range_to, 'range_to');
        fill(c.valid_from, 'valid_from');
        fill(c.valid_to, 'valid_to');
        fill(c.resolution_date, 'resolution_date');
        this.seededInternal = seed;
      } else if (prev) {
        clearIfSeeded(c.prefix, prev.prefix, '');
        clearIfSeeded(c.range_from, prev.range_from, null);
        clearIfSeeded(c.range_to, prev.range_to, null);
        clearIfSeeded(c.valid_from, prev.valid_from, '');
        clearIfSeeded(c.valid_to, prev.valid_to, '');
        clearIfSeeded(c.resolution_date, prev.resolution_date, '');
        this.seededInternal = null;
      }
      this.proposeRenewal();
    }
    this.resolutionForm.updateValueAndValidity();
  }

  private prefixLookupFor(storeId: number | null): NotePrefixLookup {
    return (documentType, prefix) =>
      storeId ? this.service.checkNotePrefix(storeId, documentType, prefix) : EMPTY;
  }

  /** Vuelve al prefijo por defecto si el campo conserva el sembrado. */
  private restoreDefaultPrefix(): void {
    const seed = this.seededInternal;
    const type = this.selectedType();
    const control = this.resolutionForm.controls.prefix;
    if (!seed || !isFiscalDocumentType(type) || control.value !== seed.prefix) return;
    const prefix = requirementsFor(type).internal_series_prefix ?? '';
    if (prefix === seed.prefix) return;
    this.seededInternal = { ...seed, prefix };
    control.setValue(prefix);
  }

  /** Cambia solo el prefijo que sembró el formulario, nunca el escrito. */
  onNotePrefixTaken({ prefix, suggestedPrefix }: NotePrefixTaken): void {
    const control = this.resolutionForm.controls.prefix;
    const seed = this.seededInternal;
    if (!suggestedPrefix || seed?.prefix !== prefix || control.value !== prefix) return;
    this.seededInternal = { ...seed, prefix: suggestedPrefix };
    control.setValue(suggestedPrefix);
  }

  /**
   * QUI-1141 · En un alta propone la resolución que la nueva reemplaza (la
   * vencida, agotada, inactiva o por vencer del mismo tipo) y,
   * con ella, sus mismas tiendas. Sin candidata clara no propone nada.
   */
  private proposeRenewal(): void {
    // Stores the user already picked by hand win: changing the type must not
    // wipe them. The proposal only fills an untouched field.
    if (this.resolutionForm.controls.store_id.dirty) {
      this.replacesControl.setValue(0, { emitEvent: false });
      return;
    }
    const predecessor = this.supportsRenewal()
      ? suggestedPredecessor(this.rows(), this.selectedType(), new Date())
      : null;
    this.replacesControl.setValue(predecessor?.id ?? 0);
  }

  submitResolution(): void {
    if (this.checkingPrefix()) return;
    if (this.resolutionForm.invalid) {
      this.resolutionForm.markAllAsTouched();
      return;
    }

    const value = this.resolutionForm.getRawValue();
    const editing = this.editingResolution();
    const internal = this.isInternalSeries();
    const locked = !!editing && this.usedSeries();

    const payload: Partial<OrgResolutionPayload> = {
      resolution_date: value.resolution_date!,
      range_to: Number(value.range_to),
      valid_from: value.valid_from!,
      valid_to: value.valid_to!,
    };
    // P1-2 (b) · En edición la tienda solo viaja si el usuario la cambió:
    // reenviarla des-compartía en silencio las filas heredadas compartidas.
    if (!editing || this.resolutionForm.controls.store_id.dirty) {
      payload.store_id = value.store_id!;
    }
    if (!internal) {
      payload.resolution_number = value.resolution_number!;
      // En edición la fila ya no trae la ClTec (el backend no la devuelve), así
      // que el campo llega vacío: vacío = conservar la clave guardada. Solo se
      // envía si el usuario tecleó una nueva; `null` la borraría.
      const technicalKey = (value.technical_key ?? '').trim();
      if (technicalKey) payload.technical_key = technicalKey;
      else if (!editing) payload.technical_key = null;
    }
    if (!locked) {
      payload.prefix = value.prefix!;
      payload.range_from = Number(value.range_from);
    }
    if (!editing) {
      payload.document_type = value.document_type!;
      payload.is_active = true;
      const conflicts = findNoteSeriesConflicts(this.rows(), {
        id: null,
        document_type: value.document_type,
      });
      if (conflicts.length > 0) {
        this.pendingConfirm.set({
          payload: payload as OrgResolutionPayload,
          message: noteSeriesActivationMessage(value.prefix, conflicts),
        });
        return;
      }
    } else if (
      !locked &&
      value.document_type !== (editing.document_type ?? 'sales_invoice')
    ) {
      payload.document_type = value.document_type!;
    }

    this.persist(payload as OrgResolutionPayload);
  }

  /** Store that owns the numbering: `store_id`, else its only assigned establishment. */
  private rowStoreId(row: OrgResolutionRow): number | null {
    return row.store_id ?? row.establishment_store_ids?.[0] ?? null;
  }

  /**
   * P1-2 (a) · Fila heredada que usan varias tiendas: aviso de una línea con
   * TODAS sus tiendas. `null` si la fila es de una sola tienda.
   */
  sharedNotice(row: OrgResolutionRow): string | null {
    const ids = new Set(row.establishment_store_ids ?? []);
    if (row.store_id != null) ids.add(row.store_id);
    if (ids.size < 2) return null;
    const names = (row.establishments ?? [])
      .map((e) => e.store_name)
      .filter(Boolean);
    if (row.store?.name && !names.includes(row.store.name)) names.unshift(row.store.name);
    const label = names.length >= ids.size ? names.join(', ') : `${ids.size} tiendas`;
    return `Compartida por: ${label} — crea una numeración por tienda`;
  }

  /** «Tienda» de la fila: nombre, nunca ids. */
  storeLabel(row: OrgResolutionRow): string {
    return row.store?.name ?? row.establishments?.[0]?.store_name ?? '-';
  }

  private loadOrgStores(): void {
    this.storesService
      .getAllStores()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (stores) =>
          this.orgStores.set(stores.map((store) => ({ id: store.id, name: store.name }))),
        error: () => this.orgStores.set([]),
      });
  }

  confirmSave(): void {
    const pending = this.pendingConfirm();
    this.pendingConfirm.set(null);
    if (pending) this.persist(pending.payload);
  }

  private persist(payload: OrgResolutionPayload): void {
    const editing = this.editingResolution();
    const request = editing
      ? this.service.updateResolution(editing.id, payload)
      : this.service.createResolution(payload);

    this.savingResolution.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (response) => {
        this.closeResolutionModal();
        const deactivated = extractDeactivatedResolutionIds(response);
        if (deactivated.length > 0) {
          this.toast.info(deactivatedResolutionsToast(deactivated.length));
        }
        this.loadData();
      },
      error: (err) => {
        this.savingResolution.set(false);
        // Restriccion fiscal reconocida: explicarla con el modal de
        // requisitos (mismo CTA que el wizard) en lugar del banner crudo.
        if (this.fiscalReq.presentFiscalError(err)) {
          return;
        }
        this.errorMessage.set(
          this.errors.humanize(err, 'No se pudo guardar la resolución.'),
        );
      },
    });
  }

  onToggleArchived(value: boolean): void {
    this.showArchived.set(value);
    this.loadData();
  }

  askArchive(row: OrgResolutionRow): void {
    this.archiveError.set(null);
    this.archiveRequirePrefix.set(false);
    this.archiveBusy.set(false);
    this.pendingArchive.set(row);
  }

  cancelArchive(): void {
    if (this.archiveBusy()) return;
    this.closeArchive();
  }

  private closeArchive(): void {
    this.pendingArchive.set(null);
    this.archiveBusy.set(false);
    this.archiveError.set(null);
    this.archiveRequirePrefix.set(false);
  }

  confirmArchive(row: OrgResolutionRow, replacementPrefix: string | undefined): void {
    this.archiveBusy.set(true);
    this.archiveError.set(null);

    this.service
      .archiveResolution(row.id, replacementPrefix)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.closeArchive();
          this.toast.success(
            res.data?.replacement_resolution_id
              ? 'Resolución archivada. Se creó la serie de reemplazo.'
              : 'Resolución archivada',
          );
          this.loadData();
        },
        error: (err) => {
          this.archiveBusy.set(false);
          // Restriccion fiscal reconocida: explicarla con el modal de requisitos.
          if (this.fiscalReq.presentFiscalError(err)) {
            this.closeArchive();
            return;
          }
          const { errorCode } = parseApiError(err);
          // 015: es la serie de notas en uso; hay que indicar la serie nueva.
          if (errorCode === 'INVOICING_RESOLUTION_015') {
            this.archiveRequirePrefix.set(true);
          }
          this.archiveError.set(
            this.errors.humanize(err, 'No se pudo archivar la resolución.'),
          );
        },
      });
  }

  hasActiveFilters(): boolean {
    return !!(
      this.searchTerm() ||
      this.filterValues()['state'] ||
      this.filterValues()['store']
    );
  }

  documentTypeLabel(value: unknown): string {
    return isFiscalDocumentType(value)
      ? requirementsFor(value).label
      : requirementsFor('sales_invoice').label;
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatDateOnlyUTC(value) : '-';
  }

  private toDateInput(value: string | null | undefined): string {
    return value ? value.slice(0, 10) : '';
  }

  /**
   * P2-2: under ORGANIZATION resolutions are saved with `store_id = null`, so a
   * picked store filters by its F8 assignment (`establishment_store_id`);
   * under STORE each store owns its resolutions (`store_id`).
   */
  private storeFilter(): Record<string, number> {
    const storeId = this.selectedStoreId();
    if (!storeId) return {};
    return this.isOrgScope() ? { establishment_store_id: storeId } : { store_id: storeId };
  }

  private loadData(): void {
    if (this.requiresStoreSelector() && !this.selectedStoreId()) {
      this.rows.set([]);
      this.inUse.set(null);
      this.loading.set(false);
      return;
    }

    this.loadInUse();

    this.loading.set(true);
    this.errorMessage.set(null);

    this.service
      .getResolutions({
        ...this.storeFilter(),
        ...(this.showArchived() ? { include_archived: true } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.rows.set(res.data ?? []);
          this.loading.set(false);
          this.openPendingEdit();
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar las resoluciones.'),
          );
          this.rows.set([]);
          this.loading.set(false);
        },
      });
  }

  private loadInUse(): void {
    this.inUseLoading.set(true);
    this.service
      .getResolutionsInUse(this.selectedStoreId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.inUse.set(res.data ?? null);
          this.inUseLoading.set(false);
        },
        error: () => {
          this.inUse.set(null);
          this.inUseLoading.set(false);
        },
      });
  }

  private updateQuery(queryParams: Record<string, string | number | null>): void {
    this.router.navigate([], {
      relativeTo: this.route,
      queryParams,
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }
}

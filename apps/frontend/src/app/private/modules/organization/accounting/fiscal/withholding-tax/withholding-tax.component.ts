import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { toSignal, takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  IconComponent,
  ListSearchBarComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  StatsComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../../../shared/components/index';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  OrgCreateConceptDto,
  OrgWithholdingConcept,
  WithholdingStats,
} from './interfaces/org-withholding.interface';
import {
  CreateUvtValueDto,
  UvtValue,
} from '../../../../store/withholding-tax/interfaces/withholding.interface';
import {
  OfficialConceptsApi,
  OfficialConceptsModalComponent,
} from '../../../../store/withholding-tax/components/official-concepts-modal.component';
import { APPLIES_TO_OPTIONS } from '../../../../../../shared/official-fiscal/official-fiscal.model';
import { UvtValuesModalComponent } from '../../../../store/withholding-tax/components/uvt-values-modal.component';
import {
  CalculationsLoader,
  WithholdingCalculationsListComponent,
} from '../../../../store/withholding-tax/components/withholding-calculations-list.component';
import { formatRatePercent } from '../../../../store/withholding-tax/utils/withholding-rate.util';
import { OrgWithholdingCertificatesComponent } from './components/org-withholding-certificates.component';
import { OrgWithholdingTaxService } from './services/org-withholding-tax.service';
import { OrgWithholdingConceptFormModalComponent } from './components/org-withholding-concept-form-modal.component';

/**
 * Organization-scoped withholding-tax view.
 *
 * Mirrors the store withholding-tax UX (stats + concepts table) but reads the
 * shell-synced `?store_id` from the URL and fetches through the org service so
 * the org accounting module reaches consolidated or per-store data.
 *
 * Adds full concept CRUD: a "Nuevo Concepto" header button plus per-row edit
 * and delete table actions, both wired through the shared modal and refreshing
 * the list after each mutation. Each create/update sends the fiscal-typing
 * fields (`withholding_type`, `supplier_type_filter`, `account_code`).
 */
@Component({
  selector: 'vendix-org-withholding-tax',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    ListSearchBarComponent,
    ResponsiveDataViewComponent,
    StatsComponent,
    OrgWithholdingConceptFormModalComponent,
    OfficialConceptsModalComponent,
    UvtValuesModalComponent,
    WithholdingCalculationsListComponent,
    OrgWithholdingCertificatesComponent,
  ],
  template: `
    <div class="w-full overflow-x-hidden">
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Conceptos Activos"
          [value]="stats()?.active_concepts ?? activeConceptsCount()"
          smallText="Conceptos de retención"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
          [loading]="loading()"
        />
        <app-stats
          title="UVT Vigente"
          [value]="stats()?.current_uvt ? formatCurrency(stats()!.current_uvt!) : 'Sin registrar'"
          smallText="Valor unidad tributaria"
          iconName="calculator"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [clickable]="true"
          [loading]="loading()"
          (click)="openUvtModal()"
        />
        <app-stats
          title="Ret. del Mes"
          [value]="formatCurrency(stats()?.month_withholdings || 0)"
          smallText="Practicadas este mes"
          iconName="trending-down"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
          [loading]="loading()"
        />
        <app-stats
          title="Ret. del Año"
          [value]="formatCurrency(stats()?.year_withholdings || 0)"
          smallText="Acumulado anual"
          iconName="calendar"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
          [loading]="loading()"
        />
      </div>

      @if (errorMessage(); as msg) {
        <app-alert-banner variant="danger" heading="No se pudo cargar la retención en la fuente">
          {{ msg }}
        </app-alert-banner>
      }

      @if (statsError(); as msg) {
        <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudieron cargar las cifras de retenciones">
          {{ msg }}
        </app-alert-banner>
      } @else if (missingUvt()) {
        <app-alert-banner variant="warning" icon="alert-triangle" heading="Falta la UVT del año">
          Aún no está disponible el valor de la UVT {{ currentYear }} en Vendix. Tus retenciones de
          este periodo quedan pendientes y se calculan solas cuando se publique.
          <app-button variant="outline" size="sm" (clicked)="openUvtModal()">Registrar UVT</app-button>
        </app-alert-banner>
      } @else if (stats()?.current_uvt_is_fallback) {
        <app-alert-banner variant="warning" icon="alert-triangle" [heading]="'Falta la UVT ' + currentYear">
          Mientras se publica en Vendix, tus retenciones y topes se calculan con la de
          {{ stats()?.current_uvt_year }} ({{ formatCurrency(stats()?.current_uvt || 0) }}).
        </app-alert-banner>
      }

      <div class="flex gap-2 my-3" role="tablist" aria-label="Retenciones">
        @for (tab of tabs; track tab.id) {
          <app-button
            [variant]="activeTab() === tab.id ? 'primary' : 'outline'"
            size="sm"
            (clicked)="activeTab.set(tab.id)"
          >{{ tab.label }}</app-button>
        }
      </div>

      @if (activeTab() === 'calculations') {
        <app-withholding-calculations-list [loader]="calculationsLoader()" />
      } @else if (activeTab() === 'certificates') {
        <app-org-withholding-certificates [storeId]="storeId()" />
      } @else {
      <app-card [responsive]="true" [padding]="false" overflow="visible">
        <app-list-search-bar
          label="Conceptos de retención"
          [total]="filteredConcepts().length"
          itemsName="conceptos"
          placeholder="Buscar código o nombre..."
          (searchChange)="onSearch($event)"
          [showOptions]="false"
        >
          <app-button [iconOnlyMobile]="true" ariaLabel="Tabla oficial" variant="outline" size="sm" (clicked)="isOfficialOpen.set(true)">
            <app-icon name="landmark" [size]="16" slot="icon"></app-icon>
            Tabla oficial
          </app-button>
          <app-button [iconOnlyMobile]="true" ariaLabel="Nuevo concepto" variant="primary" size="sm" (clicked)="openCreateModal()">
            <app-icon name="plus" [size]="16" slot="icon"></app-icon>
            Nuevo Concepto
          </app-button>
        </app-list-search-bar>

        <div class="px-2 pb-2 pt-3 md:p-4">
          <app-responsive-data-view
            [data]="filteredConcepts()"
            [columns]="tableColumns"
            [cardConfig]="cardConfig"
            [actions]="tableActions"
            [loading]="loading()"
            [sortable]="true"
            emptyTitle="Sin conceptos"
            emptyMessage="Sin conceptos"
            emptyDescription="No hay conceptos de retención para el alcance fiscal seleccionado."
            emptyIcon="file-text"
            [showEmptyAction]="false"
          />
        </div>
      </app-card>
      }

      <app-uvt-values-modal
        [(isOpen)]="isUvtModalOpen"
        [values]="uvtValues()"
        [saving]="savingUvt()"
        [suggestedYear]="currentYear"
        (save)="onSaveUvt($event)"
        (inherit)="onInheritUvt($event)"
      />

      @if (isOfficialOpen()) {
        <app-official-concepts-modal
          [concepts]="concepts()"
          [api]="officialApi"
          (changed)="reload()"
          (closed)="isOfficialOpen.set(false)"
        ></app-official-concepts-modal>
      }

      <app-org-withholding-concept-form-modal
        [isOpen]="isModalOpen()"
        [concept]="selectedConcept()"
        [isSubmitting]="isSubmitting()"
        [storeId]="storeId()"
        (cancel)="closeModal()"
        (save)="onSaveConcept($event)"
      ></app-org-withholding-concept-form-modal>
    </div>
  `,
})
export class OrgWithholdingTaxComponent {
  private readonly service = inject(OrgWithholdingTaxService);
  private readonly errors = inject(ApiErrorService);
  private readonly currencyService = inject(CurrencyFormatService);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);

  readonly storeId = toSignal(
    this.route.queryParamMap.pipe(map((params) => params.get('store_id'))),
    { initialValue: this.route.snapshot.queryParamMap.get('store_id') },
  );

  readonly loading = signal(true);
  readonly concepts = signal<OrgWithholdingConcept[]>([]);
  readonly stats = signal<WithholdingStats | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly searchTerm = signal('');

  readonly currentYear = new Date().getFullYear();
  readonly tabs = [
    { id: 'concepts', label: 'Conceptos' },
    { id: 'calculations', label: 'Cálculos' },
    { id: 'certificates', label: 'Certificados' },
  ] as const;
  readonly activeTab = signal<'concepts' | 'calculations' | 'certificates'>('concepts');
  readonly statsError = signal<string | null>(null);
  readonly uvtValues = signal<UvtValue[]>([]);
  readonly isUvtModalOpen = signal(false);
  readonly savingUvt = signal(false);
  readonly missingUvt = computed(() => {
    const s = this.stats();
    return s !== null && !s.current_uvt;
  });
  readonly calculationsLoader = computed<CalculationsLoader>(() => {
    const scope = this.currentQuery();
    return (query) => this.service.getCalculations(query, scope);
  });

  /** Tabla oficial de la plataforma (QUI-1208): se acepta concepto por concepto. */
  readonly isOfficialOpen = signal(false);
  readonly officialApi: OfficialConceptsApi = {
    list: () => this.service.getOfficialConcepts(this.currentQuery()),
    follow: (code, conceptId) =>
      this.service.followOfficialConcept(code, conceptId, this.currentQuery()),
    unfollow: (conceptId) =>
      this.service.unfollowOfficialConcept(conceptId, this.currentQuery()),
  };

  readonly isModalOpen = signal(false);
  readonly selectedConcept = signal<OrgWithholdingConcept | null>(null);
  readonly isSubmitting = signal(false);

  readonly activeConceptsCount = computed(
    () => this.concepts().filter((concept) => concept.is_active).length,
  );

  readonly filteredConcepts = computed(() => {
    const search = this.searchTerm().trim().toLowerCase();
    if (!search) return this.concepts();
    return this.concepts().filter((concept) =>
      [concept.code, concept.name, concept.applies_to]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(search)),
    );
  });

  readonly tableColumns: TableColumn[] = [
    { key: 'code', label: 'Código', sortable: true, priority: 1, cellClass: () => 'font-mono' },
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    {
      key: 'rate',
      label: 'Tasa %',
      align: 'right',
      sortable: true,
      priority: 1,
      transform: (value, item?: OrgWithholdingConcept) =>
        formatRatePercent(item?.official?.rate ?? (value as number)),
    },
    {
      key: 'withholding_type',
      label: 'Tipo',
      priority: 2,
      transform: (value) => this.withholdingTypeLabel(value),
    },
    {
      key: 'min_uvt_threshold',
      label: 'Umbral UVT',
      align: 'right',
      priority: 3,
      defaultValue: '0',
      transform: (value, item?: OrgWithholdingConcept) =>
        String(item?.official?.min_uvt_threshold ?? value ?? 0),
    },
    {
      key: 'official_code',
      label: 'Origen',
      priority: 3,
      defaultValue: 'Propio',
      transform: (_code, item?: OrgWithholdingConcept) => this.originLabel(item),
    },
    {
      key: 'applies_to',
      label: 'Aplica a',
      priority: 3,
      defaultValue: '—',
      transform: (value) => this.appliesToLabel(value),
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
      transform: (value) => (value ? 'Activo' : 'Inactivo'),
    },
  ];

  readonly tableActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      opensDetail: true,
      action: (item: OrgWithholdingConcept) => this.openEditModal(item),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (item: OrgWithholdingConcept) => this.confirmDelete(item),
    },
  ];

  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'code',
    avatarFallbackIcon: 'file-text',
    avatarShape: 'square',
    badgeKey: 'is_active',
    badgeConfig: {
      type: 'status',
      colorMap: { true: 'success', false: 'default' },
    },
    badgeTransform: (value) => (value ? 'Activo' : 'Inactivo'),
    detailKeys: [
      { key: 'rate', label: 'Tasa', icon: 'percent', transform: (value, item?: OrgWithholdingConcept) => formatRatePercent(item?.official?.rate ?? (value as number)) },
      { key: 'withholding_type', label: 'Tipo', icon: 'tag', transform: (value) => this.withholdingTypeLabel(value) },
      { key: 'min_uvt_threshold', label: 'Umbral UVT', icon: 'calculator', transform: (value, item?: OrgWithholdingConcept) => String(item?.official?.min_uvt_threshold ?? value ?? 0) },
      { key: 'official_code', label: 'Origen', icon: 'landmark', defaultValue: 'Propio', transform: (_code, item?: OrgWithholdingConcept) => this.originLabel(item) },
      { key: 'applies_to', label: 'Aplica a', icon: 'tag', transform: (value) => this.appliesToLabel(value) },
    ],
  };

  constructor() {
    // React to store_id changes from the shell-synced query param.
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.reload());
  }

  // ─── Data loading ──────────────────────────────────────────────────────────
  reload(): void {
    this.loadConcepts();
    this.loadStats();
  }

  private currentQuery(): Record<string, any> | undefined {
    const storeId = this.storeId();
    return storeId ? { store_id: storeId } : undefined;
  }

  private loadConcepts(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.service
      .getConcepts(this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.concepts.set(res?.data ?? []);
          this.loading.set(false);
        },
        error: (err) => {
          this.errorMessage.set(
            this.errors.humanize(err, 'No se pudieron cargar los conceptos de retención.'),
          );
          this.concepts.set([]);
          this.loading.set(false);
        },
      });
  }

  private loadStats(): void {
    this.statsError.set(null);
    this.service
      .getStats(this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.stats.set(this.mapStats(res?.data)),
        error: (err) => {
          this.stats.set(null);
          this.statsError.set(
            this.errors.humanize(err, 'No se pudieron cargar las cifras de retenciones.'),
          );
        },
      });
  }

  /**
   * Maps the real backend contract (`current_uvt_value`, `monthly.total_withheld`,
   * `yearly.total_withheld`; practiced withholdings only) onto the card model.
   */
  private mapStats(data: any): WithholdingStats | null {
    if (!data) return null;
    return {
      active_concepts: Number(data.active_concepts) || 0,
      current_uvt: Number(data.current_uvt_value ?? data.current_uvt) || null,
      current_uvt_year: data.current_uvt_year ?? null,
      current_uvt_is_fallback: data.current_uvt_is_fallback === true,
      month_withholdings:
        Number(data.monthly?.total_withheld ?? data.month_withholdings) || 0,
      year_withholdings:
        Number(data.yearly?.total_withheld ?? data.year_withholdings) || 0,
    };
  }

  openUvtModal(): void {
    this.service
      .getUvtValues(this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.uvtValues.set(res?.data ?? []),
        error: () => this.uvtValues.set([]),
      });
    this.isUvtModalOpen.set(true);
  }

  /** Quita el valor propio del año: la organización vuelve al oficial. */
  onInheritUvt(year: number): void {
    this.savingUvt.set(true);
    this.service
      .inheritUvtValue(year, this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingUvt.set(false);
          this.isUvtModalOpen.set(false);
          this.toast.success(`La UVT ${year} vuelve al valor oficial`);
          this.loadStats();
        },
        error: (err) => {
          this.savingUvt.set(false);
          this.toast.error(
            this.errors.humanize(err, 'No se pudo volver al valor oficial.'),
          );
        },
      });
  }

  onSaveUvt(dto: CreateUvtValueDto): void {
    this.savingUvt.set(true);
    this.service
      .createUvtValue(dto, this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.savingUvt.set(false);
          this.isUvtModalOpen.set(false);
          this.toast.success(`UVT ${dto.year} guardada`);
          this.loadStats();
        },
        error: (err) => {
          this.savingUvt.set(false);
          this.toast.error(
            this.errors.humanize(err, 'No se pudo guardar el valor de la UVT.'),
          );
        },
      });
  }

  onSearch(search: string): void {
    this.searchTerm.set(search);
  }

  formatCurrency(value: number): string {
    return this.currencyService.format(Number(value) || 0, 0);
  }

  /** Solo corre con `official_code`: sin él la tabla muestra «Propio». */
  originLabel(item?: OrgWithholdingConcept): string {
    return item?.official ? 'Tabla oficial' : 'Propio (el oficial ya no está vigente)';
  }

  /** Same names as the form's «Aplica a». */
  appliesToLabel(value: unknown): string {
    return APPLIES_TO_OPTIONS.find((o) => o.value === value)?.label ?? String(value || '—');
  }

  withholdingTypeLabel(value: unknown): string {
    switch (value) {
      case 'retefuente':
        return 'Retefuente';
      case 'reteiva':
        return 'ReteIVA';
      case 'reteica':
        return 'ReteICA';
      default:
        return '—';
    }
  }

  // ─── Modal CRUD ──────────────────────────────────────────────────────────────
  openCreateModal(): void {
    this.selectedConcept.set(null);
    this.isModalOpen.set(true);
  }

  openEditModal(concept: OrgWithholdingConcept): void {
    this.selectedConcept.set(concept);
    this.isModalOpen.set(true);
  }

  closeModal(): void {
    this.isModalOpen.set(false);
    this.selectedConcept.set(null);
  }

  onSaveConcept(payload: OrgCreateConceptDto): void {
    this.isSubmitting.set(true);
    const selected = this.selectedConcept();
    const query = this.currentQuery();
    const obs = selected
      ? this.service.updateConcept(selected.id, payload, query)
      : this.service.createConcept(payload, query);

    obs.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        this.toast.success(
          selected
            ? 'Concepto actualizado correctamente'
            : 'Concepto creado correctamente',
        );
        // The concept was saved; the account notice is informative only.
        const notice = res?.data?.account_notice;
        if (notice) this.toast.warning(notice);
        this.isSubmitting.set(false);
        this.closeModal();
        this.reload();
      },
      error: (err) => {
        this.toast.error(
          this.errors.humanize(err, 'No se pudo guardar el concepto de retención.'),
        );
        this.isSubmitting.set(false);
      },
    });
  }

  confirmDelete(concept: OrgWithholdingConcept): void {
    this.dialog
      .confirm({
        title: 'Eliminar concepto',
        message: `¿Está seguro de que desea eliminar "${concept.name}"?`,
        confirmText: 'Eliminar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      })
      .then((confirmed) => {
        if (confirmed) this.deleteConcept(concept);
      });
  }

  private deleteConcept(concept: OrgWithholdingConcept): void {
    this.service
      .deleteConcept(concept.id, this.currentQuery())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Concepto eliminado correctamente');
          this.reload();
        },
        error: (err) => {
          this.toast.error(
            this.errors.humanize(err, 'No se pudo eliminar el concepto.'),
          );
        },
      });
  }
}

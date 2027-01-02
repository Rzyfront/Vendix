import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { map } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  DialogService,
  InputsearchComponent,
  ItemListCardConfig,
  ResponsiveDataViewComponent,
  SelectorComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  StickyHeaderTab,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../shared/components/index';
import { ApiErrorService } from '../../../../core/services/api-error.service';
import {
  APPLIES_TO_OPTIONS,
  OfficialFiscalKind,
  OfficialProductCategoryData,
  OfficialSalaryTableData,
  OfficialTaxRateData,
  OfficialWithholdingData,
  colombiaToday,
  describeTaxRate,
  formatCivilDate,
  formatFraction,
  formatUvt,
} from '../../../../shared/official-fiscal/official-fiscal.model';
import {
  OfficialFiscalAdminService,
  OfficialVersion,
  OfficialVersionState,
} from './official-fiscal.service';
import {
  OfficialVersionFormModalComponent,
  OfficialVersionFormRequest,
} from './components/official-version-form-modal.component';
import { ReferenceDocumentsComponent } from './components/reference-documents.component';

type Tab = OfficialFiscalKind | 'documents';
type StateFilter = OfficialVersionState | 'all' | 'review';

/** `app-table` colorea por nombre de estado, no por el nuestro. */
const STATE_BADGES: Record<OfficialVersionState, string> = {
  draft: 'draft',
  scheduled: 'pending',
  current: 'active',
  past: 'inactive',
};
const BADGE_LABELS: Record<string, string> = {
  warning: 'Por validar',
  draft: 'Borrador',
  pending: 'Programada',
  active: 'Vigente',
  inactive: 'Anterior',
};
const badgeLabel = (badge: unknown): string => BADGE_LABELS[String(badge)] ?? '';

interface VersionRow extends OfficialVersion {
  summary: string;
  badge: string;
}

/** QUI-1208 — tabla oficial fiscal: retenciones, salarios, tarifas, categorías y documentos. */
@Component({
  selector: 'app-official-fiscal',
  standalone: true,
  imports: [
    FormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    InputsearchComponent,
    OfficialVersionFormModalComponent,
    ReferenceDocumentsComponent,
    ResponsiveDataViewComponent,
    SelectorComponent,
    StickyHeaderComponent,
  ],
  template: `
    <app-sticky-header
      title="Tabla oficial fiscal"
      subtitle="Valores de ley que Vendix propone a todas las organizaciones"
      icon="landmark"
      [tabs]="tabs"
      [activeTab]="tab()"
      tabsAriaLabel="Partes de la tabla oficial"
      [actions]="headerActions()"
      (tabChanged)="selectTab($event)"
      (actionClicked)="openCreate()"
    ></app-sticky-header>

    <div class="flex flex-col gap-4 mt-4">
      @if (tab() === 'documents') {
        <app-reference-documents></app-reference-documents>
      } @else {
        @if (loadError(); as msg) {
          <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudo cargar la tabla oficial">
            {{ msg }}
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </app-alert-banner>
        }
        @if (reviewCount(); as count) {
          <app-alert-banner variant="warning" icon="alert-triangle" [heading]="'Para validar con el contador (' + count + ')'">
            La norma deja una duda en estos borradores. Lee la nota de cada uno, corrígelo si hace falta y actívalo.
            @if (filter() !== 'review') {
              <app-button variant="outline" size="sm" (clicked)="filter.set('review')">Ver la lista</app-button>
            }
          </app-alert-banner>
        }
        @if (confirmedCount(); as count) {
          <app-alert-banner variant="info" icon="info" [heading]="count + (count === 1 ? ' borrador con fuente confirmada' : ' borradores con fuente confirmada')">
            Ninguna tienda los ve hasta que los actives.
            <app-button variant="outline" size="sm" [loading]="activating()" [disabled]="activating()" (clicked)="activateConfirmed()">
              Activar los {{ count }}
            </app-button>
          </app-alert-banner>
        }

        <app-card [padding]="false" overflow="visible">
          <div class="p-2 md:px-6 md:py-4 border-b border-border flex flex-col md:flex-row md:items-end md:justify-between gap-3">
            <p class="text-sm text-text-secondary min-w-0">{{ description() }}</p>
            <div class="flex flex-col sm:flex-row gap-2 shrink-0">
              <app-inputsearch size="sm" placeholder="Buscar por nombre" [ngModel]="search()" (searchChange)="search.set($event)"></app-inputsearch>
              <app-selector
                size="sm"
                placeholder="Estado"
                [options]="filterOptions"
                [value]="filter()"
                (valueChange)="setFilter($event)"
              ></app-selector>
            </div>
          </div>
          <div class="p-2 md:p-4">
            <app-responsive-data-view
              [columns]="columns"
              [data]="rows()"
              [actions]="actions"
              [cardConfig]="cardConfig"
              [loading]="loading()"
              emptyTitle="Sin datos"
              emptyDescription="No hay versiones con este filtro."
              emptyIcon="landmark"
              [showEmptyAction]="false"
            ></app-responsive-data-view>
          </div>
        </app-card>
      }
    </div>

    @if (formRequest(); as request) {
      <app-official-version-form-modal
        [request]="request"
        [versions]="versions()"
        (saved)="onSaved()"
        (closed)="formRequest.set(null)"
      ></app-official-version-form-modal>
    }
  `,
})
export class OfficialFiscalComponent {
  private readonly api = inject(OfficialFiscalAdminService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(DialogService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly tabs: StickyHeaderTab[] = [
    { id: 'withholding', label: 'Retenciones', icon: 'percent' },
    { id: 'salary_table', label: 'Salarios', icon: 'users' },
    { id: 'tax_rate', label: 'IVA y consumo', icon: 'calculator' },
    { id: 'product_category', label: 'Categorías', icon: 'tag' },
    { id: 'documents', label: 'Documentos', icon: 'file-text' },
  ];
  readonly filterOptions = [
    { value: 'all', label: 'Todos los estados' },
    { value: 'review', label: 'Para validar con el contador' },
    { value: 'draft', label: 'Borradores' },
    { value: 'current', label: 'Vigentes' },
    { value: 'scheduled', label: 'Programadas' },
    { value: 'past', label: 'Anteriores' },
  ];

  readonly tab = toSignal(
    this.route.queryParamMap.pipe(map((params) => this.asTab(params.get('tab')))),
    { initialValue: this.asTab(this.route.snapshot.queryParamMap.get('tab')) },
  );

  readonly versions = signal<OfficialVersion[]>([]);
  readonly loading = signal(false);
  readonly activating = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly search = signal('');
  readonly filter = signal<StateFilter>('all');
  readonly formRequest = signal<OfficialVersionFormRequest | null>(null);

  readonly headerActions = computed<StickyHeaderActionButton[]>(() =>
    // La tabla de salarios es una sola: sus cambios son versiones nuevas.
    this.tab() === 'documents' ||
    (this.tab() === 'salary_table' && this.ofTab().length > 0)
      ? []
      : [{ id: 'create', label: 'Nuevo dato', variant: 'primary', icon: 'plus' }],
  );

  private readonly ofTab = computed(() =>
    this.versions().filter((item) => item.kind === this.tab()),
  );
  readonly reviewCount = computed(
    () => this.ofTab().filter((item) => this.isPendingReview(item)).length,
  );
  readonly confirmedCount = computed(
    () =>
      this.ofTab().filter((item) => item.state === 'draft' && !item.needs_review)
        .length,
  );

  readonly rows = computed<VersionRow[]>(() => {
    const filter = this.filter();
    const search = this.normalize(this.search());
    return this.ofTab()
      .filter((item) => {
        if (filter === 'review' && !this.isPendingReview(item)) return false;
        if (filter !== 'all' && filter !== 'review' && item.state !== filter) return false;
        return !search || this.normalize(`${item.name} ${item.code}`).includes(search);
      })
      .map((item) => ({
        ...item,
        summary: this.summarize(item),
        badge: this.isPendingReview(item) ? 'warning' : STATE_BADGES[item.state],
      }));
  });

  readonly description = computed(() => {
    switch (this.tab()) {
      case 'withholding':
        return 'Cada organización decide concepto por concepto si sigue el valor oficial o mantiene el suyo.';
      case 'salary_table':
        return 'Tabla del artículo 383 para la retención en la nómina.';
      case 'tax_rate':
        return 'Tarifas de IVA, consumo e impuestos saludables. Exento y excluido son tratamientos distintos.';
      default:
        return 'Impuesto que se propone al elegir la categoría de un producto. La tienda siempre puede cambiarlo.';
    }
  });

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1, grow: true },
    { key: 'summary', label: 'Valor', priority: 1 },
    {
      key: 'effective_from',
      label: 'Rige desde',
      sortable: true,
      priority: 2,
      transform: (value) => formatCivilDate(value as string),
    },
    { key: 'source_ref', label: 'Norma', priority: 4, defaultValue: 'Sin norma' },
    { key: 'notes', label: 'Nota', priority: 5, defaultValue: '—' },
    {
      key: 'badge',
      label: 'Estado',
      priority: 1,
      badge: true,
      badgeConfig: { type: 'status', size: 'sm' },
      transform: badgeLabel,
    },
  ];
  readonly actions: TableAction[] = [
    {
      label: 'Activar',
      icon: 'check-circle',
      variant: 'success',
      show: (item: VersionRow) => item.state === 'draft',
      action: (item: VersionRow) => this.activate(item),
    },
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      show: (item: VersionRow) => item.state === 'draft' || item.state === 'scheduled',
      opensDetail: true,
      action: (item: VersionRow) => this.openForm('edit', item),
    },
    {
      label: 'Nueva versión',
      icon: 'copy',
      variant: 'secondary',
      show: (item: VersionRow) => item.state !== 'past',
      action: (item: VersionRow) => this.openForm('version', item),
    },
    {
      label: 'Ver la norma',
      icon: 'external-link',
      variant: 'ghost',
      show: (item: VersionRow) => !!item.source_url,
      action: (item: VersionRow) => {
        window.open(item.source_url as string, '_blank', 'noopener');
      },
    },
    {
      label: 'Retirar por error',
      icon: 'undo-2',
      variant: 'danger',
      show: (item: VersionRow) => item.state === 'current',
      action: (item: VersionRow) => this.withdraw(item),
    },
    {
      label: 'Eliminar borrador',
      icon: 'trash-2',
      variant: 'danger',
      show: (item: VersionRow) => item.state === 'draft',
      action: (item: VersionRow) => this.remove(item),
    },
  ];
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'summary',
    noteTransform: (item: VersionRow) => item.notes,
    badgeKey: 'badge',
    badgeConfig: { type: 'status', size: 'sm' },
    badgeTransform: badgeLabel,
    detailKeys: [
      {
        key: 'effective_from',
        label: 'Rige desde',
        transform: (value) => formatCivilDate(value as string),
      },
      { key: 'source_ref', label: 'Norma' },
    ],
  };

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .getVersions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (versions) => {
          this.versions.set(versions);
          this.loading.set(false);
        },
        error: (err) => {
          this.loadError.set(this.errors.humanize(err, 'Inténtalo de nuevo.'));
          this.loading.set(false);
        },
      });
  }

  selectTab(tab: string): void {
    this.filter.set('all');
    this.search.set('');
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { tab },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  setFilter(value: string | number | null): void {
    this.filter.set((value as StateFilter) || 'all');
  }

  openCreate(): void {
    const tab = this.tab();
    if (tab === 'documents') return;
    this.formRequest.set({ mode: 'create', kind: tab, source: null });
  }

  openForm(mode: 'edit' | 'version', source: OfficialVersion): void {
    this.formRequest.set({ mode, kind: source.kind, source });
  }

  onSaved(): void {
    this.formRequest.set(null);
    this.load();
  }

  async activate(item: OfficialVersion): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: `Activar ${item.name}`,
      message: `${this.summarize(item)}. ${this.startNotice(item)} Confirma que ya lo validaste con el contador: una vez vigente no se puede editar ni borrar.`,
      confirmText: 'Ya lo validé, activar',
    });
    if (!confirmed) return;
    this.api
      .activate(item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(`${item.name} quedó activo`);
          this.load();
        },
        error: (err) =>
          this.toast.error(this.errors.humanize(err, 'No se pudo activar.')),
      });
  }

  async activateConfirmed(): Promise<void> {
    const kind = this.tab();
    if (kind === 'documents' || this.activating()) return;
    const count = this.confirmedCount();
    const confirmed = await this.dialog.confirm({
      title: `Activar ${count} ${count === 1 ? 'borrador' : 'borradores'}`,
      message:
        'Confirma que ya los validaste con el contador. Una vez vigentes no se pueden editar ni borrar: un cambio de ley será una versión nueva.',
      confirmText: 'Ya los validé, activar',
    });
    if (!confirmed) return;
    this.activating.set(true);
    this.api
      .activateConfirmed(kind)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ activated, skipped }) => {
          this.activating.set(false);
          if (activated > 0) this.toast.success(`Activados: ${activated}`);
          if (skipped.length > 0) {
            this.toast.warning(
              `Sin activar: ${skipped.length}. ${skipped[0].name}: ${skipped[0].reason}`,
            );
          }
          this.load();
        },
        error: (err) => {
          this.activating.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudieron activar.'));
          // Pudo activar una parte antes de fallar.
          this.load();
        },
      });
  }

  async withdraw(item: OfficialVersion): Promise<void> {
    const reason = (
      await this.dialog.prompt({
        title: `Retirar ${item.name}`,
        message:
          'Deja de regir ya y vuelve a borrador para corregirla. Mientras tanto se usa la versión anterior o, si no hay, el valor de cada organización. Ojo: quien creó su concepto de retención desde la tabla copió esta tarifa y la seguirá usando hasta que actives la corregida. Los documentos ya calculados no cambian.',
        label: 'Motivo',
        maxLength: 300,
        confirmText: 'Retirar',
        confirmVariant: 'danger',
      })
    )?.trim();
    if (!reason) return;
    this.api
      .withdraw(item.id, reason)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success(`${item.name} volvió a borrador`);
          this.load();
        },
        error: (err) =>
          this.toast.error(this.errors.humanize(err, 'No se pudo retirar.')),
      });
  }

  async remove(item: OfficialVersion): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Eliminar borrador',
      message: `Se eliminará el borrador de ${item.name} que regiría desde el ${formatCivilDate(item.effective_from)}.`,
      confirmText: 'Eliminar',
      confirmVariant: 'danger',
    });
    if (!confirmed) return;
    this.api
      .removeVersion(item.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toast.success('Borrador eliminado');
          this.load();
        },
        error: (err) =>
          this.toast.error(this.errors.humanize(err, 'No se pudo eliminar.')),
      });
  }

  private startNotice(item: OfficialVersion): string {
    const date = formatCivilDate(item.effective_from);
    return item.effective_from <= colombiaToday()
      ? `Rige desde el ${date}: los cálculos nuevos lo usarán de inmediato y los documentos ya calculados no cambian.`
      : `Empezará a regir el ${date}.`;
  }

  private isPendingReview(item: OfficialVersion): boolean {
    return item.state === 'draft' && item.needs_review;
  }

  private summarize(item: OfficialVersion): string {
    switch (item.kind) {
      case 'withholding': {
        const data = item.data as OfficialWithholdingData;
        const operation =
          APPLIES_TO_OPTIONS.find((o) => o.value === data.applies_to)?.label ?? '';
        const base =
          data.min_uvt_threshold > 0
            ? `desde ${formatUvt(data.min_uvt_threshold)}`
            : 'sin base mínima';
        return `${formatFraction(data.rate)} ${base} · ${operation}`;
      }
      case 'salary_table': {
        const { brackets } = item.data as OfficialSalaryTableData;
        const rates = brackets.map((row) => row.marginal_rate);
        return `${brackets.length} rangos, de ${formatFraction(Math.min(...rates))} a ${formatFraction(Math.max(...rates))}`;
      }
      case 'tax_rate':
        return describeTaxRate(item.data as OfficialTaxRateData);
      case 'product_category': {
        const { tax_rate_code } = item.data as OfficialProductCategoryData;
        const rates = this.versions().filter(
          (version) => version.kind === 'tax_rate' && version.code === tax_rate_code,
        );
        // La que rige hoy; un borrador solo si todavía no hay ninguna vigente.
        const rate = rates.find((version) => version.state === 'current') ?? rates[0];
        return rate
          ? describeTaxRate(rate.data as OfficialTaxRateData)
          : tax_rate_code;
      }
    }
  }

  private asTab(value: string | null): Tab {
    return this.tabs.some((tab) => tab.id === value) ? (value as Tab) : 'withholding';
  }

  private normalize(value: string): string {
    return value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }
}

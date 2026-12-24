import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterOutlet } from '@angular/router';
import { WithholdingTaxService } from './services/withholding-tax.service';
import {
  CreateUvtValueDto,
  UvtValue,
  WithholdingStats,
} from './interfaces/withholding.interface';
import {
  AlertBannerComponent,
  ButtonComponent,
  StatsComponent,
  ToastService,
} from '../../../../shared/components';
import { ApiErrorService } from '../../../../core/services/api-error.service';
import { EMBEDDED_FRAME } from '../../../../shared/components/sticky-header/embedded-frame.token';
import { SettingRowComponent } from '../settings/center/components/setting-row.component';
import { SettingsGroupComponent } from '../settings/center/components/settings-group.component';
import { UvtValuesModalComponent } from './components/uvt-values-modal.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';

/** Routed views that change the stats expose a `changed` output (Conceptos). */
interface StatsChangingView {
  changed: { subscribe(listener: () => void): unknown };
}

function changesStats(view: unknown): view is StatsChangingView {
  const changed = (view as Partial<StatsChangingView> | null)?.changed;
  return typeof changed?.subscribe === 'function';
}

/**
 * Retenciones container: stats cards on top of the routed view. Conceptos
 * (CRUD), Retenciones calculadas (audit of practiced/suffered withholdings)
 * and Certificados (printable art. 381 ET certificates per supplier/year) are
 * sibling pills of Retenciones y declaraciones (layer 4), declared in
 * `TAXES_SUB_TABS`, so this component no longer renders its own tab row (that was a layer 5).
 */
@Component({
  selector: 'app-withholding-tax',
  standalone: true,
  imports: [
    StatsComponent,
    RouterOutlet,
    AlertBannerComponent,
    ButtonComponent,
    UvtValuesModalComponent,
    SettingRowComponent,
    SettingsGroupComponent,
  ],
  template: `
    <div class="w-full">
      <!-- Stats (practiced withholdings only) -->
      <div class="stats-container sticky top-0 z-20 bg-background md:static md:bg-transparent">
        <app-stats
          title="Conceptos Activos"
          [value]="stats()?.active_concepts || 0"
          smallText="Conceptos de retención"
          iconName="file-text"
          iconBgColor="bg-blue-100"
          iconColor="text-blue-500"
        />
        <app-stats
          title="UVT Vigente"
          [value]="uvtLabel()"
          smallText="Valor unidad tributaria"
          iconName="calculator"
          iconBgColor="bg-emerald-100"
          iconColor="text-emerald-500"
          [clickable]="true"
          (click)="openUvtModal()"
        />
        <app-stats
          title="Ret. del Mes"
          [value]="formatCurrency(stats()?.month_withholdings || 0)"
          smallText="Practicadas este mes"
          iconName="trending-down"
          iconBgColor="bg-amber-100"
          iconColor="text-amber-500"
        />
        <app-stats
          title="Ret. del Año"
          [value]="formatCurrency(stats()?.year_withholdings || 0)"
          smallText="Practicadas en el año"
          iconName="calendar"
          iconBgColor="bg-purple-100"
          iconColor="text-purple-500"
        />
      </div>

      @if (embedded) {
        <!-- The figures stay in Contabilidad; the UVT is a setting. -->
        <app-settings-group class="mb-4" label="UVT" [titled]="false">
          <app-setting-row settingId="uvt" name="UVT vigente" [hint]="uvtLabel()">
            <app-button variant="outline" size="sm" (clicked)="openUvtModal()">Editar</app-button>
          </app-setting-row>
        </app-settings-group>
      }

      @if (loadError(); as msg) {
        <app-alert-banner variant="danger" icon="alert-triangle" [heading]="embedded ? 'No se pudo cargar la UVT' : 'No se pudieron cargar las cifras de retenciones'">
          {{ msg }}
          <app-button variant="outline" size="sm" (clicked)="loadStats()">Reintentar</app-button>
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

      <!-- Routed view -->
      <div class="mt-2">
        <router-outlet (activate)="onActivate($event)" />
      </div>

      <app-uvt-values-modal
        [(isOpen)]="isUvtModalOpen"
        [values]="uvtValues()"
        [saving]="savingUvt()"
        [suggestedYear]="currentYear"
        (save)="onSaveUvt($event)"
        (inherit)="onInheritUvt($event)"
      />
    </div>
  `,
})
export class WithholdingTaxComponent {
  private service = inject(WithholdingTaxService);
  private currencyService = inject(CurrencyFormatService);
  private destroyRef = inject(DestroyRef);
  private toast = inject(ToastService);
  private errors = inject(ApiErrorService);

  /** Shown in «Impuestos y numeración», without the figures. */
  protected readonly embedded = inject(EMBEDDED_FRAME, { optional: true }) === true;

  readonly currentYear = new Date().getFullYear();
  readonly stats = signal<WithholdingStats | null>(null);
  readonly loadError = signal<string | null>(null);
  readonly uvtValues = signal<UvtValue[]>([]);
  readonly isUvtModalOpen = signal(false);
  readonly savingUvt = signal(false);

  /** True once stats loaded and the current year has no UVT registered. */
  readonly missingUvt = computed(() => {
    const s = this.stats();
    return s !== null && !s.current_uvt;
  });
  readonly uvtLabel = computed(() => {
    const uvt = this.stats()?.current_uvt;
    return uvt ? this.formatCurrency(uvt) : 'Sin registrar';
  });

  constructor() {
    this.loadStats();
  }

  /**
   * Conceptos edits change the "Conceptos Activos" card. The view is routed,
   * so its `changed` output is wired here instead of in the template. It is
   * matched by shape, not by class, so this shell does not import Conceptos and
   * its route keeps loading lazily. The subscription ends with the routed
   * component.
   */
  onActivate(view: unknown): void {
    if (changesStats(view)) {
      view.changed.subscribe(() => this.loadStats());
    }
  }

  loadStats(): void {
    this.loadError.set(null);
    this.service.getStats()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => {
          const data = res?.data;
          if (!data) {
            this.stats.set(null);
            return;
          }
          // Map the backend stats shape (current_uvt_value + monthly/yearly
          // aggregates, practiced only) onto the flat card model.
          this.stats.set({
            active_concepts: Number(data.active_concepts) || 0,
            current_uvt:
              Number(data.current_uvt_value ?? data.current_uvt) || null,
            current_uvt_year: data.current_uvt_year ?? null,
            current_uvt_is_fallback: data.current_uvt_is_fallback === true,
            month_withholdings:
              Number(
                data.monthly?.total_withheld ?? data.month_withholdings,
              ) || 0,
            year_withholdings:
              Number(data.yearly?.total_withheld ?? data.year_withholdings) ||
              0,
          });
        },
        error: (err) => {
          this.stats.set(null);
          this.loadError.set(
            this.errors.humanize(err, 'No se pudieron cargar las cifras de retenciones.'),
          );
        },
      });
  }

  openUvtModal(): void {
    this.service
      .getUvtValues()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res: any) => this.uvtValues.set(res?.data ?? []),
        error: () => this.uvtValues.set([]),
      });
    this.isUvtModalOpen.set(true);
  }

  /** Quita el valor propio del año: la organización vuelve al oficial. */
  onInheritUvt(year: number): void {
    this.savingUvt.set(true);
    this.service
      .inheritUvtValue(year)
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
      .createUvtValue(dto)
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

  formatCurrency(value: number): string {
    return this.currencyService.format(Number(value) || 0, 0);
  }
}

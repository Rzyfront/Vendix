import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  InputComponent,
  ItemListCardConfig,
  ModalComponent,
  ResponsiveDataViewComponent,
  TableAction,
  TableColumn,
  ToastService,
} from '../../../../shared/components/index';
import { ApiErrorService } from '../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { formatDateOnlyUTC } from '../../../../shared/utils/date.util';
import {
  OfficialUvt,
  OfficialUvtService,
  SaveOfficialUvt,
} from './official-uvt.service';

/** QUI-1207 — el súper admin fija la UVT de cada año para todas las organizaciones. */
@Component({
  selector: 'app-official-uvt',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    ResponsiveDataViewComponent,
  ],
  template: `
    <div class="flex flex-col gap-4">
      @if (loadError(); as msg) {
        <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudo cargar la UVT">
          {{ msg }}
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </app-alert-banner>
      }
      @for (year of missingYears(); track year) {
        <app-alert-banner variant="warning" icon="alert-triangle" [heading]="'Falta la UVT ' + year">
          Mientras no la registres, todas las tiendas usan la del año anterior para los cálculos de {{ year }}.
          <app-button variant="outline" size="sm" (clicked)="openCreate(year)">Registrar UVT {{ year }}</app-button>
        </app-alert-banner>
      }

      <app-card [padding]="false" overflow="visible">
        <div class="p-2 md:px-6 md:py-4 border-b border-border flex items-center justify-between gap-4">
          <div class="min-w-0">
            <h3 class="text-lg font-semibold text-text-primary">UVT por año</h3>
            <p class="text-xs text-text-secondary mt-0.5">
              Todas las organizaciones usan estos valores, salvo las que registren uno propio.
            </p>
          </div>
          <app-button variant="primary" size="sm" (clicked)="openCreate()">
            <app-icon name="plus" [size]="16" slot="icon"></app-icon>
            Nueva UVT
          </app-button>
        </div>
        <div class="p-2 md:p-4">
          <app-responsive-data-view
            [columns]="columns"
            [data]="values()"
            [actions]="actions"
            [cardConfig]="cardConfig"
            [loading]="loading()"
            emptyTitle="Sin UVT registrada"
            emptyDescription="Registra la UVT de cada año con su resolución de la DIAN."
            emptyIcon="calculator"
            [showEmptyAction]="false"
          ></app-responsive-data-view>
        </div>
      </app-card>
    </div>

    <app-modal
      [(isOpen)]="isModalOpen"
      size="md"
      [title]="editing() ? 'Editar UVT ' + editing()!.year : 'Nueva UVT'"
      subtitle="Aplica a todas las organizaciones que no tengan un valor propio"
    >
      <form [formGroup]="form" class="grid grid-cols-1 md:grid-cols-2 gap-4">
        @if (!editing()) {
          <app-input
            label="Año"
            type="number"
            formControlName="year"
            [control]="form.controls.year"
            [required]="true"
          ></app-input>
        }
        <app-input
          label="Valor de la UVT (COP)"
          type="number"
          placeholder="Ej: 52374"
          formControlName="value_cop"
          [control]="form.controls.value_cop"
          [required]="true"
        ></app-input>
        <app-input
          class="md:col-span-2"
          label="Resolución de la DIAN"
          placeholder="Ej: Resolución DIAN 000238 del 15 de diciembre de 2025"
          formControlName="source_ref"
          [maxlength]="255"
        ></app-input>
      </form>
      @if (formYear(); as year) {
        <p class="text-sm text-text-secondary mt-4">
          Rige desde el 1 de enero de {{ year }}.
          @if (variation(); as v) {
            {{ v }}
          }
        </p>
      }
      @if (editing()) {
        <p class="text-sm text-text-secondary mt-2">
          Los documentos ya calculados no cambian; los cálculos nuevos usan el valor corregido.
        </p>
      }
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="isModalOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="formStatus() !== 'VALID' || saving()"
          [loading]="saving()"
          (clicked)="save()"
        >Guardar UVT</app-button>
      </div>
    </app-modal>
  `,
})
export class OfficialUvtComponent {
  private readonly api = inject(OfficialUvtService);
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly values = signal<OfficialUvt[]>([]);
  readonly missingYears = signal<number[]>([]);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly isModalOpen = signal(false);
  readonly editing = signal<OfficialUvt | null>(null);

  readonly form = new FormGroup({
    year: new FormControl<number | null>(null, [
      Validators.required,
      Validators.min(2006),
      Validators.max(new Date().getFullYear() + 1),
    ]),
    value_cop: new FormControl<number | null>(null, [
      Validators.required,
      Validators.min(1),
    ]),
    source_ref: new FormControl('', { nonNullable: true }),
  });
  readonly formStatus = toSignal(this.form.statusChanges, {
    initialValue: this.form.status,
  });
  private readonly formValue = toSignal(this.form.valueChanges, {
    initialValue: this.form.value,
  });
  readonly formYear = computed(() => Number(this.formValue().year) || null);

  /** Ayuda a notar un valor mal digitado antes de que llegue a todas las tiendas. */
  readonly variation = computed(() => {
    const year = this.formYear();
    const value = Number(this.formValue().value_cop);
    const previous = this.values().find((item) => item.year === (year ?? 0) - 1);
    if (!previous || !(value > 0)) return null;
    const pct = (value / previous.value_cop - 1) * 100;
    const text = Math.abs(pct).toFixed(2).replace('.', ',');
    return `${pct >= 0 ? 'Sube' : 'Baja'} ${text} % frente a ${previous.year} (${this.money(previous.value_cop)}).`;
  });

  readonly columns: TableColumn[] = [
    { key: 'year', label: 'Año', sortable: true, priority: 1 },
    {
      key: 'value_cop',
      label: 'Valor',
      align: 'right',
      priority: 1,
      transform: (value) => this.money(value as number),
    },
    {
      key: 'effective_from',
      label: 'Rige desde',
      priority: 2,
      transform: (value) => formatDateOnlyUTC(value as string),
    },
    { key: 'source_ref', label: 'Resolución', priority: 3, defaultValue: '—' },
  ];
  readonly actions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'edit',
      variant: 'info',
      opensDetail: true,
      action: (item: OfficialUvt) => this.openEdit(item),
    },
  ];
  readonly cardConfig: ItemListCardConfig = {
    titleKey: 'year',
    subtitleKey: 'source_ref',
    detailKeys: [
      { key: 'value_cop', label: 'Valor', transform: (value) => this.money(value as number) },
      {
        key: 'effective_from',
        label: 'Rige desde',
        transform: (value) => formatDateOnlyUTC(value as string),
      },
    ],
  };

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.api
      .getAll()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.values.set(list.values);
          this.missingYears.set(list.missing_years);
          this.loading.set(false);
        },
        error: (err) => {
          this.loadError.set(this.errors.humanize(err, 'Inténtalo de nuevo.'));
          this.loading.set(false);
        },
      });
  }

  openCreate(year: number | null = null): void {
    this.editing.set(null);
    this.form.reset({ year, value_cop: null, source_ref: '' });
    this.isModalOpen.set(true);
  }

  openEdit(item: OfficialUvt): void {
    this.editing.set(item);
    this.form.reset({
      year: item.year,
      value_cop: item.value_cop,
      source_ref: item.source_ref ?? '',
    });
    this.isModalOpen.set(true);
  }

  save(): void {
    if (this.form.invalid) return;
    const raw = this.form.getRawValue();
    const dto: SaveOfficialUvt = {
      year: Number(raw.year),
      value_cop: Number(raw.value_cop),
      source_ref: raw.source_ref,
    };
    this.saving.set(true);
    (this.editing() ? this.api.update(dto) : this.api.create(dto))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.isModalOpen.set(false);
          this.toast.success(`UVT ${dto.year} guardada para todas las organizaciones`);
          this.load();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(this.errors.humanize(err, 'No se pudo guardar la UVT.'));
        },
      });
  }

  private money(value: number): string {
    return this.currency.format(Number(value) || 0, 0);
  }
}

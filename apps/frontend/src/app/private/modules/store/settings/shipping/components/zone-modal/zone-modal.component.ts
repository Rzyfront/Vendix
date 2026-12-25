import {Component, computed, input, output, OnInit, inject, signal, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import {
  ShippingZone,
  CreateZoneDto,
} from '../../interfaces/shipping-zones.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import {
  CountryService,
  Department,
  City,
} from '../../../../../../../services/country.service';
import {
  ModalComponent,
  InputComponent,
  ToggleComponent,
  IconComponent,
  MultiSelectorComponent,
  ButtonComponent,
  ToastService,
} from '../../../../../../../shared/components/index';
import { countriesLabel } from '../../utils/shipping-zones.util';
import { dedupeGeoNames, normalizeGeoName } from '../../../../../../../core/utils/geo-name.util';

/** Nombres elegidos por su forma normalizada: «Bogotá» es «Bogotá D.C.». */
const savedNames = (names: string[]): Map<string, string> =>
  new Map(names.map((name) => [normalizeGeoName(name), name]));

@Component({
  selector: 'app-zone-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    InputComponent,
    ToggleComponent,
    IconComponent,
    MultiSelectorComponent,
    ButtonComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      [title]="
        mode() === 'create' ? 'Crear Zona de Envío' : 'Editar Zona de Envío'
      "
      [subtitle]="'Define el alcance geográfico para calcular envíos'"
      (closed)="close.emit()"
      size="md"
    >
      <div slot="header">
        <div
          class="w-10 h-10 rounded-xl bg-indigo-50 flex items-center justify-center border border-indigo-100"
        >
          <app-icon name="map-pin" size="20" class="text-indigo-600"></app-icon>
        </div>
      </div>

      @if (used_by().length > 0) {
        <p
          class="mb-4 rounded-xl border border-border bg-background px-3 py-2 text-xs text-text-secondary"
          role="note"
        >
          La {{ used_by().length === 1 ? 'usa' : 'usan' }}
          <strong>{{ used_by().join(', ') }}</strong>. El cambio aplica a sus
          tarifas en esta zona.
        </p>
      }

      <form
        [formGroup]="form"
        id="zoneForm"
        (ngSubmit)="onSubmit()"
        class="space-y-4"
      >
        <!-- Name -->
        <app-input
          label="Nombre interno"
          placeholder="ej: Zona Norte"
          formControlName="name"
          [required]="true"
          hint="Usado para identificar la zona internamente"
        ></app-input>

        <!-- Display Name -->
        <app-input
          label="Nombre para mostrar (opcional)"
          placeholder="ej: Región Norte del País"
          formControlName="display_name"
          hint="Se muestra a los clientes en el checkout"
        ></app-input>

        <!-- País (Colombia, fijo) -->
        <div
          class="flex items-center gap-3 p-3 rounded-xl border border-[var(--color-border)] bg-gray-50/30"
        >
          <app-icon name="globe" size="18" class="text-text-secondary"></app-icon>
          <div>
            <p class="text-sm font-semibold text-[var(--color-text-primary)]">
              {{ countryLabel() }}
            </p>
            <p class="text-xs text-[var(--color-text-secondary)]">
              País de cobertura
            </p>
          </div>
        </div>

        <!-- Departamentos (múltiples) -->
        <div>
          @if (loadingDepartments()) {
            <div class="flex items-center gap-2 p-3 text-sm text-gray-400">
              <app-icon name="loader-2" size="16" [spin]="true"></app-icon>
              Cargando departamentos...
            </div>
          } @else {
            <app-multi-selector
              label="Departamentos (opcional)"
              formControlName="departments"
              [options]="departmentOptions()"
              [placeholder]="selectedCities().length ? 'Sin departamento' : 'Todo ' + countryLabel()"
              (valueChange)="onDepartmentsChange($event)"
            ></app-multi-selector>
          }
          @if (catalogFailed()) {
            <p class="mt-1.5 px-1 text-xs text-error" role="alert">
              No pudimos cargar todos los lugares.
              <button type="button" class="font-semibold underline" (click)="retryCatalog()">
                Reintentar
              </button>
            </p>
          }
          <p
            class="text-[10px] text-gray-400 mt-1.5 px-1 flex items-center gap-1"
          >
            <app-icon name="info" size="10"></app-icon>
            Puedes elegir varios. Dejar vacío para cubrir todo el país.
          </p>
        </div>

        <!-- Ciudades (cascada desde los departamentos elegidos) -->
        <div>
          @if (loadingCities()) {
            <div class="flex items-center gap-2 p-3 text-sm text-gray-400">
              <app-icon name="loader-2" size="16" [spin]="true"></app-icon>
              Cargando ciudades...
            </div>
          } @else {
            <app-multi-selector
              label="Ciudades específicas (opcional)"
              formControlName="cities"
              [options]="cityOptions()"
              [disabled]="selectedDepartments().length === 0 && selectedCities().length === 0"
              placeholder="Todos los municipios de esos departamentos"
              (valueChange)="onCitiesChange($event)"
            ></app-multi-selector>
          }
          <p
            class="text-[10px] text-gray-400 mt-1.5 px-1 flex items-center gap-1"
          >
            <app-icon name="info" size="10"></app-icon>
            @if (selectedDepartments().length > 0) {
              Dejar vacío para cubrir todos los municipios de esos departamentos.
            } @else if (selectedCities().length > 0) {
              Para agregar otras ciudades, elige su departamento.
            } @else {
              Selecciona primero uno o más departamentos. Dejar vacío para cubrir
              todos sus municipios.
            }
          </p>
        </div>

        <!-- Alcance resultante: la cobertura es lo que más confunde al
             configurar zonas, así que se dice en palabras. -->
        <div
          class="flex items-start gap-2 p-3 rounded-xl border border-[var(--color-border)] bg-gray-50/30"
        >
          <app-icon
            name="map-pin"
            size="14"
            class="text-indigo-600 mt-0.5"
          ></app-icon>
          <p class="text-xs text-[var(--color-text-secondary)]">
            {{ coverageSummary() }}
          </p>
        </div>

        <!-- Códigos postales (opcional) -->
        <app-input
          label="Códigos postales (opcional)"
          placeholder="ej: 51000, 10100, 10200"
          formControlName="zip_codes_text"
          hint="Separa con comas. Dejar vacío para no restringir."
        ></app-input>

        <!-- Estado -->
        <div
          class="flex items-center justify-between p-4 rounded-xl border border-[var(--color-border)] bg-gray-50/30 mt-6"
        >
          <div class="flex items-center gap-3">
            <div
              class="w-8 h-8 rounded-lg bg-green-50 flex items-center justify-center border border-green-100"
            >
              <app-icon
                name="check"
                size="16"
                class="text-green-600"
              ></app-icon>
            </div>
            <div>
              <span class="text-sm font-bold text-[var(--color-text-primary)]"
                >Estado Activo</span
              >
              <p class="text-xs text-[var(--color-text-secondary)]">
                Las zonas inactivas no se usan para calcular envíos.
              </p>
            </div>
          </div>
          <app-toggle formControlName="is_active"></app-toggle>
        </div>
      </form>

      <div slot="footer" class="flex items-center justify-end gap-3 w-full">
        <app-button variant="ghost" (clicked)="close.emit()">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [loading]="isSubmitting()"
          [disabled]="form.invalid"
          (clicked)="onSubmit()"
        >
          <app-icon name="save" size="18" slot="icon" class="mr-2"></app-icon>
          {{ mode() === 'edit' ? 'Guardar Cambios' : 'Crear Zona' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class ZoneModalComponent implements OnInit {
  private destroyRef = inject(DestroyRef);
  readonly zone = input<ShippingZone>();
  readonly mode = input<'create' | 'edit'>('create');
  /** Métodos con tarifa en la zona: se dicen antes de cambiarla. */
  readonly used_by = input<string[]>([]);
  readonly close = output<void>();
  readonly saved = output<ShippingZone>();

  private fb = inject(FormBuilder);
  private shippingService = inject(ShippingMethodsService);
  private countryService = inject(CountryService);
  private toast = inject(ToastService);

  form: FormGroup;
  readonly isSubmitting = signal(false);

  readonly departments = signal<Department[]>([]);
  readonly loadingDepartments = signal(false);
  readonly loadingCities = signal(false);

  /** El catálogo de lugares es externo: si falla, se dice y se puede reintentar. */
  readonly catalogFailed = computed(() => {
    if (this.loadingDepartments() || this.loadingCities()) return false;
    if (!this.hasCatalog()) return false;
    if (this.departments().length === 0) return true;
    const loaded = this.citiesByDepartment();
    // Un nombre que no está en el catálogo no es una falla: reintentar no lo trae.
    return this.selectedDepartments().some(
      (d) => loaded[d]?.length === 0 && !!this.findDepartment(d),
    );
  });

  readonly countryLabel = computed(() =>
    countriesLabel(this.zone()?.countries?.length ? this.zone()!.countries : ['CO']),
  );

  /** El catálogo solo tiene lugares de Colombia. */
  private readonly hasCatalog = computed(() => {
    const countries = this.zone()?.countries ?? [];
    return countries.length === 0 || countries.includes('CO');
  });

  /** Departamento del catálogo, aunque la zona lo tenga escrito distinto. */
  private findDepartment(name: string): Department | undefined {
    const key = normalizeGeoName(name);
    return this.departments().find((d) => normalizeGeoName(d.name) === key);
  }

  /**
   * Ciudades por nombre de departamento. Una zona puede cubrir varios
   * departamentos, así que hay que acumular sus municipios en vez de pisar la
   * lista con cada cambio.
   */
  private readonly citiesByDepartment = signal<Record<string, City[]>>({});

  /** Espejo reactivo de los departamentos elegidos (zoneless: el template lo lee). */
  readonly selectedDepartments = signal<string[]>([]);
  /** Espejo reactivo de las ciudades elegidas. */
  readonly selectedCities = signal<string[]>([]);

  /**
   * Los departamentos del catálogo más los ya guardados en la zona, para que
   * se vean aunque el catálogo no responda o los escriba distinto.
   */
  readonly departmentOptions = computed(() => {
    const selected = savedNames(this.selectedDepartments());
    const names = this.departments().map((d) => selected.get(normalizeGeoName(d.name)) ?? d.name);
    const saved = this.selectedDepartments().filter((d) => !names.includes(d));
    return [...saved, ...names].map((name) => ({ value: name, label: name }));
  });

  /**
   * Unión de los municipios de todos los departamentos seleccionados, más las
   * ciudades ya elegidas que el catálogo no trajo. El nombre del departamento
   * va como `description` porque hay municipios homónimos.
   */
  readonly cityOptions = computed<
    { value: string; label: string; description?: string }[]
  >(() => {
    const byDepartment = this.citiesByDepartment();
    const selected = savedNames(this.selectedCities());
    const options = this.selectedDepartments().flatMap((depName) =>
      (byDepartment[depName] ?? []).map((c) => {
        const name = selected.get(normalizeGeoName(c.name)) ?? c.name;
        return { value: name, label: name, description: depName };
      }),
    );
    const known = new Set(options.map((o) => o.value));
    const saved = this.selectedCities()
      .filter((c) => !known.has(c))
      .map((c) => ({ value: c, label: c }));
    return [...saved, ...options];
  });

  /** Explica en palabras qué va a cubrir la zona con la selección actual. */
  readonly coverageSummary = computed(() => {
    const deps = this.selectedDepartments();
    const cities = this.selectedCities();

    // Una zona puede traer ciudades sin departamento: el cotizador solo cubre esas.
    if (deps.length === 0 && cities.length === 0) {
      return `Esta zona cubrirá todo ${this.countryLabel()}. Sirve como cobertura de respaldo para las direcciones que ninguna otra zona alcance.`;
    }
    if (cities.length === 0) {
      return `Esta zona cubrirá todos los municipios de ${deps.length === 1 ? deps[0] : `${deps.length} departamentos`}.`;
    }
    return `Esta zona cubrirá ${cities.length === 1 ? cities[0] : `${cities.length} municipios`}. Las direcciones de otras ciudades no podrán finalizar la compra salvo que otra zona las cubra.`;
  });

  constructor() {
    this.form = this.fb.group({
      name: ['', [Validators.required, Validators.maxLength(100)]],
      departments: [[] as string[]],
      display_name: ['', Validators.maxLength(100)],
      cities: [[] as string[]],
      zip_codes_text: [''],
      is_active: [true],
    });
  }

  async ngOnInit(): Promise<void> {
    // Primero lo guardado: el formulario no puede esperar a un catálogo externo.
    const currentZone = this.zone();
    if (currentZone && this.mode() === 'edit') this.populateForm(currentZone);

    await this.loadDepartments();
    await this.loadCitiesFor(this.selectedDepartments());
  }

  async retryCatalog(): Promise<void> {
    if (this.departments().length === 0) await this.loadDepartments();
    this.citiesByDepartment.update((current) =>
      Object.fromEntries(Object.entries(current).filter(([, c]) => c.length > 0)),
    );
    await this.loadCitiesFor(this.selectedDepartments());
  }

  private async loadDepartments(): Promise<void> {
    if (!this.hasCatalog()) return;
    this.loadingDepartments.set(true);
    try {
      const deps = await this.countryService.getDepartments();
      this.departments.set([...deps].sort((a, b) => a.name.localeCompare(b.name)));
    } catch {
      this.departments.set([]);
    } finally {
      this.loadingDepartments.set(false);
    }
  }

  /**
   * Carga (y cachea) los municipios de los departamentos indicados que aún no
   * se hayan traído. Nunca descarta lo ya cargado: la zona puede cubrir varios.
   */
  private async loadCitiesFor(depNames: string[]): Promise<void> {
    const pending = depNames.filter(
      (name) => !(name in this.citiesByDepartment()),
    );
    if (pending.length === 0) return;

    this.loadingCities.set(true);
    try {
      const loaded = await Promise.all(
        pending.map(async (name) => {
          const dep = this.findDepartment(name);
          if (!dep) return [name, [] as City[]] as const;
          try {
            return [
              name,
              await this.countryService.getCitiesByDepartment(dep.id),
            ] as const;
          } catch {
            // El catálogo puede caerse; dejamos el departamento sin municipios
            // en vez de romper el modal. La zona igual se puede guardar a nivel
            // de departamento.
            return [name, [] as City[]] as const;
          }
        }),
      );

      this.citiesByDepartment.update((current) => {
        const next = { ...current };
        for (const [name, cities] of loaded) next[name] = cities;
        return next;
      });
    } finally {
      this.loadingCities.set(false);
    }
  }

  private populateForm(zone: ShippingZone): void {
    const depNames = zone.regions ?? [];
    const cityNames = zone.cities ?? [];
    this.form.patchValue({
      name: zone.name,
      display_name: zone.display_name || '',
      departments: depNames,
      cities: cityNames,
      zip_codes_text: zone.zip_codes?.join(', ') || '',
      is_active: zone.is_active,
    });
    this.selectedDepartments.set(depNames);
    this.selectedCities.set(cityNames);
  }

  async onDepartmentsChange(value: (string | number)[]): Promise<void> {
    const depNames = (value ?? []).map((v) => String(v));
    this.selectedDepartments.set(depNames);

    await this.loadCitiesFor(depNames);

    // Quitar las ciudades que ya no pertenecen a ningún departamento elegido.
    // Si el catálogo de alguno no cargó, no se sabe de quién es cada ciudad:
    // no se quita nada (antes se perdían las ciudades guardadas).
    const loaded = this.citiesByDepartment();
    if (depNames.some((d) => !loaded[d]?.length)) return;
    const stillValid = new Set(depNames.flatMap((d) => loaded[d].map((c) => normalizeGeoName(c.name))));
    const prunedCities = this.selectedCities().filter((c) =>
      stillValid.has(normalizeGeoName(c)),
    );
    this.selectedCities.set(prunedCities);
    this.form.patchValue({ cities: prunedCities }, { emitEvent: false });
  }

  onCitiesChange(value: (string | number)[]): void {
    this.selectedCities.set((value ?? []).map((v) => String(v)));
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.isSubmitting.set(true);
    const values = this.form.value;

    const parseList = (text: string): string[] =>
      text
        ? text
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : [];

    // Se persiste el nombre legible del catálogo, pero se deduplica por forma
    // normalizada: el backend resuelve las zonas comparando normalizado, así
    // que "Bogotá" y "bogota" en la misma zona serían la misma entrada.
    const dto: CreateZoneDto = {
      name: values.name,
      // En edición, vaciarlo lo quita (`undefined` lo dejaba como estaba).
      display_name: values.display_name?.trim() || (this.mode() === 'edit' ? null : undefined),
      countries: this.zone()?.countries?.length ? this.zone()!.countries : ['CO'],
      regions: dedupeGeoNames(values.departments ?? []),
      cities: dedupeGeoNames(values.cities ?? []),
      zip_codes: dedupeGeoNames(parseList(values.zip_codes_text)),
      is_active: values.is_active,
    };

    const currentZone = this.zone();
    const currentMode = this.mode();
    const request$ =
      currentZone && currentMode === 'edit'
        ? this.shippingService.updateZone(currentZone.id, dto)
        : this.shippingService.createZone(dto);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (zone) => {
        this.isSubmitting.set(false);
        this.toast.show({
          variant: 'success',
          description:
            currentMode === 'edit'
              ? 'Zona actualizada correctamente'
              : 'Zona creada correctamente',
        });
        this.saved.emit(zone);
        this.close.emit();
      },
      error: (err) => {
        this.isSubmitting.set(false);
        this.toast.show({
          variant: 'error',
          description:
            'Error al guardar la zona: ' + (err.message || 'Error desconocido'),
        });
      },
    });
  }
}

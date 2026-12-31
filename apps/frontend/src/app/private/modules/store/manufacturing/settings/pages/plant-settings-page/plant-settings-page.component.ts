import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormBuilder, FormControl, ReactiveFormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';

import {
  BadgeComponent,
  ButtonComponent,
  DialogService,
  IconComponent,
  SelectorComponent,
  SelectorOption,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../../shared/components/index';

import {
  ManufacturingCostMethod,
  ManufacturingPlant,
  ManufacturingSettings,
} from '../../../interfaces';
import { ManufacturingPlantsService, ManufacturingSettingsService } from '../../../services';
import { PlantFormModalComponent } from '../../components/plant-form-modal/plant-form-modal.component';
import { managerName, plantCountsLabel } from '../../components/plant-form-modal/plant-form.util';
import { SettingRowComponent } from '../../../../settings/center/components/setting-row.component';
import { SettingsGroupComponent } from '../../../../settings/center/components/settings-group.component';
import { sameValue } from '../../../../settings/center/same-value';
import { registerEmbeddedDraft } from '../../../../settings/center/settings-embedded-draft';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { kitchenOnlyProduction } from '../../../../../../../shared/utils/production-site.util';
import { InventoryService } from '../../../../inventory/services/inventory.service';

interface SettingsFormShape {
  default_input_location_id: FormControl<number | null>;
  default_output_location_id: FormControl<number | null>;
  cost_method: FormControl<ManufacturingCostMethod>;
  lot_required: FormControl<boolean>;
}

@Component({
  selector: 'app-plant-settings-page',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    StickyHeaderComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    ToggleComponent,
    SelectorComponent,
    ButtonComponent,
    IconComponent,
    BadgeComponent,
    PlantFormModalComponent,
  ],
  templateUrl: './plant-settings-page.component.html',
})
export class PlantSettingsPageComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly settingsService = inject(ManufacturingSettingsService);
  private readonly plantsService = inject(ManufacturingPlantsService);
  private readonly dialogService = inject(DialogService);
  private readonly inventoryService = inject(InventoryService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly auth = inject(AuthFacade);

  /** The kitchen does not use these defaults, costing method nor required lot. */
  readonly showOrderDefaults = computed(() => !kitchenOnlyProduction(this.auth.storeIndustries()));
  readonly isLoading = signal(false);
  readonly isSaving = signal(false);
  readonly locationOptions = signal<SelectorOption[]>([]);

  // --- QUI-1013: production plants ------------------------------------------
  readonly plants = signal<ManufacturingPlant[]>([]);
  readonly plantsLoading = signal(false);
  readonly plantsError = signal<string | null>(null);
  /** Id of the plant being activated / deactivated. */
  readonly togglingPlantId = signal<number | null>(null);
  /** Id of the plant being marked as the default plant. */
  readonly defaultingPlantId = signal<number | null>(null);
  readonly plantModalOpen = signal(false);
  readonly editingPlant = signal<ManufacturingPlant | null>(null);
  readonly managerName = managerName;
  readonly plantCountsLabel = plantCountsLabel;

  readonly costMethodOptions: SelectorOption[] = [
    {
      value: 'fifo',
      label: 'PEPS (FIFO)',
      description: 'Consume primero las capas de costo más antiguas',
    },
    {
      value: 'cpp',
      label: 'Costo promedio ponderado (CPP)',
      description: 'Usa el costo promedio vigente de cada insumo',
    },
  ];

  readonly form = this.fb.nonNullable.group<SettingsFormShape>({
    default_input_location_id: this.fb.nonNullable.control<number | null>(null),
    default_output_location_id: this.fb.nonNullable.control<number | null>(null),
    cost_method: this.fb.nonNullable.control<ManufacturingCostMethod>('fifo'),
    lot_required: this.fb.nonNullable.control(false),
  });

  private readonly formValue = toSignal(this.form.valueChanges, { initialValue: this.form.value });
  /** Last values read from or kept by the server. */
  private readonly savedValue = signal(this.form.getRawValue());
  private readonly dirty = computed(
    () => !this.isLoading() && !sameValue({ ...this.savedValue(), ...this.formValue() }, this.savedValue()),
  );
  /** In Configuración the common bar saves; here, the button of the header. */
  protected readonly embedded = registerEmbeddedDraft({
    dirty: this.dirty,
    saving: this.isSaving,
    save: () => this.save(),
    discard: () => this.form.reset(this.savedValue()),
  });

  readonly headerActions = computed<StickyHeaderActionButton[]>(() => this.embedded || !this.showOrderDefaults() ? [] : [
    {
      id: 'save',
      label: 'Guardar cambios',
      icon: 'save',
      variant: 'primary',
      loading: this.isSaving(),
      disabled: this.isSaving() || this.isLoading(),
    },
  ]);

  ngOnInit(): void {
    this.loadLocations();
    this.loadSettings();
    this.loadPlants();
  }

  loadPlants(): void {
    this.plantsLoading.set(true);
    this.plantsError.set(null);
    this.plantsService
      .list(true)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.plants.set(rows);
          this.plantsLoading.set(false);
        },
        error: (error: unknown) => {
          this.plantsError.set(
            typeof error === 'string' ? error : 'No se pudieron cargar las plantas',
          );
          this.plantsLoading.set(false);
        },
      });
  }

  openPlantForm(plant: ManufacturingPlant | null): void {
    this.editingPlant.set(plant);
    this.plantModalOpen.set(true);
  }

  /**
   * «Planta por defecto»: produces every product without its own plant. The
   * server unmarks the previous one in the same transaction.
   */
  setDefaultPlant(plant: ManufacturingPlant): void {
    if (this.defaultingPlantId() != null) return;
    this.defaultingPlantId.set(plant.id);
    this.plantsService
      .setDefault(plant.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.defaultingPlantId.set(null);
          this.toastService.success(`«${plant.name}» es ahora la planta por defecto`);
          this.loadPlants();
        },
        error: (error: unknown) => {
          this.defaultingPlantId.set(null);
          this.toastService.error(
            typeof error === 'string' ? error : 'No se pudo marcar la planta por defecto',
          );
        },
      });
  }

  /** Deactivating keeps the plant and its orders; it only stops new orders and sessions. */
  async togglePlant(plant: ManufacturingPlant): Promise<void> {
    if (this.togglingPlantId() != null) return;
    const activate = !plant.is_active;
    if (!activate) {
      const ok = await this.dialogService.confirm({
        title: 'Desactivar planta',
        message: `«${plant.name}» no recibirá órdenes nuevas ni aparecerá en la producción del día. Sus órdenes cerradas se conservan. Puedes volver a activarla cuando quieras.`,
        confirmText: 'Desactivar',
        cancelText: 'Volver',
        confirmVariant: 'danger',
      });
      if (!ok) return;
    }
    this.togglingPlantId.set(plant.id);
    this.plantsService
      .update(plant.id, { is_active: activate })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.togglingPlantId.set(null);
          this.toastService.success(activate ? 'Planta activada' : 'Planta desactivada');
          this.loadPlants();
        },
        error: (error: unknown) => {
          this.togglingPlantId.set(null);
          this.toastService.error(
            typeof error === 'string' ? error : 'No se pudo actualizar la planta',
          );
        },
      });
  }

  private loadLocations(): void {
    this.inventoryService
      .getLocations({ is_active: true })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) =>
          this.locationOptions.set(
            (res.data ?? []).map((l) => ({
              value: l.id,
              label: l.name + (l.code ? ` (${l.code})` : ''),
            })),
          ),
        error: () => this.toastService.error('No se pudieron cargar las bodegas'),
      });
  }

  private loadSettings(): void {
    this.isLoading.set(true);
    this.settingsService
      .get()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (s) => {
          this.patch(s);
          this.isLoading.set(false);
        },
        error: (error) => {
          this.toastService.error(
            typeof error === 'string' ? error : 'No se pudo cargar la configuración',
          );
          this.isLoading.set(false);
        },
      });
  }

  /** `sent`: what a save carried. A field changed since then keeps its new value, unsaved. */
  private patch(s: ManufacturingSettings, sent = this.form.getRawValue()): void {
    const saved = {
      default_input_location_id: s.default_input_location_id ?? null,
      default_output_location_id: s.default_output_location_id ?? null,
      cost_method: s.cost_method ?? 'fifo',
      lot_required: !!s.lot_required,
    };
    const now = this.form.getRawValue();
    this.savedValue.set(saved);
    this.form.reset({
      default_input_location_id:
        now.default_input_location_id === sent.default_input_location_id
          ? saved.default_input_location_id
          : now.default_input_location_id,
      default_output_location_id:
        now.default_output_location_id === sent.default_output_location_id
          ? saved.default_output_location_id
          : now.default_output_location_id,
      cost_method: now.cost_method === sent.cost_method ? saved.cost_method : now.cost_method,
      lot_required: now.lot_required === sent.lot_required ? saved.lot_required : now.lot_required,
    });
  }

  onHeaderAction(actionId: string): void {
    if (actionId === 'save') void this.save();
  }

  /** `true` when the server kept everything on screen. */
  async save(): Promise<boolean> {
    if (this.isSaving()) return false;
    const raw = this.form.getRawValue();
    this.isSaving.set(true);
    try {
      const saved = await firstValueFrom(
        this.settingsService.update({
          default_input_location_id:
            raw.default_input_location_id != null ? Number(raw.default_input_location_id) : null,
          default_output_location_id:
            raw.default_output_location_id != null ? Number(raw.default_output_location_id) : null,
          cost_method: raw.cost_method,
          lot_required: raw.lot_required,
        }),
      );
      this.patch(saved, raw);
      this.toastService.success('Configuración de planta guardada');
      return !this.dirty();
    } catch (error) {
      this.toastService.error(
        typeof error === 'string' ? error : 'Error al guardar la configuración',
      );
      return false;
    } finally {
      this.isSaving.set(false);
    }
  }
}

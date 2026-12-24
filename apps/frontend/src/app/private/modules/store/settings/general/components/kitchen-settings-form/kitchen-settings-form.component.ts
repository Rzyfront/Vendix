import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import type {
  HybridPrintTrigger,
  HybridPrintingSettings,
  KitchenMode,
} from '../../../../../../../core/models/store-settings.interface';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { SettingChoiceComponent } from '../../../center/components/setting-choice.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';
import { KdsStationsService } from '../../../../restaurant-ops/kds/services/kds-stations.service';
import type { KdsStation } from '../../../../restaurant-ops/kds/interfaces/kds-station.interface';
import {
  normalizeHybridPrintTrigger,
  normalizeKitchenMode,
} from '../../../../restaurant-ops/kds/services/kitchen-ticket-print.service';

/** Lo que esta sección lee y escribe de `settings.restaurant`. */
export interface KitchenSettingsValue {
  kitchen_mode?: KitchenMode;
  hybrid_printing?: HybridPrintingSettings;
}

interface KitchenModeOption {
  readonly value: KitchenMode;
  readonly label: string;
  /** What happens when an order goes to the kitchen, in one line. */
  readonly hint: string;
}

interface PrintTriggerOption {
  readonly value: HybridPrintTrigger;
  readonly label: string;
  readonly hint: string;
}

const KITCHEN_MODES: ReadonlyArray<KitchenModeOption> = [
  { value: 'physical', label: 'Físico', hint: 'Comandas impresas, sin pantalla' },
  { value: 'virtual', label: 'Virtual', hint: 'Pantalla de cocina, sin papel' },
  { value: 'hybrid', label: 'Híbrido', hint: 'Pantalla y comanda impresa' },
];

const PRINT_TRIGGERS: ReadonlyArray<PrintTriggerOption> = [
  { value: 'on_preparation', label: 'Al preparar', hint: 'Cuando cocina toca «Iniciar»' },
  { value: 'on_fire', label: 'Al enviar', hint: 'En el equipo que envía el pedido' },
  { value: 'manual', label: 'Solo si la pides', hint: 'Con «Imprimir comanda»' },
];

/**
 * QUI-1301 — Configuración › Mesas › Cocina: modo de cocina (Físico · Virtual ·
 * Híbrido) y, solo en híbrido, cuándo se imprime la comanda y qué estaciones
 * imprimen. Emite el bloque parcial; la página lo mezcla en `restaurant`.
 */
@Component({
  selector: 'app-kitchen-settings-form',
  standalone: true,
  imports: [ToggleComponent, SpinnerComponent, ButtonComponent, SettingRowComponent, SettingChoiceComponent],
  host: { class: 'block' },
  templateUrl: './kitchen-settings-form.component.html',
})
export class KitchenSettingsForm {
  private readonly stationsService = inject(KdsStationsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly settings = input.required<KitchenSettingsValue>();
  readonly settingsChange = output<KitchenSettingsValue>();

  readonly modes = KITCHEN_MODES;
  readonly triggers = PRINT_TRIGGERS;

  readonly mode = computed(() => normalizeKitchenMode(this.settings().kitchen_mode));
  readonly isHybrid = computed(() => this.mode() === 'hybrid');
  readonly trigger = computed(() =>
    normalizeHybridPrintTrigger(this.settings().hybrid_printing?.print_trigger),
  );
  private readonly screenOnly = computed(
    () => new Set(this.settings().hybrid_printing?.screen_only_kds_ids ?? []),
  );
  readonly selectedMode = computed(
    () => KITCHEN_MODES.find((m) => m.value === this.mode()) ?? KITCHEN_MODES[1],
  );

  readonly selectedTrigger = computed(
    () => PRINT_TRIGGERS.find((t) => t.value === this.trigger()) ?? PRINT_TRIGGERS[2],
  );

  /** Estaciones activas: solo se piden la primera vez que se ve el híbrido. */
  readonly stations = signal<KdsStation[]>([]);
  readonly stationsLoading = signal(false);
  readonly stationsError = signal(false);
  private stationsRequested = false;

  readonly printingCount = computed(
    () => this.stations().filter((s) => this.stationPrints(s.id)).length,
  );

  constructor() {
    effect(() => {
      if (this.isHybrid() && !this.stationsRequested) this.loadStations();
    });
  }

  stationPrints(kdsId: number): boolean {
    return !this.screenOnly().has(kdsId);
  }

  selectMode(value: KitchenMode): void {
    if (value === this.mode()) return;
    this.emit({ kitchen_mode: value });
  }

  selectTrigger(value: HybridPrintTrigger): void {
    if (value === this.trigger()) return;
    this.emit({ hybrid_printing: { ...this.currentPrinting(), print_trigger: value } });
  }

  setStationPrints(kdsId: number, prints: boolean): void {
    const ids = new Set(this.screenOnly());
    if (prints) ids.delete(kdsId);
    else ids.add(kdsId);
    this.emit({
      hybrid_printing: {
        ...this.currentPrinting(),
        screen_only_kds_ids: [...ids].sort((a, b) => a - b),
      },
    });
  }

  retryStations(): void {
    this.loadStations();
  }

  private currentPrinting(): HybridPrintingSettings {
    return {
      print_trigger: this.trigger(),
      screen_only_kds_ids: [...this.screenOnly()],
    };
  }

  private emit(patch: KitchenSettingsValue): void {
    this.settingsChange.emit({
      kitchen_mode: this.mode(),
      hybrid_printing: this.currentPrinting(),
      ...patch,
    });
  }

  private loadStations(): void {
    this.stationsRequested = true;
    this.stationsLoading.set(true);
    this.stationsError.set(false);
    this.stationsService
      .listStations()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.stations.set(rows.filter((s) => s.is_active));
          this.stationsLoading.set(false);
        },
        error: () => {
          this.stationsLoading.set(false);
          this.stationsError.set(true);
        },
      });
  }
}

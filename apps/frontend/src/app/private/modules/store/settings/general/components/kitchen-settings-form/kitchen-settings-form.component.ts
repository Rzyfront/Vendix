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
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { BadgeComponent } from '../../../../../../../shared/components/badge/badge.component';
import { AlertBannerComponent } from '../../../../../../../shared/components/alert-banner/alert-banner.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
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
  readonly title: string;
  readonly description: string;
  /** Lo que pasa al enviar un pedido a cocina en este modo. */
  readonly onFire: string;
  readonly icon: 'printer' | 'monitor' | 'layers';
  readonly badge?: string;
}

interface PrintTriggerOption {
  readonly value: HybridPrintTrigger;
  readonly title: string;
  readonly description: string;
  readonly icon: 'play' | 'send' | 'mouse-pointer-click';
  readonly badge?: string;
}

const KITCHEN_MODES: ReadonlyArray<KitchenModeOption> = [
  {
    value: 'physical',
    title: 'Físico',
    description: 'Comandas impresas, sin pantalla de cocina.',
    onFire:
      'Se imprime la comanda en el equipo que envía y los platos se entregan a mano.',
    icon: 'printer',
  },
  {
    value: 'virtual',
    title: 'Virtual',
    description: 'Pantalla de cocina (KDS), sin papel.',
    onFire:
      'El pedido aparece en el KDS «En espera» y cocina lo avanza en la pantalla.',
    icon: 'monitor',
    badge: 'Por defecto',
  },
  {
    value: 'hybrid',
    title: 'Híbrido',
    description: 'Pantalla de cocina y comanda impresa a la vez.',
    onFire:
      'El pedido llega al KDS como en virtual y además se imprime la comanda cuando tú elijas.',
    icon: 'layers',
  },
];

const PRINT_TRIGGERS: ReadonlyArray<PrintTriggerOption> = [
  {
    value: 'on_preparation',
    title: 'Al pasar a preparación',
    description:
      'Se imprime sola cuando cocina toca «Iniciar» en el KDS, en ese mismo equipo. Una sola vez por ticket: si vuelve a espera, no se repite.',
    icon: 'play',
  },
  {
    value: 'on_fire',
    title: 'Al enviar a cocina',
    description:
      'Se imprime sola en el equipo que envía el pedido (POS, mesa u orden).',
    icon: 'send',
  },
  {
    value: 'manual',
    title: 'Solo cuando la pida',
    description:
      'Nada se imprime solo. Usa «Imprimir comanda» en la orden o la mesa, o «Reimprimir comanda» en el KDS.',
    icon: 'mouse-pointer-click',
    badge: 'Por defecto',
  },
];

/**
 * QUI-1301 — Configuración › Mesas › Cocina: modo de cocina (Físico · Virtual ·
 * Híbrido) y, solo en híbrido, cuándo se imprime la comanda y qué estaciones
 * imprimen. Emite el bloque parcial; la página lo mezcla en `restaurant`.
 */
@Component({
  selector: 'app-kitchen-settings-form',
  standalone: true,
  imports: [IconComponent, ToggleComponent, BadgeComponent, AlertBannerComponent, SpinnerComponent],
  templateUrl: './kitchen-settings-form.component.html',
  styleUrl: './kitchen-settings-form.component.scss',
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

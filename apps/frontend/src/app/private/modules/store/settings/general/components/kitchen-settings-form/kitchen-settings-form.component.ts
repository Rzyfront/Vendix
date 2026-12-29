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
  KitchenAutoFireSettings,
  KitchenAutoFireSource,
  KitchenMode,
} from '../../../../../../../core/models/store-settings.interface';
import { KitchenPrintLiveService, type KitchenPrintStatus } from '../../../../../../../shared/services/kitchen-print/kitchen-print-live.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../../../../core/utils/api-error-handler';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SpinnerComponent } from '../../../../../../../shared/components/spinner/spinner.component';
import { SettingChoiceComponent } from '../../../center/components/setting-choice.component';
import { SettingLinkComponent } from '../../../center/components/setting-link.component';
import { PRINTERS_ROUTE } from '../../../center/settings-center.constant';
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
  kitchen_auto_fire?: KitchenAutoFireSettings;
  /** Los dos orígenes que ya tenían ajuste propio en «Mesas». */
  tables_auto_fire_on_add?: boolean;
  qr_auto_fire?: boolean;
}

/** Un origen de «Ajustar por origen»: con su clave propia, o en `sources`. */
interface AutoFireOrigin {
  readonly id: 'tables_auto_fire_on_add' | 'qr_auto_fire' | KitchenAutoFireSource;
  readonly label: string;
  readonly hint: string;
}

const AUTO_FIRE_ORIGINS: readonly AutoFireOrigin[] = [
  { id: 'tables_auto_fire_on_add', label: 'Mesas', hint: 'Al agregar productos a la cuenta' },
  { id: 'qr_auto_fire', label: 'QR de la mesa', hint: 'Lo que pide el cliente desde su celular' },
  { id: 'counter', label: 'Caja', hint: 'Al guardar o cobrar; un domicilio, al cobrarlo. Apagado, imprime el equipo que cobra' },
  { id: 'online', label: 'Tienda en línea', hint: 'Al quedar pagado; contra entrega, al pedir' },
  { id: 'delivery_chat', label: 'Domicilios y pedidos por chat', hint: 'Al crear la orden desde la conversación' },
  { id: 'scheduled', label: 'Programados', hint: 'Al empezar la hora elegida' },
  { id: 'vex', label: 'Vex y flujos', hint: 'Lo que crean el asistente y los flujos' },
];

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

/** Nombre legible del equipo para la lista: «Chrome en Windows». */
function deviceName(): string {
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : 'Safari';
  const system = /Windows/.test(agent) ? 'Windows' : /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iPhone o iPad' : /Mac/.test(agent) ? 'Mac' : 'este equipo';
  return `${browser} en ${system}`;
}

/**
 * QUI-1301 — Configuración › Mesas › Cocina: modo de cocina (Físico · Virtual ·
 * Híbrido) y, solo en híbrido, cuándo se imprime la comanda y qué estaciones
 * imprimen. Emite el bloque parcial; la página lo mezcla en `restaurant`.
 */
@Component({
  selector: 'app-kitchen-settings-form',
  standalone: true,
  imports: [ToggleComponent, SpinnerComponent, ButtonComponent, SettingRowComponent, SettingChoiceComponent, SettingLinkComponent],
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
  readonly triggerHint = computed(() =>
    this.autoFire() && this.trigger() === 'on_fire'
      ? 'Donde está la impresora'
      : this.selectedTrigger().hint,
  );

  // ------------------------------------------ QUI-1484 «Enviar a cocina al pedir»

  private readonly kitchenPrint = inject(KitchenPrintLiveService);
  private readonly toast = inject(ToastService);
  readonly printersRoute = PRINTERS_ROUTE;
  readonly origins = AUTO_FIRE_ORIGINS;

  readonly autoFire = computed(() => this.settings().kitchen_auto_fire?.enabled === true);
  readonly adjusting = signal(false);
  readonly originsOn = computed(() => AUTO_FIRE_ORIGINS.filter((o) => this.originOn(o)).length);
  readonly autoFireHint = computed(() => {
    if (this.autoFire()) {
      return this.printsAlone()
        ? 'El pedido va solo a cocina y la comanda sale donde está la impresora'
        : 'El pedido va solo a cocina, venga de donde venga';
    }
    const tables = this.settings().tables_auto_fire_on_add === true;
    const qr = this.settings().qr_auto_fire === true && this.mode() !== 'physical';
    if (tables || qr) {
      return `Hoy solo ${[tables && 'mesas', qr && 'QR de la mesa'].filter(Boolean).join(' y ')}`;
    }
    return 'Sin que nadie toque «Enviar», venga de donde venga el pedido';
  });
  /** Con pantalla no sale papel; en híbrido, solo «Al enviar». */
  readonly printsAlone = computed(
    () => this.mode() === 'physical' || (this.isHybrid() && this.trigger() === 'on_fire'),
  );

  /** Quién imprime, según el servidor. Solo se pide si la comanda sale sola. */
  readonly printStatus = signal<KitchenPrintStatus | null>(null);
  readonly markingDevice = signal(false);
  private statusRequested = false;
  readonly thisDevicePrints = computed(() => this.printStatus()?.device?.is_this === true);
  /** Áreas sin impresora cuando otras sí tienen: «Bar y Parrilla». */
  private readonly uncovered = computed(() =>
    new Intl.ListFormat('es').format(this.printStatus()?.areas_without_printer ?? []),
  );
  readonly nobodyPrints = computed(() => {
    const status = this.printStatus();
    return !!status && !status.printer_ready && !status.device && !this.uncovered();
  });
  readonly whoPrintsWarning = computed(() => {
    if (this.nobodyPrints()) {
      return 'Nadie las imprime todavía. Pon una impresora o marca este equipo.';
    }
    return this.uncovered() && !this.printStatus()?.device
      ? `Sin impresora: ${this.uncovered()}. Ponle una o marca este equipo.`
      : '';
  });
  readonly whoPrintsHint = computed(() => {
    const status = this.printStatus();
    if (!status || this.nobodyPrints()) return '';
    if (status.printer_ready) return 'Las impresoras de Vendix Print: la del área o la de la caja';
    if (!status.device) return '';
    const device = status.device.is_this
      ? 'Este equipo, con Vendix abierto'
      : `«${status.device.name}»${status.device.is_online ? '' : ', que ahora no tiene Vendix abierto'}`;
    return this.uncovered()
      ? `Las impresoras de Vendix Print. Lo de ${this.uncovered()}: ${device}`
      : device;
  });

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
    effect(() => {
      if (this.autoFire() && this.printsAlone() && !this.statusRequested) {
        this.statusRequested = true;
        void this.loadPrintStatus();
      }
    });
  }

  originOn({ id }: AutoFireOrigin): boolean {
    if (id === 'tables_auto_fire_on_add' || id === 'qr_auto_fire') return this.settings()[id] === true;
    return this.settings().kitchen_auto_fire?.sources?.[id] !== false;
  }

  /**
   * Encender cubre todos los orígenes; después se puede apagar alguno. Mesas y QR
   * se guardan como estaban para que apagar los devuelva, aunque sea otro día.
   */
  setAutoFire(enabled: boolean): void {
    const { tables_auto_fire_on_add, qr_auto_fire, kitchen_auto_fire } = this.settings();
    if (enabled) {
      const before = {
        tables_auto_fire_on_add: tables_auto_fire_on_add === true,
        qr_auto_fire: qr_auto_fire === true,
      };
      this.emit({
        kitchen_auto_fire: { enabled, before },
        tables_auto_fire_on_add: true,
        qr_auto_fire: true,
      });
      return;
    }
    this.emit({
      kitchen_auto_fire: { enabled },
      tables_auto_fire_on_add: kitchen_auto_fire?.before?.tables_auto_fire_on_add === true,
      qr_auto_fire: kitchen_auto_fire?.before?.qr_auto_fire === true,
    });
  }

  setOrigin({ id }: AutoFireOrigin, on: boolean): void {
    if (id === 'tables_auto_fire_on_add' || id === 'qr_auto_fire') {
      this.emit({ [id]: on });
      return;
    }
    const current = this.settings().kitchen_auto_fire;
    this.emit({
      kitchen_auto_fire: { ...current, enabled: true, sources: { ...current?.sources, [id]: on } },
    });
  }

  /** Se guarda al instante: es de este equipo, no del formulario. */
  async setThisDevice(on: boolean): Promise<void> {
    if (this.markingDevice()) return;
    this.markingDevice.set(true);
    try {
      this.printStatus.set(await this.kitchenPrint.setThisDevice(on, deviceName()));
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.markingDevice.set(false);
    }
  }

  private async loadPrintStatus(): Promise<void> {
    try {
      this.printStatus.set(await this.kitchenPrint.fetchStatus());
    } catch {
      // Sin respuesta no se afirma nada de quién imprime.
      this.statusRequested = false;
    }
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

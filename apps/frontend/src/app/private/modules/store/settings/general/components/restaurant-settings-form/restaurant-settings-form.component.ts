import { Component, computed, effect, input, output, signal } from '@angular/core';

import { ReactiveFormsModule, FormGroup, FormControl } from '@angular/forms';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingChoiceComponent } from '../../../center/components/setting-choice.component';
import { SettingRowComponent } from '../../../center/components/setting-row.component';

export type QrScanBehavior = 'menu_only' | 'mark_occupied' | 'open_tab' | 'require_staff';

import type {
  HybridPrintingSettings,
  KitchenAutoFireSettings,
  KitchenMode,
} from '../../../../../../../core/models/store-settings.interface';

export type { KitchenMode };

export interface RestaurantSettings {
  enable_table_checkout: boolean;
  /** QUI-1301 — lo edita la sección «Cocina» (`KitchenSettingsForm`). */
  kitchen_mode?: KitchenMode;
  hybrid_printing?: HybridPrintingSettings;
  /** QUI-1484 — también lo edita «Cocina». */
  kitchen_auto_fire?: KitchenAutoFireSettings;
  qr_scan_behavior?: QrScanBehavior;
  qr_auto_fire?: boolean;
  tables_auto_fire_on_add?: boolean;
  /** QUI-1313 — «No permitir cerrar mesa sin pago». Missing resolves to off. */
  block_close_without_payment?: boolean;
  /**
   * QUI-1321 — «Buscar productos por categorías» en el modal «Agregar a la
   * cuenta» de las mesas. Missing resolves to off (busca por productos).
   */
  table_search_by_categories?: boolean;
  /** QUI-1458 — «Entregas automáticas». Missing resolves to off. */
  auto_delivery?: boolean;
}

interface QrScanBehaviorOption {
  readonly value: QrScanBehavior;
  readonly label: string;
  /** What happens at the table after the scan, in one line. */
  readonly hint: string;
  /**
   * `true` when the guest can order alone. In the other modes the backend
   * answers 409 to `addOrderItems` (`EcommerceTablesService.addOrderItems`).
   */
  readonly allowsSelfOrder: boolean;
}

// Same behavior as `EcommerceTablesService.resolveByToken` (backend).
const QR_SCAN_BEHAVIORS: ReadonlyArray<QrScanBehaviorOption> = [
  { value: 'menu_only', label: 'Solo carta', hint: 'El cliente ve la carta y llama al mesero', allowsSelfOrder: false },
  { value: 'mark_occupied', label: 'Ocupar mesa', hint: 'Ve la carta y la mesa queda ocupada', allowsSelfOrder: false },
  { value: 'open_tab', label: 'Abrir cuenta', hint: 'El cliente pide solo, sin esperar', allowsSelfOrder: true },
  { value: 'require_staff', label: 'Requiere mesero', hint: 'Pide cuando un mesero lo aprueba', allowsSelfOrder: true },
];

@Component({
  selector: 'app-restaurant-settings-form',
  standalone: true,
  imports: [ReactiveFormsModule, ToggleComponent, SettingRowComponent, SettingChoiceComponent],
  host: { class: 'block' },
  templateUrl: './restaurant-settings-form.component.html',
})
export class RestaurantSettingsForm {
  readonly settings = input.required<RestaurantSettings>();
  readonly settingsChange = output<RestaurantSettings>();

  readonly qrScanBehaviors = QR_SCAN_BEHAVIORS;

  /**
   * Espejos en señal del formulario. Los FormControl no son señales: leerlos
   * dentro de un `computed` lo congelaría en el valor inicial, y el aviso de
   * auto-disparo depende justamente de la combinación vigente.
   */
  readonly selectedBehavior = signal<QrScanBehavior>('menu_only');
  readonly autoFire = signal(false);

  /** Metadatos del modo seleccionado, para el aviso contextual. */
  readonly selectedBehaviorOption = computed(
    () =>
      QR_SCAN_BEHAVIORS.find((opt) => opt.value === this.selectedBehavior()) ??
      QR_SCAN_BEHAVIORS[0],
  );

  /**
   * El auto-disparo sólo actúa cuando el comensal AGREGA platos a la cuenta, y
   * eso únicamente los modos `open_tab` y `require_staff` lo permiten (el resto
   * responde 409). Con `menu_only` o `mark_occupied` el interruptor queda
   * encendido y sin efecto: hay que decirlo, no dejar que lo descubra un lunes.
   */
  readonly autoFireHasNoEffect = computed(
    () => this.autoFire() && !this.selectedBehaviorOption().allowsSelfOrder,
  );

  form: FormGroup = new FormGroup({
    enable_table_checkout: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
    // QUI-1313 — con saldo por cobrar, la mesa no se cierra ni se libera.
    block_close_without_payment: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
    // QUI-1321 — el modal «Agregar a la cuenta» abre en la lista de categorías.
    table_search_by_categories: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
    // QUI-1458 — nada queda pendiente de «Entregar».
    auto_delivery: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
    qr_scan_behavior: new FormControl<QrScanBehavior>('menu_only', {
      nonNullable: true,
    }),
    qr_auto_fire: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
    tables_auto_fire_on_add: new FormControl<boolean>(false, {
      nonNullable: true,
    }),
  });

  get enableTableCheckoutControl(): FormControl<boolean> {
    return this.form.get('enable_table_checkout') as FormControl<boolean>;
  }

  get blockCloseWithoutPaymentControl(): FormControl<boolean> {
    return this.form.get('block_close_without_payment') as FormControl<boolean>;
  }

  get tableSearchByCategoriesControl(): FormControl<boolean> {
    return this.form.get('table_search_by_categories') as FormControl<boolean>;
  }

  get autoDeliveryControl(): FormControl<boolean> {
    return this.form.get('auto_delivery') as FormControl<boolean>;
  }

  get qrScanBehaviorControl(): FormControl<QrScanBehavior> {
    return this.form.get('qr_scan_behavior') as FormControl<QrScanBehavior>;
  }

  get qrAutoFireControl(): FormControl<boolean> {
    return this.form.get('qr_auto_fire') as FormControl<boolean>;
  }

  get tablesAutoFireOnAddControl(): FormControl<boolean> {
    return this.form.get('tables_auto_fire_on_add') as FormControl<boolean>;
  }

  constructor() {
    effect(() => {
      const current = this.settings();
      if (current) {
        this.form.patchValue(
          {
            ...current,
            block_close_without_payment:
              current.block_close_without_payment === true,
            table_search_by_categories:
              current.table_search_by_categories === true,
            auto_delivery: current.auto_delivery === true,
          },
          { emitEvent: false },
        );
        this.syncMirrors();
      }
    });
  }

  onBehaviorChange(behavior: QrScanBehavior): void {
    this.qrScanBehaviorControl.setValue(behavior);
    this.onFieldChange();
  }

  onFieldChange() {
    this.syncMirrors();
    if (this.form.valid) {
      // QUI-1301 — el modo de cocina vive en su propia sección: se conserva
      // tal cual llegó para no pisarlo desde los ajustes de mesas.
      this.settingsChange.emit({
        ...this.settings(),
        ...this.form.value,
      } as RestaurantSettings);
    }
  }

  /** Empuja el estado del formulario a las señales que lee la plantilla. */
  private syncMirrors(): void {
    this.selectedBehavior.set(this.qrScanBehaviorControl.value ?? 'menu_only');
    this.autoFire.set(this.qrAutoFireControl.value === true);
  }
}

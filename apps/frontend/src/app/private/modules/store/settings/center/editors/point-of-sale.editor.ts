import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type {
  ScaleDeviceConfig,
  VariableBarcodeFormat,
} from '../../../../../../core/models/store-settings.interface';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { PosScaleService } from '../../../pos/services/pos-scale.service';
import { VariableBarcodeFormatsModalComponent } from '../../general/components/variable-barcode-formats-modal.component';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';
import { settingsFieldsOf } from '../settings-fields';

const LABELS = 'pos.barcode_scanner.variable_barcodes';
const DEVICE: ScaleDeviceConfig = { baud_rate: 9600, data_bits: 8, stop_bits: 1, parity: 'none', protocol: 'generic' };

/** «Punto de venta»: the fields, the scale test and the labels of the scale. */
@Component({
  selector: 'app-point-of-sale-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [
    ButtonComponent,
    SettingFieldsComponent,
    SettingRowComponent,
    SettingsEditorComponent,
    ToggleComponent,
    VariableBarcodeFormatsModalComponent,
  ],
  template: `
    <app-settings-editor label="Punto de venta">
      <ng-template #rows>
        <app-setting-fields [fields]="fields" />
        @if (scaleOn()) {
          <app-setting-row
            settingId="bascula-prueba"
            entry="venta-peso"
            name="Probar la báscula"
            [hint]="canTest ? 'Lee el peso una vez' : 'Usa Chrome o Edge en la caja'"
          >
            <app-button
              variant="outline"
              size="sm"
              [disabled]="!canTest"
              [loading]="testing()"
              (clicked)="testScale()"
            >
              Probar
            </app-button>
          </app-setting-row>
          @if (scannerOn()) {
            <app-setting-row
              settingId="etiquetas-balanza"
              entry="venta-peso"
              name="Etiquetas de balanza"
              hint="El código ya trae el peso"
              [warning]="labelsOn() && !activeFormats() ? 'Activa al menos un formato' : ''"
            >
              <div class="flex items-center gap-2">
                @if (labelsOn()) {
                  <app-button variant="outline" size="sm" (clicked)="formatsOpen.set(true)">Formatos</app-button>
                }
                <app-toggle
                  ariaLabel="Etiquetas de balanza"
                  [checked]="labelsOn()"
                  (toggled)="store.set(labels + '.enabled', $event, false)"
                />
              </div>
            </app-setting-row>
          }
        }
      </ng-template>
    </app-settings-editor>
    <app-variable-barcode-formats-modal
      [(isOpen)]="formatsOpen"
      [formats]="formats()"
      (save)="store.set(labels + '.formats', $event, [])"
    />
  `,
})
export class PointOfSaleEditor {
  protected readonly store = inject(SettingsEditorStore);
  private readonly scale = inject(PosScaleService);
  private readonly toast = inject(ToastService);

  protected readonly fields = settingsFieldsOf('punto-venta');
  protected readonly labels = LABELS;
  protected readonly canTest = this.scale.isWebSerialSupported();
  protected readonly testing = signal(false);
  protected readonly formatsOpen = signal(false);

  protected readonly scaleOn = computed(() => this.store.value('pos.scale.enabled', false));
  protected readonly scannerOn = computed(() => this.store.value('pos.barcode_scanner.enabled', false));
  protected readonly labelsOn = computed(() => this.store.value(`${LABELS}.enabled`, false));
  protected readonly formats = computed(() => this.store.value<VariableBarcodeFormat[]>(`${LABELS}.formats`, []));
  protected readonly activeFormats = computed(() => this.formats().filter(({ enabled }) => enabled).length);

  /** With what is on screen, also before saving. */
  protected async testScale(): Promise<void> {
    this.testing.set(true);
    this.scale.configure(
      Object.fromEntries(
        Object.entries(DEVICE).map(([key, value]) => [key, this.store.value(`pos.scale.device.${key}`, value)]),
      ) as unknown as ScaleDeviceConfig,
    );
    const connected = await this.scale.connect();
    this.testing.set(false);
    if (!connected) {
      this.toast.warning('No se pudo conectar a la báscula');
      return;
    }
    this.toast.success('Báscula conectada correctamente');
    setTimeout(() => void this.scale.disconnect(), 3000);
  }
}

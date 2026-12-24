import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import type { MembershipSettings } from '../../../../../../../core/models/store-settings.interface';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { SettingChoiceComponent } from '../../../../settings/center/components/setting-choice.component';
import { SettingRowComponent } from '../../../../settings/center/components/setting-row.component';
import { sameValue } from '../../../../settings/center/same-value';

type Device = NonNullable<MembershipSettings['fingerprint_device']>;
type ReaderType = NonNullable<Device['reader_type']>;
type SdkProvider = NonNullable<Device['sdk_provider']>;
type ScannerMode = NonNullable<MembershipSettings['qr_scanner_default_mode']>;

const ENDPOINT_EXAMPLES: Readonly<Record<SdkProvider, string>> = {
  zkteco: 'http://192.168.1.50:8080/identify',
  digitalpersona: 'https://adapter.example.com/dp/identify',
  generic_http: 'https://adapter.example.com/identify',
};

const VALID_ENDPOINT = /^https?:\/\/[\w.-]+(?::\d+)?(\/[\w./?=&%-]*)?$/i;

const milliseconds = (value: unknown): number | undefined =>
  value === '' || value == null ? undefined : Number(value);
const between = (value: number | undefined, min: number, max: number): boolean =>
  value === undefined || (Number.isFinite(value) && value >= min && value <= max);

/**
 * Zona Fit: QR scanner and fingerprint reader. Same editor in Accesos and in
 * Configuración › Industria; whoever shows it saves, and only while `validChange`
 * says so. The fields of the SDK are kept only for the reader that needs them.
 */
@Component({
  selector: 'app-access-device-form',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, InputComponent, SettingChoiceComponent, SettingRowComponent, ToggleComponent],
  host: { class: 'block' },
  template: `
    <div class="divide-y divide-border">
      <app-setting-row
        settingId="escaner-kiosco"
        entry="control-acceso"
        name="Escáner QR siempre activo (kiosko)"
        hint="La cámara queda encendida en Aforo"
      >
        <app-toggle
          [checked]="settings()?.qr_kiosk_mode ?? false"
          ariaLabel="Escáner QR siempre activo (kiosko)"
          (changed)="settingsChange.emit({ qr_kiosk_mode: $event })"
        />
      </app-setting-row>
      <app-setting-row
        settingId="modo-escaner"
        entry="control-acceso"
        name="Cómo se abre el escáner"
        layout="stacked"
      >
        <app-setting-choice
          [options]="scannerModes"
          [value]="settings()?.qr_scanner_default_mode ?? 'fullscreen'"
          ariaLabel="Cómo se abre el escáner"
          (changed)="settingsChange.emit({ qr_scanner_default_mode: $event })"
        />
      </app-setting-row>
      <app-setting-row
        settingId="tipo-lector"
        entry="control-acceso"
        name="Tipo de lector de huella"
        [hint]="
          reader() === 'template_sdk'
            ? 'Vendix no guarda la huella, solo su referencia'
            : 'El lector entrega el número del socio'
        "
        layout="stacked"
      >
        <app-setting-choice
          [options]="readers"
          [value]="reader()"
          ariaLabel="Tipo de lector de huella"
          (changed)="setReader($event)"
        />
      </app-setting-row>
      @if (reader() === 'template_sdk') {
        <app-setting-row
          settingId="proveedor-sdk"
          entry="control-acceso"
          name="Proveedor SDK"
          [warning]="provider() ? '' : 'Elige uno para poder guardar'"
          layout="stacked"
        >
          <app-setting-choice
            [options]="providers"
            [value]="provider()"
            ariaLabel="Proveedor SDK"
            (changed)="setProvider($event)"
          />
        </app-setting-row>
        <app-setting-row
          settingId="endpoint"
          entry="control-acceso"
          name="Dirección del lector"
          hint="Endpoint del adapter"
          layout="field"
        >
          <app-input
            class="w-full"
            [formControl]="endpoint"
            type="url"
            ariaLabel="Dirección del lector"
            [placeholder]="endpointExample()"
            [error]="problems().endpoint"
            size="sm"
            (inputChange)="emitDevice()"
          />
        </app-setting-row>
        <app-setting-row
          settingId="api-key"
          entry="control-acceso"
          name="Referencia de API key"
          hint="El nombre de la llave, no la llave"
          layout="field"
        >
          <app-input
            class="w-full"
            [formControl]="apiKeyRef"
            type="password"
            ariaLabel="Referencia de API key"
            placeholder="adapter_api_key_ref"
            size="sm"
            (inputChange)="emitDevice()"
          />
        </app-setting-row>
        <app-setting-row
          settingId="espera-lector"
          entry="control-acceso"
          name="Espera del lector (ms)"
          hint="Recomendado: 5000"
          layout="field"
        >
          <app-input
            class="w-full"
            [formControl]="timeout"
            type="number"
            [min]="100"
            [max]="60000"
            step="100"
            ariaLabel="Espera del lector en milisegundos"
            placeholder="5000"
            [error]="problems().timeout"
            size="sm"
            (inputChange)="emitDevice()"
          />
        </app-setting-row>
        <app-setting-row
          settingId="espera-verificacion"
          entry="control-acceso"
          name="Espera de la verificación (ms)"
          hint="Para confirmar quién es"
          layout="field"
        >
          <app-input
            class="w-full"
            [formControl]="verifyTimeout"
            type="number"
            [min]="100"
            [max]="30000"
            step="100"
            ariaLabel="Espera de la verificación en milisegundos"
            placeholder="2000"
            [error]="problems().verifyTimeout"
            size="sm"
            (inputChange)="emitDevice()"
          />
        </app-setting-row>
      }
    </div>
  `,
})
export class AccessDeviceFormComponent {
  readonly settings = input.required<Partial<MembershipSettings> | undefined>();
  /** Only the keys that changed. */
  readonly settingsChange = output<Partial<MembershipSettings>>();
  /** `false` while the reader cannot be saved. */
  readonly validChange = output<boolean>();

  protected readonly scannerModes: readonly { value: ScannerMode; label: string }[] = [
    { value: 'fullscreen', label: 'Pantalla completa' },
    { value: 'floating', label: 'Ventana flotante' },
  ];
  protected readonly readers: readonly { value: ReaderType; label: string }[] = [
    { value: 'id_wrapper', label: 'ID directo' },
    { value: 'template_sdk', label: 'Template + SDK' },
  ];
  protected readonly providers: readonly { value: SdkProvider; label: string }[] = [
    { value: 'zkteco', label: 'ZKTeco' },
    { value: 'digitalpersona', label: 'DigitalPersona' },
    { value: 'generic_http', label: 'Genérico HTTP' },
  ];

  protected readonly reader = signal<ReaderType>('id_wrapper');
  protected readonly provider = signal<SdkProvider | null>(null);
  protected readonly endpoint = new FormControl('', { nonNullable: true });
  protected readonly apiKeyRef = new FormControl('', { nonNullable: true });
  protected readonly timeout = new FormControl<number | string | null>(null);
  protected readonly verifyTimeout = new FormControl<number | string | null>(null);
  /** What the fields say now; the controls are not signals. */
  private readonly device = signal<Device>({ reader_type: 'id_wrapper' });

  protected readonly endpointExample = computed(
    () => ENDPOINT_EXAMPLES[this.provider() ?? 'generic_http'],
  );
  protected readonly problems = computed(() => {
    const device = this.device();
    return {
      endpoint:
        device.endpoint && !VALID_ENDPOINT.test(device.endpoint)
          ? 'Empieza por http:// o https:// y lleva un servidor'
          : undefined,
      timeout: between(device.timeout_ms, 100, 60_000) ? undefined : 'De 100 a 60000',
      verifyTimeout: between(device.verify_timeout_ms, 100, 30_000) ? undefined : 'De 100 a 30000',
    };
  });
  private readonly valid = computed(() => {
    const device = this.device();
    if (device.reader_type !== 'template_sdk') return true;
    const problems = this.problems();
    return (
      !!device.sdk_provider &&
      !!device.endpoint &&
      !problems.endpoint &&
      !problems.timeout &&
      !problems.verifyTimeout
    );
  });

  constructor() {
    effect(() => {
      const device = this.settings()?.fingerprint_device ?? { reader_type: 'id_wrapper' };
      // The echo of what was just typed: the fields already say it.
      if (sameValue(device, untracked(() => this.read()))) return;
      this.reader.set(device.reader_type ?? 'id_wrapper');
      this.provider.set(device.sdk_provider ?? null);
      this.endpoint.setValue(device.endpoint ?? '', { emitEvent: false });
      this.apiKeyRef.setValue(device.api_key_ref ?? '', { emitEvent: false });
      this.timeout.setValue(device.timeout_ms ?? null, { emitEvent: false });
      this.verifyTimeout.setValue(device.verify_timeout_ms ?? null, { emitEvent: false });
      this.device.set(untracked(() => this.read()));
    });
  }

  protected setReader(reader: ReaderType): void {
    this.reader.set(reader);
    this.emitDevice();
  }

  protected setProvider(provider: SdkProvider): void {
    this.provider.set(provider);
    this.emitDevice();
  }

  protected emitDevice(): void {
    const device = this.read();
    this.device.set(device);
    this.settingsChange.emit({ fingerprint_device: device });
    this.validChange.emit(this.valid());
  }

  private read(): Device {
    const reader = this.reader();
    if (reader !== 'template_sdk') return { reader_type: reader };
    return {
      reader_type: reader,
      sdk_provider: this.provider() ?? undefined,
      endpoint: this.endpoint.value.trim() || undefined,
      api_key_ref: this.apiKeyRef.value.trim() || undefined,
      timeout_ms: milliseconds(this.timeout.value),
      verify_timeout_ms: milliseconds(this.verifyTimeout.value),
    };
  }
}

import { Component, DestroyRef, effect, inject, input, model, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
} from '../../../../../../shared/components/index';
import { StoredCredentialPickerComponent } from '../../editor/components/credential-picker/stored-credential-picker.component';
import { CONNECTOR_SETUP_HINT, GOOGLE_SHEETS_APPS_SCRIPT } from '../utils/connectors-ui.util';
import { toWorkflowError } from '../../utils/workflow-errors.util';
import {
  ConnectorKey,
  ConnectorTestBody,
  ConnectorTestResult,
  ConnectorView,
} from '../interfaces/connectors.interfaces';

/** QUI-1225 (F6): connectors whose «Probar» checks a stored API key. */
const API_KEY_CONNECTORS: ReadonlySet<ConnectorKey> = new Set([
  'telegram',
  'google_sheets',
  'email_api',
  'smtp',
  'alegra',
  'envia',
  'mercadopago',
]);
import { ConnectorsApiService } from '../services/connectors-api.service';

/** "Probar" modal: runs the real test of a connector and shows what came back. */
@Component({
  selector: 'app-connector-test-modal',
  standalone: true,
  imports: [
    FormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    AlertBannerComponent,
    SelectorComponent,
    StoredCredentialPickerComponent,
  ],
  template: `
    <app-modal [(isOpen)]="isOpen" [title]="'Probar ' + (connector()?.label ?? 'conector')" size="md">
      <div class="flex flex-col gap-4">
        @switch (connector()?.key) {
          @case ('email_out') {
            <p class="text-sm text-text-secondary">
              Enviamos un correo de prueba, con el diseño de tu tienda, a tu propio correo de
              usuario. Confirma que quieres enviarlo.
            </p>
          }
          @case ('whatsapp') {
            <p class="text-sm text-text-secondary">
              Se envía una plantilla aprobada por el canal de WhatsApp de tu tienda. Usa un número
              tuyo: el mensaje sale de verdad.
            </p>
            <app-input
              label="Teléfono (con indicativo)"
              [required]="true"
              placeholder="+57 300 123 4567"
              [ngModel]="phone()"
              (ngModelChange)="phone.set($event)"
            />
            <app-input
              label="Plantilla aprobada"
              [required]="true"
              placeholder="nombre_de_la_plantilla"
              helperText="Minúsculas, números y guion bajo, como en Meta."
              [ngModel]="template()"
              (ngModelChange)="template.set($event)"
            />
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <app-input
                label="Idioma"
                placeholder="es"
                [ngModel]="language()"
                (ngModelChange)="language.set($event)"
              />
              <app-input
                label="Parámetros"
                placeholder="Ana|Pedido 12"
                helperText="Separados por |"
                [ngModel]="params()"
                (ngModelChange)="params.set($event)"
              />
            </div>
          }
          @case ('dian') {
            <p class="text-sm text-text-secondary">
              Revisa la habilitación, el certificado y la resolución de facturación. No emite ninguna
              factura.
            </p>
          }
          @case ('wompi') {
            <p class="text-sm text-text-secondary">
              Revisa con Wompi las llaves configuradas en Configuración → Métodos de pago. No crea links ni cobra nada.
            </p>
          }
        }

        @if (usesApiKey()) {
          @if (setupHint(); as hint) {
            <p class="text-sm text-text-secondary">{{ hint }}</p>
          }
          @if (connector()?.key === 'google_sheets') {
            <div class="flex flex-col gap-2" data-testid="apps-script">
              <pre
                class="max-h-48 overflow-auto rounded-lg border border-border bg-background p-3 text-xs text-text-primary"
              >{{ appsScript }}</pre>
              <div>
                <app-button variant="outline" size="xsm" (clicked)="copyScript()">
                  {{ copied() ? 'Copiado' : 'Copiar código' }}
                </app-button>
              </div>
            </div>
          }
          @if (connector()?.key === 'email_api') {
            <app-selector
              label="Proveedor"
              [options]="providerOptions"
              [value]="provider()"
              (valueChange)="provider.set($event === 'sendgrid' ? 'sendgrid' : 'resend')"
            />
          }
          @if (connector()?.key === 'envia') {
            <app-selector
              label="Ambiente"
              [options]="environmentOptions"
              [value]="enviaEnvironment()"
              (valueChange)="enviaEnvironment.set($event === 'sandbox' ? 'sandbox' : 'production')"
            />
          }
          <app-stored-credential-picker
            kind="api_key"
            label="Credencial"
            [required]="connector()?.key === 'smtp'"
            emptyLabel="Automática (la API key de este servicio)"
            helper="Solo se revisa la credencial: no se envía nada."
            [value]="credential()"
            (valueChange)="credential.set($event)"
          />
          @if (connector()?.key === 'smtp') {
            <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <app-input
                label="Usuario SMTP"
                [required]="true"
                placeholder="ventas@tudominio.com"
                [ngModel]="smtpUser()"
                (ngModelChange)="smtpUser.set($event)"
              />
              <app-selector
                label="Puerto"
                [options]="portOptions"
                [value]="smtpPort()"
                (valueChange)="smtpPort.set(toPort($event))"
              />
            </div>
          }
        }

        @if (errorMessage()) {
          <app-alert-banner variant="danger" icon="alert-circle">{{ errorMessage() }}</app-alert-banner>
        }

        @if (result(); as r) {
          <div role="status" class="flex flex-col gap-2">
            <app-alert-banner [variant]="r.ok ? 'success' : 'danger'" [icon]="r.ok ? 'check-circle' : 'alert-triangle'">
              {{ r.message }}
            </app-alert-banner>
            @if (r.simulated) {
              <p class="text-xs text-text-secondary">
                El servidor está en modo de pruebas y no entrega mensajes reales.
              </p>
            }
            @if (r.checks?.length) {
              <ul class="flex flex-col gap-1 text-sm">
                @for (check of r.checks; track check.key) {
                  <li class="flex items-start gap-2">
                    <span [class]="check.ok ? 'text-success' : 'text-error'" aria-hidden="true">
                      {{ check.ok ? '✓' : '✗' }}
                    </span>
                    <span class="text-text-primary">
                      {{ check.ok ? okLabel(check.key) : check.message }}
                    </span>
                  </li>
                }
              </ul>
            }
          </div>
        }
      </div>
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cerrar</app-button>
        <app-button variant="primary" [loading]="busy()" [disabled]="!canRun()" (clicked)="run()">
          {{ runLabel() }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class ConnectorTestModalComponent {
  private readonly api = inject(ConnectorsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly connector = input<ConnectorView | null>(null);

  readonly phone = signal('');
  readonly template = signal('');
  readonly language = signal('es');
  readonly params = signal('');
  // QUI-1225 (F6): external connectors.
  readonly credential = signal<string | undefined>(undefined);
  readonly provider = signal<'resend' | 'sendgrid'>('resend');
  readonly smtpUser = signal('');
  readonly smtpPort = signal(587);
  readonly copied = signal(false);
  readonly appsScript = GOOGLE_SHEETS_APPS_SCRIPT;
  readonly enviaEnvironment = signal<'production' | 'sandbox'>('production');
  readonly environmentOptions = [
    { value: 'production', label: 'Producción' },
    { value: 'sandbox', label: 'Pruebas (sandbox)' },
  ];
  readonly providerOptions = [
    { value: 'resend', label: 'Resend' },
    { value: 'sendgrid', label: 'SendGrid' },
  ];
  readonly portOptions = [587, 465, 2525, 25].map((p) => ({
    value: p,
    label: p === 465 ? '465 (TLS)' : p === 587 ? '587 (STARTTLS)' : String(p),
  }));
  readonly busy = signal(false);
  readonly result = signal<ConnectorTestResult | null>(null);
  readonly errorMessage = signal('');

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      untracked(() => {
        this.result.set(null);
        this.errorMessage.set('');
        this.busy.set(false);
        this.copied.set(false);
        this.credential.set(undefined);
        this.enviaEnvironment.set('production');
      });
    });
  }

  usesApiKey(): boolean {
    const key = this.connector()?.key;
    return key !== undefined && API_KEY_CONNECTORS.has(key);
  }

  setupHint(): string | null {
    const key = this.connector()?.key;
    return key ? (CONNECTOR_SETUP_HINT[key] ?? null) : null;
  }

  toPort(value: string | number | null): number {
    const n = Number(value);
    return Number.isInteger(n) ? n : 587;
  }

  copyScript(): void {
    void navigator.clipboard
      ?.writeText(this.appsScript)
      .then(() => this.copied.set(true))
      .catch(() => this.copied.set(false));
  }

  canRun(): boolean {
    if (this.busy() || !this.connector()) return false;
    if (this.connector()?.key === 'whatsapp') {
      return this.phone().trim().length > 0 && this.template().trim().length > 0;
    }
    if (this.connector()?.key === 'smtp') {
      return !!this.credential() && this.smtpUser().trim().length > 0;
    }
    return true;
  }

  runLabel(): string {
    switch (this.connector()?.key) {
      case 'email_out':
        return 'Enviar correo de prueba';
      case 'whatsapp':
        return 'Enviar plantilla';
      case 'telegram':
      case 'google_sheets':
      case 'email_api':
      case 'smtp':
      case 'wompi':
      case 'alegra':
      case 'envia':
      case 'mercadopago':
        return 'Probar conexión';
      default:
        return 'Revisar';
    }
  }

  okLabel(check: string): string {
    switch (check) {
      case 'enablement':
        return 'La DIAN habilitó la facturación.';
      case 'certificate':
        return 'El certificado digital está vigente.';
      case 'resolution':
        return 'Hay una resolución vigente con consecutivos.';
      case 'public_key':
        return 'Wompi reconoce la llave pública.';
      case 'private_key':
        return 'Wompi acepta la llave privada.';
      default:
        return 'Correcto.';
    }
  }

  run(): void {
    const connector = this.connector();
    if (!connector || !this.canRun()) return;
    let body: ConnectorTestBody | undefined;
    if (this.usesApiKey()) {
      const credential = this.credential();
      body = {
        ...(credential ? { credential } : {}),
        ...(connector.key === 'email_api' ? { provider: this.provider() } : {}),
        ...(connector.key === 'smtp'
          ? { smtp_user: this.smtpUser().trim(), smtp_port: this.smtpPort() }
          : {}),
        ...(connector.key === 'envia' ? { environment: this.enviaEnvironment() } : {}),
      };
    } else if (connector.key === 'whatsapp') {
      const language = this.language().trim();
      const params = this.params().trim();
      body = {
        to: this.phone().trim(),
        template: this.template().trim(),
        ...(language ? { language } : {}),
        ...(params ? { params } : {}),
      };
    }
    this.busy.set(true);
    this.result.set(null);
    this.errorMessage.set('');
    this.api
      .test(connector.key, body)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.busy.set(false);
          this.result.set(res);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.errorMessage.set(toWorkflowError(error).message);
        },
      });
  }
}

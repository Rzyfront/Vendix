import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { environment } from '../../../../../../environments/environment';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../shared/components';
import {
  type GatewayField,
  type PaymentConnector,
  PaymentConnectorsService,
} from './payment-connectors.service';

/**
 * QUI-1405 · Connects a gateway or changes its keys. Its fields come from the
 * API, so a new gateway does not touch this window. Conectores and Métodos de
 * pago open the same one, over the same configuration.
 */
@Component({
  selector: 'app-payment-gateway-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      [title]="(connected() ? 'Llaves de ' : 'Conectar ') + (connector()?.label ?? '')"
      size="md"
    >
      @if (connector(); as c) {
        <div class="flex flex-col gap-4">
          <app-selector
            label="Ambiente"
            [options]="c.environments"
            [ngModel]="environmentValue()"
            (ngModelChange)="setEnvironment($event)"
          />
          <p class="text-xs text-text-secondary" data-testid="gateway-environment">
            {{
              production()
                ? 'Los pagos son reales y llegan a tu cuenta.'
                : 'Sirve para ensayar: no entra dinero de verdad.'
            }}
          </p>
          @for (field of c.fields; track field.key) {
            <app-input
              [label]="field.label"
              [type]="field.secret ? 'password' : 'text'"
              [required]="!saved(field)"
              [placeholder]="saved(field) ? 'Guardado: ' + c.values[field.key] : field.placeholder"
              [helperText]="saved(field) ? 'Déjalo vacío para conservar el actual.' : field.help"
              [ngModel]="values()[field.key]"
              (ngModelChange)="set(field.key, $event)"
            />
          }
          @if (leavesAccount()) {
            <app-alert-banner
              tone="token"
              variant="warning"
              icon="triangle-alert"
              role="status"
              data-testid="gateway-other-account"
            >
              Vas a cambiar de cuenta de {{ c.label }}. Escribe todas las llaves y los secretos de la
              cuenta nueva. No podrás devolver desde Vendix los pagos ya hechos con tarjeta en la
              anterior. Sus enlaces de pago activos siguen llegando a esa cuenta y Vendix puede no
              registrarlos.
            </app-alert-banner>
          }
          @if (c.webhook_path) {
            <div class="rounded-xl border border-border p-3">
              <p class="text-xs font-semibold text-text-primary">Dirección de eventos</p>
              <p class="mt-1 text-xs text-text-secondary">{{ c.webhook_help }}</p>
              <div class="mt-2 flex items-center gap-2">
                <code class="min-w-0 flex-1 break-all text-xs text-text-primary">{{ webhookUrl() }}</code>
                <app-button size="sm" variant="outline" (clicked)="copyWebhook()">
                  <app-icon slot="icon" [name]="copied() ? 'check' : 'copy'" [size]="14" />
                  {{ copied() ? 'Copiada' : 'Copiar' }}
                </app-button>
              </div>
            </div>
          }
          @if (result(); as r) {
            <app-alert-banner
              tone="token"
              [variant]="r.ok ? 'success' : 'danger'"
              [icon]="r.ok ? 'check-circle' : 'triangle-alert'"
              role="status"
            >
              {{ r.message }}
            </app-alert-banner>
          }
        </div>
      }
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="ghost" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="outline"
          [loading]="busy() === 'test'"
          [disabled]="!ready()"
          (clicked)="test()"
        >
          Probar
        </app-button>
        <app-button [loading]="busy() === 'save'" [disabled]="!ready()" (clicked)="save()">
          {{ connected() ? 'Guardar' : 'Conectar' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class PaymentGatewayModalComponent {
  private readonly api = inject(PaymentConnectorsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  readonly connector = input<PaymentConnector | null>(null);
  readonly saved$ = output<PaymentConnector>({ alias: 'saved' });

  protected readonly values = signal<Record<string, string>>({});
  protected readonly environmentValue = signal('');
  protected readonly busy = signal<'test' | 'save' | null>(null);
  protected readonly result = signal<{ ok: boolean; message: string } | null>(null);
  protected readonly copied = signal(false);

  protected readonly connected = computed(() => {
    const connector = this.connector();
    return !!connector && connector.status !== 'disconnected';
  });
  /** The one written is not the saved one: nothing saved works for it. */
  private readonly otherAccount = computed(() => {
    const connector = this.connector();
    if (!connector) return false;
    const typed = this.values()[connector.account_key]?.trim();
    return !!typed && typed !== connector.values[connector.account_key];
  });
  protected readonly leavesAccount = computed(() => {
    const connector = this.connector();
    return this.otherAccount() && !!connector?.values[connector.account_key];
  });
  protected readonly production = computed(
    () =>
      this.connector()?.environments.find(({ value }) => value === this.environmentValue())
        ?.kind === 'production',
  );
  protected readonly webhookUrl = computed(
    () => `${environment.apiUrl}${this.connector()?.webhook_path ?? ''}`,
  );
  protected readonly ready = computed(
    () =>
      this.busy() === null &&
      !!this.connector()?.fields.every(
        (field) => this.saved(field) || !!this.values()[field.key]?.trim(),
      ),
  );

  constructor() {
    // On opening and on closing: the keys do not stay in memory.
    effect(() => {
      this.isOpen();
      const connector = this.connector();
      untracked(() => this.reset(connector));
    });
  }

  /** A secret already saved for this account: it is never shown, and blank keeps it. */
  protected saved(field: GatewayField): boolean {
    return field.secret && !this.otherAccount() && !!this.connector()?.values[field.key];
  }

  protected set(key: string, value: string | null): void {
    this.values.update((values) => ({ ...values, [key]: value ?? '' }));
    this.result.set(null);
  }

  protected setEnvironment(value: string): void {
    this.environmentValue.set(value);
    this.result.set(null);
  }

  protected copyWebhook(): void {
    void navigator.clipboard.writeText(this.webhookUrl()).then(
      () => this.copied.set(true),
      () => this.toast.error('No se pudo copiar. Selecciona la dirección y cópiala.'),
    );
  }

  protected test(): void {
    const connector = this.connector();
    if (!connector || !this.ready()) return;
    this.busy.set('test');
    this.result.set(null);
    this.api
      .test(connector.gateway, this.config())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ ok, message }) => this.finish({ ok, message }),
        error: (error: unknown) => this.finish({ ok: false, message: parseApiError(error).userMessage }),
      });
  }

  protected save(): void {
    const connector = this.connector();
    if (!connector || !this.ready()) return;
    this.busy.set('save');
    this.result.set(null);
    this.api
      .connect(connector.gateway, this.config())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (saved) => {
          this.finish(null);
          this.isOpen.set(false);
          this.toast.success(
            saved.method_enabled
              ? `Las llaves de ${saved.label} quedaron guardadas.`
              : `${saved.label} quedó conectado. Actívalo en Métodos de pago para cobrar.`,
          );
          this.saved$.emit(saved);
        },
        error: (error: unknown) => this.finish({ ok: false, message: parseApiError(error).userMessage }),
      });
  }

  private config(): Record<string, string> {
    return { ...this.values(), environment: this.environmentValue() };
  }

  private finish(result: { ok: boolean; message: string } | null): void {
    this.busy.set(null);
    this.result.set(result);
  }

  private reset(connector: PaymentConnector | null): void {
    this.values.set(
      Object.fromEntries(
        (connector?.fields ?? []).map(({ key, secret }) => [
          key,
          secret ? '' : (connector?.values[key] ?? ''),
        ]),
      ),
    );
    this.environmentValue.set(
      connector?.environment?.value ??
        connector?.environments.find(({ kind }) => kind === 'test')?.value ??
        connector?.environments[0]?.value ??
        '',
    );
    this.busy.set(null);
    this.result.set(null);
    this.copied.set(false);
  }
}

import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Observable, finalize } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  BadgeComponent,
  ButtonComponent,
  DialogService,
  IconComponent,
  InputComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../shared/components';
import { generateVerifyTokenHex } from '../meta-whatsapp/meta-whatsapp-config.component';
import {
  ChannelConfig,
  ChannelConfigChanges,
  ChannelTemplate,
  VendixWhatsappAdminService,
} from './vendix-whatsapp-admin.service';
import { VendixWhatsappStoresComponent } from './vendix-whatsapp-stores.component';

type PlainField = 'display_phone_number' | 'phone_number_id' | 'waba_id' | 'app_id' | 'graph_version';
type SecretField = 'app_secret' | 'access_token' | 'verify_token';
type NumberField = 'default_monthly_limit' | 'price_per_message';
type Field = PlainField | SecretField | NumberField;

interface FieldDef<T extends Field> {
  key: T;
  label: string;
  hint?: string;
}

const PLAIN: FieldDef<PlainField>[] = [
  { key: 'display_phone_number', label: 'Número de WhatsApp', hint: 'Con el indicativo, sin espacios: +573001234567' },
  { key: 'phone_number_id', label: 'Identificador del número' },
  { key: 'waba_id', label: 'Identificador de la cuenta de WhatsApp' },
  { key: 'app_id', label: 'App ID', hint: 'Necesario para aprobar el mensaje del cierre' },
  { key: 'graph_version', label: 'Versión de Graph' },
];
const SECRETS: FieldDef<SecretField>[] = [
  { key: 'app_secret', label: 'App Secret' },
  { key: 'access_token', label: 'Token de acceso' },
  { key: 'verify_token', label: 'Verify token' },
];
const NUMBERS: FieldDef<NumberField>[] = [
  { key: 'default_monthly_limit', label: 'Mensajes al mes por tienda', hint: 'Para las tiendas sin tope propio' },
  { key: 'price_per_message', label: 'Costo por mensaje (USD)', hint: 'Para calcular el gasto de cada tienda' },
];

type ChatSwitch = 'assistant_enabled' | 'approvals_enabled';
/** What can be done by writing to the number. Each one needs the one before it. */
const CHAT: { key: ChatSwitch; needs: 'enabled' | 'assistant_enabled'; label: string; hint: string }[] = [
  {
    key: 'assistant_enabled',
    needs: 'enabled',
    label: 'Preguntar por el chat',
    hint: 'Dueños y administradores, en las tiendas que lo enciendan',
  },
  {
    key: 'approvals_enabled',
    needs: 'assistant_enabled',
    label: 'Aprobar cambios por el chat',
    hint: 'Necesita las preguntas encendidas',
  },
];

const TEMPLATE_STATUS: Record<string, { label: string; variant: 'success' | 'warning' | 'error' | 'neutral' }> = {
  APPROVED: { label: 'Aprobada', variant: 'success' },
  PENDING: { label: 'En revisión', variant: 'warning' },
  IN_APPEAL: { label: 'En revisión', variant: 'warning' },
  REJECTED: { label: 'Rechazada', variant: 'error' },
  PAUSED: { label: 'Pausada', variant: 'error' },
  DISABLED: { label: 'Desactivada', variant: 'error' },
  NOT_SUBMITTED: { label: 'Sin enviar', variant: 'neutral' },
};

/** What the person typed as a number, or `null` if it is not one in range. */
export function channelNumber(field: NumberField, typed: string): number | null {
  const text = typed.trim().replace(',', '.');
  const whole = field === 'default_monthly_limit';
  if (!(whole ? /^\d+$/ : /^\d+(\.\d{1,6})?$/).test(text)) return null;
  const value = Number(text);
  return value <= (whole ? 1_000_000 : 1) ? value : null;
}

/**
 * QUI-1380 · Súper administrador → Integraciones → WhatsApp de Vendix: the
 * number, its templates, the main switch and what each store uses. Secrets are
 * never shown; an empty secret keeps the saved one.
 */
@Component({
  selector: 'app-vendix-whatsapp-admin',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ToggleComponent,
    VendixWhatsappStoresComponent,
  ],
  templateUrl: './vendix-whatsapp-admin.component.html',
})
export class VendixWhatsappAdminComponent {
  private readonly api = inject(VendixWhatsappAdminService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly plain = PLAIN;
  protected readonly secrets = SECRETS;
  protected readonly numbers = NUMBERS;
  protected readonly chat = CHAT;
  protected readonly webhookUrl = this.api.webhookUrl;

  readonly config = signal<ChannelConfig | null>(null);
  readonly templates = signal<ChannelTemplate[] | null>(null);
  readonly error = signal('');
  readonly templatesError = signal('');
  readonly busy = signal(false);
  /** Typed and not saved yet, by field. */
  readonly typed = signal<Partial<Record<Field, string>>>({});
  /** Shown once, to paste it in Meta. */
  readonly newToken = signal('');

  protected readonly canRead = computed(() => this.holds('read'));
  protected readonly canWrite = computed(() => this.holds('write'));

  readonly errors = computed(() => {
    const errors: Partial<Record<Field, string>> = {};
    for (const { key } of NUMBERS) {
      const typed = this.typed()[key];
      if (typed === undefined || channelNumber(key, typed) !== null) continue;
      errors[key] =
        key === 'default_monthly_limit' ? 'Un número entero, hasta 1.000.000' : 'Un valor entre 0 y 1';
    }
    // What is saved can be replaced, not emptied: the server would keep it anyway.
    for (const { key } of PLAIN) {
      if (this.typed()[key]?.trim() === '' && this.config()?.[key]) errors[key] = 'No puede quedar vacío';
    }
    return errors;
  });

  readonly changes = computed<ChannelConfigChanges>(() => {
    const config = this.config();
    const typed = this.typed();
    const changes: ChannelConfigChanges = {};
    if (!config) return changes;
    for (const { key } of PLAIN) {
      const value = typed[key]?.trim();
      if (value && value !== config[key]) changes[key] = value;
    }
    for (const { key } of SECRETS) {
      const value = typed[key]?.trim();
      if (value) changes[key] = value;
    }
    for (const { key } of NUMBERS) {
      const value = channelNumber(key, typed[key] ?? '');
      if (value !== null && value !== config[key]) changes[key] = value;
    }
    return changes;
  });
  protected readonly canSave = computed(
    () =>
      this.canWrite() &&
      !this.busy() &&
      !Object.keys(this.errors()).length &&
      Object.keys(this.changes()).length > 0,
  );
  protected readonly missingTemplates = computed(
    () => this.templates()?.some(({ status }) => status === 'NOT_SUBMITTED') ?? false,
  );

  constructor() {
    if (this.canRead()) this.load();
  }

  load(): void {
    this.error.set('');
    this.api
      .config()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (config) => this.config.set(config),
        error: (error: unknown) => this.error.set(parseApiError(error).userMessage),
      });
    this.loadTemplates();
  }

  loadTemplates(): void {
    this.templatesError.set('');
    this.api
      .templates()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (templates) => this.templates.set(templates),
        error: (error: unknown) => this.templatesError.set(parseApiError(error).userMessage),
      });
  }

  // ── Number ────────────────────────────────────────────────────────────────

  async toggle(enabled: boolean): Promise<void> {
    const before = this.config();
    if (!before || this.busy()) return;
    this.config.set({ ...before, enabled });
    if (!enabled && !(await this.confirmOff())) {
      this.config.set(before);
      return;
    }
    // What is typed below stays there: this saves only the switch.
    this.run(this.api.updateConfig({ enabled }), (config) => this.config.set(config), () => this.config.set(before));
  }

  toggleChat(key: ChatSwitch, on: boolean): void {
    const before = this.config();
    if (!before || this.busy()) return;
    this.config.set({ ...before, [key]: on });
    this.run(
      this.api.updateConfig({ [key]: on }),
      (config) => this.config.set(config),
      () => this.config.set(before),
    );
  }

  value(key: Field): string {
    const typed = this.typed()[key];
    if (typed !== undefined) return typed;
    const saved = SECRETS.some((field) => field.key === key) ? '' : this.config()?.[key as PlainField | NumberField];
    return saved === null || saved === undefined ? '' : String(saved);
  }

  type(key: Field, value: string | number | null): void {
    this.typed.update((typed) => ({ ...typed, [key]: String(value ?? '') }));
  }

  protected savedSecret(key: SecretField): string {
    return this.config()?.[`${key}_masked`] ?? 'Sin configurar';
  }

  newVerifyToken(): void {
    const token = generateVerifyTokenHex();
    this.type('verify_token', token);
    this.newToken.set(token);
  }

  async copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.success('Copiado');
    } catch {
      this.toast.error('No se pudo copiar');
    }
  }

  save(): void {
    if (!this.canSave()) return;
    this.run(this.api.updateConfig(this.changes()), (config) => {
      this.config.set(config);
      this.typed.set({});
      this.newToken.set('');
      this.toast.success('Configuración guardada');
    });
  }

  // ── Templates ─────────────────────────────────────────────────────────────

  syncTemplates(): void {
    this.run(this.api.syncTemplates(), (templates) => this.templates.set(templates));
  }

  async submitTemplates(): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Enviar mensajes a Meta',
      message: 'Meta revisará los textos que faltan. Puede tardar hasta 48 horas.',
      confirmText: 'Enviar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.run(
      this.api.submitTemplates(),
      (templates) => {
        this.templates.set(templates);
        this.toast.success('Mensajes enviados a Meta');
      },
      // Some may have been sent before the failure.
      () => this.loadTemplates(),
    );
  }

  protected templateStatus({ status, sendable }: ChannelTemplate) {
    if (status === 'APPROVED' && !sendable) return { label: 'Meta la cobra como publicidad', variant: 'error' as const };
    return TEMPLATE_STATUS[status] ?? { label: status, variant: 'neutral' as const };
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private confirmOff(): Promise<boolean> {
    return this.dialog.confirm({
      title: 'Apagar el WhatsApp de Vendix',
      message: 'Ninguna tienda enviará avisos por este número. Siguen el correo y la campana.',
      confirmText: 'Apagar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
  }

  /** Super admins pass by role on the server; the same here. */
  private holds(kind: 'read' | 'write'): boolean {
    return (
      this.auth.hasPermission(`superadmin:social_sales:config:${kind}`) || this.auth.hasRole('super_admin')
    );
  }

  private run<T>(request: Observable<T>, done: (value: T) => void, failed?: () => void): void {
    if (this.busy()) return;
    this.busy.set(true);
    request
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: done,
        error: (error: unknown) => {
          failed?.();
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}

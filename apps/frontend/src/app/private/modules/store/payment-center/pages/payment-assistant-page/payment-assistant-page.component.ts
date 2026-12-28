import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { firstValueFrom, Subscription, timer } from 'rxjs';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  MultiSelectorComponent,
  type MultiSelectorOption,
  SettingToggleComponent,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  ASSISTANT_TEST_MAX_FAILURES,
  ASSISTANT_TEST_MAX_MS,
  ASSISTANT_TEST_POLL_MS,
  AssistantConnectionStatus,
  AssistantGmailCode,
  AssistantMode,
  AssistantModeOption,
  AssistantSettings,
  AssistantSettingsUpdate,
  AssistantTestResult,
  discardReasonText,
  untrustedReasonText,
} from '../../interfaces/payment-assistant.interface';
import { PAYMENTS_VALIDATE_PERMISSION, StoreBankAccount } from '../../interfaces/payment-center.interface';
import { AssistantAiUsage, PLANS_ROUTE } from '../../interfaces/payment-ai.interface';
import { PaymentAiService } from '../../services/payment-ai.service';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { BankConnectionStripComponent } from '../../components/bank-connection-strip/bank-connection-strip.component';
import { PaymentDisclaimerComponent } from '../../components/payment-disclaimer/payment-disclaimer.component';
import { PaymentDisclaimer, PaymentDisclaimerService } from '../../services/payment-disclaimer.service';
import { AssistantGuideComponent } from '../../components/assistant-guide/assistant-guide.component';

/** One «Probar» run: its own server `since`, failures and in-flight flag. */
interface TestRun {
  id: number;
  since: string | undefined;
  startedAt: number;
  failures: number;
  checking: boolean;
}

/** Live state of the «Probar» button. */
export type AssistantTestView =
  | { phase: 'idle' }
  | { phase: 'waiting'; run: number }
  | { phase: 'done'; result: AssistantTestResult }
  | { phase: 'timeout' }
  | { phase: 'error'; message: string };

/** One-line text for a «Probar» result, in the store time zone. */
export function testResultText(result: AssistantTestResult, timezone: string): string {
  switch (result.state) {
    case 'notice': {
      const when = formatPanelDateTime(result.received_at, timezone);
      if (!result.readable) {
        return 'Llegó un correo pero no lo pudimos leer; quedó guardado para revisión en la Bandeja de avisos.';
      }
      const bank = result.bank_name ?? 'tu banco';
      const trust = result.trusted ? '' : ` ${untrustedReasonText(result.untrusted_reason)}`;
      return `Recibimos tu aviso de ${bank} (${when}).${trust}`;
    }
    case 'gmail_code':
      return 'Llegó la confirmación de Gmail. Abre la pestaña Gmail de la guía: ahí está el código para copiar o el botón para confirmar el reenvío.';
    case 'discarded':
      return `Llegó un correo, pero se descartó porque ${discardReasonText(result.reason)}. No se guardó su contenido.`;
    case 'disabled':
      return 'El correo de avisos está apagado: actívalo para poder probar.';
    case 'waiting':
      return 'Esperando el correo…';
  }
}

/** Text of the connection status (ticket 18). */
export function connectionText(
  status: AssistantConnectionStatus | null,
  timezone: string,
  bankName: (key: string | null) => string,
): string {
  if (!status) return 'Consultando el estado…';
  switch (status.state) {
    case 'disabled':
      return 'Apagado: no se reciben avisos.';
    case 'waiting_first_notice':
      return 'Esperando el primer correo.';
    case 'receiving':
      return `Recibiendo avisos. Último aviso de ${bankName(status.last_bank)}: ${formatPanelDateTime(status.last_notice_at, timezone)}.`;
    case 'stale':
      return `No recibimos avisos en ${status.days_without_notices} días. Revisa el reenvío de tu correo.`;
  }
}

/**
 * Pestaña «Asistente de validación» (QUI-1197 F3). Configura el asistente sin
 * IA: interruptor general, correo de avisos con su dirección opaca, guía por
 * banco y por correo, cuentas de destino, remitente autorizado, ventana,
 * tolerancia, modo (el automático está en pruebas, QUI-1449), «Probar» en vivo (G2)
 * y estado de la conexión. Plan: odd/tasks/qui-1197-pagos-asistente.md.
 */
@Component({
  selector: 'app-payment-assistant-page',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    AssistantGuideComponent,
    BankConnectionStripComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    PaymentDisclaimerComponent,
    SettingToggleComponent,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './payment-assistant-page.component.html',
})
export class PaymentAssistantPageComponent {
  private readonly api = inject(PaymentAssistantService);
  private readonly center = inject(PaymentCenterService);
  private readonly aiApi = inject(PaymentAiService);
  private readonly disclaimer = inject(PaymentDisclaimerService);
  private readonly router = inject(Router);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly settings = signal<AssistantSettings | null>(null);
  readonly status = signal<AssistantConnectionStatus | null>(null);
  readonly gmailCode = signal<AssistantGmailCode | null>(null);
  readonly accounts = signal<StoreBankAccount[]>([]);
  readonly savingToggle = signal(false);
  readonly saving = signal(false);
  readonly rotating = signal(false);
  readonly accepting = signal(false);
  readonly loadingCode = signal(false);
  readonly test = signal<AssistantTestView>({ phase: 'idle' });
  readonly aiUsage = signal<AssistantAiUsage | null>(null);
  readonly aiUsageLoading = signal(false);
  readonly aiUsageError = signal<string | null>(null);

  readonly canEdit = computed(() => this.auth.hasPermission(PAYMENTS_VALIDATE_PERMISSION));
  readonly timezone = computed(() => this.storeSettings.timezone());
  readonly mailboxAddress = computed(() => this.settings()?.mailbox.address ?? null);
  readonly emailOn = computed(() => !!this.settings()?.enabled && !!this.settings()?.notices_email_enabled);
  /** Notices on but no address: the environment receives no email, so nothing can arrive or be tested. */
  readonly emailUnavailable = computed(() => !!this.settings()?.notices_email_enabled && !this.mailboxAddress());
  /** On, but the store has not accepted the current disclaimer: it only suggests (QUI-1464). */
  readonly disclaimerPending = computed(() => {
    const s = this.settings();
    return !!s?.enabled && s.mode === 'auto' && !!this.disclaimer.current()?.pending;
  });
  readonly disclaimerAcceptedText = computed(() => {
    const acceptance = this.disclaimer.current()?.acceptance;
    if (!acceptance) return '';
    const by = acceptance.accepted_by ? ` por ${acceptance.accepted_by}` : '';
    return `Aviso de responsabilidad aceptado${by} el ${formatPanelDateTime(acceptance.accepted_at, this.timezone())}.`;
  });
  /** «Activa desde … por …», only while the automatic validation is on. */
  readonly autoActiveText = computed(() => {
    const s = this.settings();
    if (s?.mode !== 'auto' || !s.auto?.enabled_at) return '';
    if (this.disclaimerPending()) return 'En pausa: falta aceptar el aviso de responsabilidad.';
    const by = s.auto.enabled_by ? ` por ${s.auto.enabled_by}` : '';
    return `Activa desde ${formatPanelDateTime(s.auto.enabled_at, this.timezone())}${by}. Solo valida pagos registrados desde ese momento.`;
  });
  readonly limits = computed(() => this.settings()?.limits ?? null);
  /** The AI switch only works with the assistant on, the feature available and the validate permission. */
  readonly aiEditable = computed(() => this.canEdit() && !!this.settings()?.enabled && !!this.settings()?.ai.available);
  /** Plan without AI balance: the assistant keeps working with rules only. */
  readonly aiNoBalance = computed(() => this.aiUsage()?.balance.allowed === false);
  readonly aiPausedUntil = computed(() => {
    const until = this.aiUsage()?.balance.paused_until;
    return until ? formatPanelDateTime(until, this.timezone()) : '';
  });

  readonly connection = computed(() =>
    connectionText(this.status(), this.timezone(), (key) => this.bankName(key)),
  );
  readonly connectionVariant = computed(() => {
    const state = this.status()?.state;
    if (state === 'receiving') return 'success' as const;
    if (state === 'stale') return 'warning' as const;
    if (state === 'waiting_first_notice') return 'info' as const;
    return 'neutral' as const;
  });
  readonly testText = computed(() => {
    const view = this.test();
    return view.phase === 'done' ? testResultText(view.result, this.timezone()) : '';
  });
  readonly testVariant = computed(() => {
    const view = this.test();
    if (view.phase !== 'done') return 'info' as const;
    const r = view.result;
    if (r.state === 'notice') return r.readable && r.trusted ? ('success' as const) : ('warning' as const);
    if (r.state === 'gmail_code') return 'success' as const;
    return 'warning' as const;
  });

  /** Store accounts plus the configured ones (an inactive account still configured stays visible). */
  readonly accountOptions = computed<MultiSelectorOption[]>(() => {
    const byId = new Map<number, { id: number; name: string; bank_name: string | null; last4: string | null }>();
    for (const a of this.settings()?.destination_accounts ?? []) byId.set(a.id, a);
    for (const a of this.accounts()) byId.set(a.id, a);
    return [...byId.values()].map((a) => ({
      value: a.id,
      label: [a.name, a.bank_name, a.last4 ? `••${a.last4}` : null].filter(Boolean).join(' · '),
    }));
  });

  readonly enabledCtrl = new FormControl(false, { nonNullable: true });
  readonly emailCtrl = new FormControl(false, { nonNullable: true });
  readonly aiCtrl = new FormControl({ value: false, disabled: true }, { nonNullable: true });

  readonly form = new FormGroup({
    destination_bank_account_ids: new FormControl<number[]>([], { nonNullable: true }),
    authorized_forwarder_email: new FormControl('', {
      nonNullable: true,
      validators: [Validators.email, Validators.maxLength(254)],
    }),
    window_before_minutes: new FormControl<number | null>(null),
    window_after_hours: new FormControl<number | null>(null),
    pos_window_minutes: new FormControl<number | null>(null),
    amount_tolerance_abs: new FormControl<number | null>(null),
    amount_tolerance_pct: new FormControl<number | null>(null),
    auto_threshold: new FormControl<number | null>(null),
    auto_max_amount: new FormControl<number | null>(null),
  });

  /** Form pristine state as a signal (zoneless templates read signals only). */
  readonly pristine = signal(true);

  private poll: Subscription | null = null;
  private testRun = 0;

  constructor() {
    this.form.events.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.pristine.set(this.form.pristine));
    this.destroyRef.onDestroy(() => this.stopTest());
    effect(() => {
      if (this.emailUnavailable()) untracked(() => this.stopTest());
    });
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const settings = await firstValueFrom(this.api.settings());
      this.apply(settings);
      void this.disclaimer.load();
      void this.refreshStatus();
      void this.loadAiUsage();
      // Read-only users see the configured accounts too (the lookup only needs the view permission).
      void this.loadAccounts();
      if (this.canEdit() && settings.notices_email_enabled && settings.mailbox.address) void this.refreshGmailCode();
    } catch (error) {
      this.error.set(extractApiErrorMessage(error) || 'No pudimos cargar la configuración del asistente.');
    } finally {
      this.loading.set(false);
    }
  }

  bankName(key: string | null): string {
    if (!key) return 'tu banco';
    return this.settings()?.supported_banks.find((b) => b.key === key)?.name ?? key;
  }

  formatMoney(value: number): string {
    return this.currency.format(value);
  }

  // ---------- switches (saved at once, G4) ----------

  async onToggle(field: 'enabled' | 'notices_email_enabled', value: boolean): Promise<void> {
    const ctrl = field === 'enabled' ? this.enabledCtrl : this.emailCtrl;
    if (!this.canEdit() || this.savingToggle()) {
      ctrl.setValue(!value, { emitEvent: false });
      return;
    }
    const changes: AssistantSettingsUpdate = { [field]: value };
    // Turning the assistant off also stops the mailbox, so nothing keeps arriving silently.
    if (field === 'enabled' && !value && this.settings()?.notices_email_enabled) {
      changes.notices_email_enabled = false;
    }
    // The mailbox only works with the assistant on: switch both on together.
    if (field === 'notices_email_enabled' && value && !this.settings()?.enabled) {
      changes.enabled = true;
    }
    this.savingToggle.set(true);
    try {
      const saved = await firstValueFrom(this.api.update(changes));
      this.apply(saved, { keepForm: true });
      void this.refreshStatus();
      if (saved.notices_email_enabled && saved.mailbox.address) void this.refreshGmailCode();
      if (!saved.notices_email_enabled) this.stopTest();
      this.toast.success(this.toggleMessage(field, value));
    } catch (error) {
      ctrl.setValue(!value, { emitEvent: false });
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar el cambio.');
    } finally {
      this.savingToggle.set(false);
    }
  }

  /** «Mejorar precisión con IA»: saved at once like the other switches (G4). */
  async onAiToggle(value: boolean): Promise<void> {
    if (!this.aiEditable() || this.savingToggle()) {
      this.aiCtrl.setValue(!value, { emitEvent: false });
      return;
    }
    const changes: AssistantSettingsUpdate = { ai_enabled: value };
    const s = this.settings();
    // Without AI nobody reads the receipt: while it validates on its own, that is accepting the risk again.
    if (!value && s?.mode === 'auto') {
      const ok = await this.dialog.confirm({
        title: 'Apagar la IA con la validación automática activa (en pruebas)',
        message:
          this.autoRiskText({ ...s, ai: { ...s.ai, enabled: false } }, s) +
          'Al apagarla aceptas ese riesgo y la responsabilidad de revisar cada pago que valide.',
        confirmText: 'Apagar y asumir el riesgo',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!ok || this.savingToggle()) {
        this.aiCtrl.setValue(this.settings()?.ai.enabled ?? true, { emitEvent: false });
        return;
      }
      changes.acknowledge_auto_risk = true;
    }
    this.savingToggle.set(true);
    try {
      const saved = await firstValueFrom(this.api.update(changes));
      this.apply(saved, { keepForm: true });
      void this.loadAiUsage();
      this.toast.success(value ? 'IA activada' : 'IA apagada');
    } catch (error) {
      this.aiCtrl.setValue(!value, { emitEvent: false });
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar el cambio.');
    } finally {
      this.savingToggle.set(false);
    }
  }

  /** «Validación automática» needs the assistant on; going back to «Solo indicador» is always possible. */
  canPickMode(option: AssistantModeOption): boolean {
    const s = this.settings();
    if (!s || !this.canEdit() || this.savingToggle() || !option.available || s.mode === option.value) return false;
    return option.value === 'indicator' || s.enabled;
  }

  /** Saved at once like the switches: turning it off takes effect right away (QUI-1449). */
  async selectMode(mode: AssistantMode): Promise<void> {
    const s = this.settings();
    const option = s?.mode_options.find((o) => o.value === mode);
    if (!s || !option || !this.canPickMode(option)) return;
    const auto = mode === 'auto';
    const { auto_threshold: threshold, auto_max_amount: cap } = this.form.controls;
    // The figures on screen are the ones the person accepts, so they are saved with the mode.
    const figures = { auto_threshold: toInt(threshold.value), auto_max_amount: toNumber(cap.value) };
    let version: number | undefined;
    if (auto) {
      if (threshold.invalid || cap.invalid) {
        threshold.markAsTouched();
        cap.markAsTouched();
        this.toast.error('Revisa el umbral y el tope antes de activarla.');
        return;
      }
      const disclaimer = await this.disclaimer.ensure();
      if (!disclaimer) {
        this.toast.error('No pudimos cargar el aviso de responsabilidad. Inténtalo de nuevo.');
        return;
      }
      version = disclaimer.version;
      const ok = await this.dialog.confirm({
        title: 'Activar la validación automática (en pruebas)',
        message:
          this.autoRiskText(s, figures) +
          'Aplica a los pagos que se registren desde ahora.<br><br>Al activarla aceptas ese riesgo y este aviso de responsabilidad:<br><br>' +
          disclaimerHtml(disclaimer),
        confirmText: 'Aceptar y activar',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!ok || this.savingToggle()) return;
    }
    this.savingToggle.set(true);
    try {
      const saved = await firstValueFrom(
        this.api.update(auto ? { mode, acknowledge_auto_risk: true, disclaimer_version: version, ...figures } : { mode }),
      );
      if (auto) {
        threshold.reset(saved.auto_threshold);
        cap.reset(saved.auto_max_amount);
      }
      this.apply(saved, { keepForm: true });
      if (auto) void this.disclaimer.load();
      this.toast.success(auto ? 'Validación automática activada' : 'Validación automática apagada');
    } catch (error) {
      // The text may have changed while the page was open: read it again before the next try.
      if (auto) void this.disclaimer.load();
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar el cambio.');
    } finally {
      this.savingToggle.set(false);
    }
  }

  /** The text changed with the automatic validation on: accepting it lifts the pause (QUI-1464). */
  async acceptDisclaimer(): Promise<void> {
    const disclaimer = this.disclaimer.current();
    if (!disclaimer || !this.canEdit() || this.accepting()) return;
    const ok = await this.dialog.confirm({
      title: 'Aviso de responsabilidad',
      message:
        disclaimerHtml(disclaimer) +
        '<br><br>Al aceptarlo, la validación automática sigue con los pagos que se registren desde ahora. Los que ya están por validar los decide una persona.',
      confirmText: 'Aceptar',
      cancelText: 'Cancelar',
    });
    if (!ok || this.accepting()) return;
    this.accepting.set(true);
    try {
      await this.disclaimer.accept(disclaimer.version);
      this.apply(await firstValueFrom(this.api.settings()), { keepForm: true });
      this.toast.success('Aviso aceptado: la validación automática sigue activa');
    } catch (error) {
      void this.disclaimer.load();
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar la aceptación.');
    } finally {
      this.accepting.set(false);
    }
  }

  /** What the person accepts: the figures that will apply and what can go wrong. */
  private autoRiskText(s: AssistantSettings, figures: { auto_threshold: number; auto_max_amount: number }): string {
    return (
      `El asistente dará por recibidas, sin que nadie las revise, las transferencias de hasta ${this.formatMoney(figures.auto_max_amount)} con puntaje de ${figures.auto_threshold} o más. ` +
      'Puede equivocarse: si valida un pago que no llegó, la orden queda pagada y podrías entregar el pedido o emitir la factura. ' +
      (s.ai.enabled ? '' : 'Con la IA apagada no se revisa el comprobante. ')
    );
  }

  async loadAiUsage(): Promise<void> {
    this.aiUsageLoading.set(true);
    this.aiUsageError.set(null);
    try {
      this.aiUsage.set(await firstValueFrom(this.aiApi.getAssistantAiUsage()));
    } catch (error) {
      this.aiUsage.set(null);
      this.aiUsageError.set(extractApiErrorMessage(error) || 'No pudimos consultar el saldo de IA.');
    } finally {
      this.aiUsageLoading.set(false);
    }
  }

  goToPlans(): void {
    void this.router.navigateByUrl(PLANS_ROUTE);
  }

  formatCount(value: number): string {
    return new Intl.NumberFormat('es-CO').format(Number(value) || 0);
  }

  private toggleMessage(field: 'enabled' | 'notices_email_enabled', value: boolean): string {
    if (field === 'enabled') return value ? 'Asistente activado' : 'Asistente apagado';
    return value ? 'Correo de avisos activado' : 'Correo de avisos apagado';
  }

  // ---------- mailbox ----------

  async copyAddress(): Promise<void> {
    const address = this.mailboxAddress();
    if (!address) return;
    try {
      await navigator.clipboard.writeText(address);
      this.toast.success('Dirección copiada');
    } catch {
      this.toast.error('No se pudo copiar. Selecciona la dirección y cópiala a mano.');
    }
  }

  async rotate(): Promise<void> {
    if (!this.canEdit() || this.rotating()) return;
    const ok = await this.dialog.confirm({
      title: 'Cambiar la dirección',
      message:
        'La dirección actual dejará de recibir avisos en este momento. Tendrás que actualizar el reenvío en tu correo (y confirmarlo de nuevo en Gmail) con la nueva dirección.',
      confirmText: 'Cambiar dirección',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!ok) return;
    this.rotating.set(true);
    try {
      const result = await firstValueFrom(this.api.rotateMailbox());
      const current = this.settings();
      if (current) {
        this.settings.set({ ...current, mailbox: { address: result.address, rotated_at: result.rotated_at } });
      }
      this.gmailCode.set(null);
      this.stopTest();
      this.toast.success('Dirección cambiada. Actualiza el reenvío en tu correo.');
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo cambiar la dirección.');
    } finally {
      this.rotating.set(false);
    }
  }

  async refreshGmailCode(): Promise<void> {
    if (!this.canEdit()) return;
    this.loadingCode.set(true);
    try {
      this.gmailCode.set(await firstValueFrom(this.api.gmailCode()));
    } catch {
      this.gmailCode.set(null);
    } finally {
      this.loadingCode.set(false);
    }
  }

  async refreshStatus(): Promise<void> {
    try {
      this.status.set(await firstValueFrom(this.api.status()));
    } catch {
      this.status.set(null);
    }
  }

  // ---------- configuration form (saved with a button, G4) ----------

  async save(): Promise<void> {
    if (!this.canEdit() || this.saving()) return;
    this.form.markAllAsTouched();
    if (this.form.invalid) {
      this.toast.error('Revisa los campos marcados.');
      return;
    }
    const v = this.form.getRawValue();
    const email = v.authorized_forwarder_email.trim();
    const changes: AssistantSettingsUpdate = {
      destination_bank_account_ids: v.destination_bank_account_ids.map(Number),
      authorized_forwarder_email: email ? email.toLowerCase() : null,
      window_before_minutes: toInt(v.window_before_minutes),
      window_after_minutes: toInt(v.window_after_hours) * 60,
      pos_window_minutes: toInt(v.pos_window_minutes),
      amount_tolerance_abs: toNumber(v.amount_tolerance_abs),
      amount_tolerance_pct: toNumber(v.amount_tolerance_pct),
      auto_threshold: toInt(v.auto_threshold),
      auto_max_amount: toNumber(v.auto_max_amount),
    };
    const s = this.settings();
    const figures = { auto_threshold: toInt(v.auto_threshold), auto_max_amount: toNumber(v.auto_max_amount) };
    // While it is on, accepting more payments means accepting the risk again (QUI-1449).
    if (s?.mode === 'auto' && (figures.auto_max_amount > s.auto_max_amount || figures.auto_threshold < s.auto_threshold)) {
      const ok = await this.dialog.confirm({
        title: 'Cambiar la validación automática (en pruebas)',
        message: this.autoRiskText(s, figures) + 'Al guardar aceptas ese riesgo y la responsabilidad de revisar cada pago que valide.',
        confirmText: 'Guardar y asumir el riesgo',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!ok || this.saving()) return;
      changes.acknowledge_auto_risk = true;
    }
    this.saving.set(true);
    try {
      const saved = await firstValueFrom(this.api.update(changes));
      this.apply(saved);
      this.toast.success('Configuración guardada');
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar la configuración.');
    } finally {
      this.saving.set(false);
    }
  }

  discard(): void {
    const current = this.settings();
    if (current) this.fillForm(current);
  }

  // ---------- «Probar» (G2, G3) ----------

  startTest(): void {
    if (!this.canEdit() || !this.emailOn() || !this.mailboxAddress()) return;
    this.stopTest();
    // The server decides where the test starts (first poll without `since`),
    // so a browser clock out of sync never hides the mail.
    const run: TestRun = { id: ++this.testRun, since: undefined, startedAt: Date.now(), failures: 0, checking: false };
    this.test.set({ phase: 'waiting', run: run.id });
    this.poll = timer(0, ASSISTANT_TEST_POLL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => void this.checkTest(run));
  }

  stopTest(): void {
    this.poll?.unsubscribe();
    this.poll = null;
    if (this.test().phase === 'waiting') this.test.set({ phase: 'idle' });
  }

  private isCurrent(run: TestRun): boolean {
    const view = this.test();
    return view.phase === 'waiting' && view.run === run.id;
  }

  private async checkTest(run: TestRun): Promise<void> {
    if (run.checking || !this.isCurrent(run)) return;
    if (Date.now() - run.startedAt >= ASSISTANT_TEST_MAX_MS) {
      this.poll?.unsubscribe();
      this.poll = null;
      this.test.set({ phase: 'timeout' });
      return;
    }
    run.checking = true;
    try {
      const result = await firstValueFrom(this.api.testResult(run.since));
      if (!this.isCurrent(run)) return;
      run.failures = 0;
      run.since ??= result.since;
      if (result.state === 'waiting') return;
      this.poll?.unsubscribe();
      this.poll = null;
      this.test.set({ phase: 'done', result });
      if (result.state === 'gmail_code') void this.refreshGmailCode();
      void this.refreshStatus();
    } catch (error) {
      if (!this.isCurrent(run)) return;
      // A network blip during a demo should not end the test: give up after a few in a row.
      run.failures += 1;
      if (run.failures < ASSISTANT_TEST_MAX_FAILURES) return;
      this.poll?.unsubscribe();
      this.poll = null;
      this.test.set({
        phase: 'error',
        message: extractApiErrorMessage(error) || 'No pudimos consultar la prueba. Inténtalo de nuevo.',
      });
    } finally {
      run.checking = false;
    }
  }

  // ---------- helpers ----------

  private async loadAccounts(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.center.bankAccounts()));
    } catch {
      this.accounts.set([]);
    }
  }

  private apply(settings: AssistantSettings, opts: { keepForm?: boolean } = {}): void {
    this.settings.set(settings);
    this.enabledCtrl.setValue(settings.enabled, { emitEvent: false });
    this.emailCtrl.setValue(settings.notices_email_enabled, { emitEvent: false });
    this.aiCtrl.setValue(settings.ai.enabled, { emitEvent: false });
    if (this.canEdit()) {
      this.enabledCtrl.enable({ emitEvent: false });
      this.emailCtrl.enable({ emitEvent: false });
    } else {
      this.enabledCtrl.disable({ emitEvent: false });
      this.emailCtrl.disable({ emitEvent: false });
    }
    if (this.aiEditable()) this.aiCtrl.enable({ emitEvent: false });
    else this.aiCtrl.disable({ emitEvent: false });
    if (!opts.keepForm || this.form.pristine) this.fillForm(settings);
  }

  private fillForm(s: AssistantSettings): void {
    const L = s.limits;
    const c = this.form.controls;
    c.window_before_minutes.setValidators(rangeValidators(L.min_window_minutes, L.max_window_before_minutes));
    c.window_after_hours.setValidators(
      rangeValidators(Math.ceil(L.min_window_minutes / 60), Math.floor(L.max_window_after_minutes / 60)),
    );
    c.pos_window_minutes.setValidators(rangeValidators(L.min_window_minutes, L.max_pos_window_minutes));
    c.amount_tolerance_abs.setValidators(rangeValidators(0, L.max_amount_tolerance_abs));
    c.amount_tolerance_pct.setValidators(rangeValidators(0, L.max_amount_tolerance_pct));
    c.auto_threshold.setValidators(rangeValidators(L.min_auto_threshold, L.max_auto_threshold));
    c.auto_max_amount.setValidators(rangeValidators(0, Number.MAX_SAFE_INTEGER));
    this.form.reset({
      destination_bank_account_ids: [...s.destination_bank_account_ids],
      authorized_forwarder_email: s.authorized_forwarder_email ?? '',
      window_before_minutes: s.window_before_minutes,
      window_after_hours: Math.round(s.window_after_minutes / 60),
      pos_window_minutes: s.pos_window_minutes,
      amount_tolerance_abs: s.amount_tolerance_abs,
      amount_tolerance_pct: s.amount_tolerance_pct,
      auto_threshold: s.auto_threshold,
      auto_max_amount: s.auto_max_amount,
    });
    if (this.canEdit()) this.form.enable({ emitEvent: false });
    else this.form.disable({ emitEvent: false });
  }
}

/** The full text with its link, for the confirmation dialog (which renders sanitized HTML). */
function disclaimerHtml(d: PaymentDisclaimer): string {
  return `<strong>${d.title}</strong> ${d.body} <a href="${d.terms_path}" target="_blank" rel="noopener"><u>Ver términos del servicio</u></a>`;
}

function rangeValidators(min: number, max: number) {
  return [Validators.required, Validators.min(min), Validators.max(max)];
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toInt(value: unknown): number {
  return Math.round(toNumber(value));
}

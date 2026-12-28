import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AssistantSettings, AssistantTestResult } from '../../interfaces/payment-assistant.interface';
import { AssistantAiUsage } from '../../interfaces/payment-ai.interface';
import { PaymentAiService } from '../../services/payment-ai.service';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { PaymentDisclaimer, PaymentDisclaimerService } from '../../services/payment-disclaimer.service';
import {
  PaymentAssistantPageComponent,
  connectionText,
  testResultText,
} from './payment-assistant-page.component';

const TZ = 'America/Bogota';
const MAILBOX = { address: 'pagos-abc@in.vendix.com', rotated_at: null };

const DISCLAIMER: PaymentDisclaimer = {
  version: 3,
  title: 'El asistente te ayuda a decidir.',
  body: 'Texto del servidor.',
  short: 'Línea corta del servidor.',
  terms_path: '/legal/terminos',
  acceptance: null,
  pending: false,
};

const settings = (overrides: Partial<AssistantSettings> = {}): AssistantSettings => ({
  exists: true,
  enabled: false,
  notices_email_enabled: false,
  mode: 'indicator',
  window_before_minutes: 10,
  window_after_minutes: 72 * 60,
  pos_window_minutes: 15,
  amount_tolerance_abs: 0,
  amount_tolerance_pct: 0,
  auto_threshold: 80,
  auto_max_amount: 2_000_000,
  authorized_forwarder_email: null,
  last_notice_at: null,
  destination_bank_account_ids: [],
  destination_accounts: [],
  mailbox: { address: null, rotated_at: null },
  supported_banks: [
    { key: 'bancolombia', name: 'Bancolombia', status: 'active' },
    { key: 'bbva', name: 'BBVA', status: 'coming_soon' },
    { key: 'davivienda', name: 'Davivienda', status: 'coming_soon' },
  ],
  ai: { available: true, enabled: false },
  mode_options: [
    { value: 'indicator', label: 'Solo indicador', available: true },
    { value: 'auto', label: 'Automático', available: true, testing: true },
  ],
  limits: {
    max_amount_tolerance_abs: 100,
    max_amount_tolerance_pct: 0.5,
    min_window_minutes: 0,
    max_window_before_minutes: 1440,
    max_window_after_minutes: 43200,
    max_pos_window_minutes: 1440,
    min_auto_threshold: 50,
    max_auto_threshold: 100,
  },
  ...overrides,
});

const usage = (overrides: Partial<AssistantAiUsage> = {}): AssistantAiUsage => ({
  enabled: true,
  balance: { allowed: true, level: 'ok', paused_until: null, message: null, tier_label: 'Pro' },
  month: { from: '2026-12-01', receipt_reads: 12, analyses: 9, notice_parses: 3, tokens: 45_000 },
  ...overrides,
});

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe('payment assistant texts (QUI-1197 F3)', () => {
  it('a read notice says which bank and when, in the store time zone', () => {
    const text = testResultText(
      { state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: true, received_at: '2026-12-08T15:04:00.000Z' },
      TZ,
    );
    expect(text).toBe('Recibimos tu aviso de Bancolombia (08/12/2026 10:04).');
  });

  it('an unreadable notice uses the message of the brief', () => {
    const text = testResultText(
      { state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: false, trusted: true, received_at: '2026-12-08T15:04:00.000Z' },
      TZ,
    );
    expect(text).toContain('Llegó un correo pero no lo pudimos leer; quedó guardado para revisión');
  });

  it('an untrusted notice explains the authorized sender', () => {
    const text = testResultText(
      { state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: false, received_at: '2026-12-08T15:04:00.000Z' },
      TZ,
    );
    expect(text).toContain('no confiable');
    expect(text).toContain('remitente autorizado');
  });

  it('an unsigned notice blames the missing bank signature, not the sender', () => {
    const text = testResultText(
      { state: 'notice', notice_id: 1, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: false, untrusted_reason: 'unsigned', received_at: '2026-12-08T15:04:00.000Z' },
      TZ,
    );
    expect(text).toContain('firma del banco');
    expect(text).not.toContain('remitente autorizado');
  });

  it('a mail discarded by hand says so', () => {
    expect(testResultText({ state: 'discarded', reason: 'manual', received_at: '2026-12-08T15:04:00.000Z' }, TZ)).toContain(
      'una persona lo descartó',
    );
  });

  it('a discarded mail explains why, and the Gmail confirmation points to the guide', () => {
    expect(testResultText({ state: 'discarded', reason: 'not_payment_notice', received_at: '2026-12-08T15:04:00.000Z' }, TZ)).toContain(
      'no es un aviso de transferencia recibida',
    );
    expect(testResultText({ state: 'discarded', reason: null, received_at: '2026-12-08T15:04:00.000Z' }, TZ)).toContain('se descartó');
    expect(testResultText({ state: 'gmail_code', received_at: '2026-12-08T15:04:00.000Z' }, TZ)).toContain('Llegó la confirmación de Gmail');
  });

  it('connection status texts (ticket 18)', () => {
    const name = (key: string | null) => (key === 'bancolombia' ? 'Bancolombia' : 'tu banco');
    expect(connectionText({ state: 'waiting_first_notice' }, TZ, name)).toBe('Esperando el primer correo.');
    expect(connectionText({ state: 'receiving', last_notice_at: '2026-12-08T15:04:00.000Z', last_bank: 'bancolombia' }, TZ, name)).toBe(
      'Recibiendo avisos. Último aviso de Bancolombia: 08/12/2026 10:04.',
    );
    expect(connectionText({ state: 'stale', last_notice_at: '2026-12-01T15:04:00.000Z', days_without_notices: 7 }, TZ, name)).toContain('7 días');
    expect(connectionText({ state: 'disabled' }, TZ, name)).toContain('Apagado');
  });
});

describe('PaymentAssistantPageComponent (QUI-1197 F3)', () => {
  let api: jasmine.SpyObj<PaymentAssistantService>;
  let center: jasmine.SpyObj<PaymentCenterService>;
  let aiApi: jasmine.SpyObj<PaymentAiService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  const disclaimer = {
    current: signal<PaymentDisclaimer | null>(null),
    ensure: () => Promise.resolve(disclaimer.current()),
    load: jasmine.createSpy('load'),
    accept: jasmine.createSpy('accept'),
  };
  let permissions: string[];
  let aiUsageBlocked = false;

  function setup(initial: AssistantSettings) {
    api = jasmine.createSpyObj<PaymentAssistantService>('PaymentAssistantService', [
      'settings',
      'update',
      'rotateMailbox',
      'gmailCode',
      'status',
      'testResult',
    ]);
    api.settings.and.returnValue(of(initial));
    api.status.and.returnValue(of({ state: 'waiting_first_notice' }));
    api.gmailCode.and.returnValue(of({ available: false, code: null, expires_at: null }));
    aiApi = jasmine.createSpyObj<PaymentAiService>('PaymentAiService', ['getAssistantAiUsage']);
    aiApi.getAssistantAiUsage.and.returnValue(
      of(
        aiUsageBlocked
          ? usage({ balance: { allowed: false, level: 'blocked', paused_until: '2026-12-20T05:00:00.000Z', message: 'Cupo agotado', tier_label: 'Pro' } })
          : usage(),
      ),
    );
    center = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['bankAccounts']);
    center.bankAccounts.and.returnValue(of([{ id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '4321' }]));
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [PaymentAssistantPageComponent],
      providers: [
        { provide: PaymentAssistantService, useValue: api },
        { provide: PaymentCenterService, useValue: center },
        { provide: PaymentAiService, useValue: aiApi },
        { provide: PaymentDisclaimerService, useValue: disclaimer },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => permissions.includes(p) } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => TZ } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
      ],
    }).overrideComponent(PaymentAssistantPageComponent, { set: { imports: [IconComponent], schemas: [NO_ERRORS_SCHEMA] } });
    const fixture = TestBed.createComponent(PaymentAssistantPageComponent);
    return fixture;
  }

  beforeEach(() => {
    permissions = ['store:payments:view', 'store:payments:validate'];
    aiUsageBlocked = false;
    disclaimer.current.set(DISCLAIMER);
    disclaimer.load.calls.reset();
    disclaimer.accept.calls.reset();
  });

  afterEach(() => {
    try {
      jasmine.clock().uninstall();
    } catch {
      /* not installed */
    }
  });

  it('starts off by default, loads accounts and shows the limits in the form (hours for the after window)', async () => {
    const fixture = setup(settings());
    await flush();
    const page = fixture.componentInstance;

    expect(page.enabledCtrl.value).toBeFalse();
    expect(page.emailCtrl.value).toBeFalse();
    expect(page.aiCtrl.disabled).toBeTrue();
    expect(page.form.controls.window_after_hours.value).toBe(72);
    expect(page.accountOptions()).toEqual([{ value: 3, label: 'Principal · Bancolombia · ••4321' }]);
    expect(page.settings()?.mode).toBe('indicator');
    expect(api.gmailCode).not.toHaveBeenCalled();
  });

  it('without the validate permission everything is read-only and no edit endpoints are called', async () => {
    permissions = ['store:payments:view'];
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true, mailbox: { address: 'pagos-abc@in.vendix.com', rotated_at: null } }));
    await flush();
    const page = fixture.componentInstance;

    expect(page.form.disabled).toBeTrue();
    expect(page.enabledCtrl.disabled).toBeTrue();
    // The configured destination accounts are visible read-only.
    expect(center.bankAccounts).toHaveBeenCalled();
    expect(page.accountOptions()).toEqual([{ value: 3, label: 'Principal · Bancolombia · ••4321' }]);
    expect(api.gmailCode).not.toHaveBeenCalled();
    await page.onToggle('enabled', false);
    page.startTest();
    expect(api.update).not.toHaveBeenCalled();
    expect(page.test().phase).toBe('idle');
  });

  describe('automatic validation (QUI-1449)', () => {
    const buttons = (fixture: ReturnType<typeof setup>) => {
      fixture.detectChanges();
      return [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('button[aria-pressed]')];
    };

    it('shows «En pruebas» and the warning always, on or off', async () => {
      for (const mode of ['indicator', 'auto'] as const) {
        const fixture = setup(settings({ enabled: true, mode }));
        await flush();
        fixture.detectChanges();
        const text = (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ') ?? '';
        expect(text).toContain('En pruebas');
        expect(text).toContain(
          'Esta función está en pruebas y puede equivocarse. Actívala solo si vas a revisar los pagos que valide.',
        );
        TestBed.resetTestingModule();
      }
    });

    it('asks to accept the risk; cancelling saves nothing', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      dialog.confirm.and.resolveTo(false);
      buttons(fixture)[1].click();
      await flush();
      const message = dialog.confirm.calls.mostRecent().args[0].message;
      expect(message).toContain('Puede equivocarse');
      expect(message).toContain('responsabilidad');
      // QUI-1464: the text of the server, with its link.
      expect(message).toContain('Texto del servidor.');
      expect(message).toContain('href="/legal/terminos"');
      expect(api.update).not.toHaveBeenCalled();
    });

    it('says the receipt is not reviewed only while the AI is off', async () => {
      const note = 'Con la IA apagada no se revisa el comprobante.';
      for (const enabled of [false, true]) {
        const fixture = setup(settings({ enabled: true, ai: { available: true, enabled } }));
        await flush();
        dialog.confirm.and.resolveTo(false);
        const option = buttons(fixture)[1];
        expect((option.textContent ?? '').includes(note)).toBe(!enabled);
        option.click();
        await flush();
        expect((dialog.confirm.calls.mostRecent().args[0].message ?? '').includes(note)).toBe(!enabled);
        TestBed.resetTestingModule();
      }
    });

    it('confirming turns it on and shows who and when', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      dialog.confirm.and.resolveTo(true);
      api.update.and.returnValue(
        of(settings({ enabled: true, mode: 'auto', auto: { enabled_at: '2026-12-08T15:04:00.000Z', enabled_by: 'Ana' } })),
      );
      await fixture.componentInstance.selectMode('auto');
      expect(api.update).toHaveBeenCalledOnceWith({
        mode: 'auto', acknowledge_auto_risk: true, disclaimer_version: 3, auto_threshold: 80, auto_max_amount: 2_000_000,
      });
      expect(fixture.componentInstance.autoActiveText()).toContain('Activa desde 08/12/2026 10:04 por Ana.');
    });

    it('without the disclaimer text it cannot be turned on', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      disclaimer.current.set(null);
      await fixture.componentInstance.selectMode('auto');
      expect(toast.error).toHaveBeenCalled();
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.update).not.toHaveBeenCalled();
    });

    it('a new disclaimer pauses it until someone accepts; cancelling accepts nothing', async () => {
      disclaimer.current.set({ ...DISCLAIMER, pending: true });
      const on = settings({ enabled: true, mode: 'auto', auto: { enabled_at: '2026-12-08T15:04:00.000Z', enabled_by: 'Ana' } });
      const fixture = setup(on);
      await flush();
      const page = fixture.componentInstance;
      expect(page.disclaimerPending()).toBeTrue();
      expect(page.autoActiveText()).toContain('En pausa');
      dialog.confirm.and.resolveTo(false);
      await page.acceptDisclaimer();
      expect(disclaimer.accept).not.toHaveBeenCalled();

      dialog.confirm.and.resolveTo(true);
      disclaimer.accept.and.callFake(async () => {
        disclaimer.current.set({ ...DISCLAIMER, acceptance: { accepted_at: '2026-12-08T15:04:00.000Z', accepted_by: 'Ana' } });
      });
      await page.acceptDisclaimer();
      expect(disclaimer.accept).toHaveBeenCalledOnceWith(3);
      expect(page.disclaimerPending()).toBeFalse();
      expect(page.disclaimerAcceptedText()).toBe('Aviso de responsabilidad aceptado por Ana el 08/12/2026 10:04.');
    });

    it('the confirmation shows the figures on screen, and those are the ones saved', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      const page = fixture.componentInstance;
      page.form.controls.auto_threshold.setValue(90);
      page.form.controls.auto_max_amount.setValue(500_000);
      page.form.controls.auto_max_amount.markAsDirty();
      dialog.confirm.and.resolveTo(true);
      api.update.and.returnValue(
        of(settings({ enabled: true, mode: 'auto', auto_threshold: 90, auto_max_amount: 500_000 })),
      );
      await page.selectMode('auto');
      const message = dialog.confirm.calls.mostRecent().args[0].message;
      expect(message).toContain('hasta $ 500000 con puntaje de 90 o más');
      expect(api.update).toHaveBeenCalledOnceWith({
        mode: 'auto', acknowledge_auto_risk: true, disclaimer_version: 3, auto_threshold: 90, auto_max_amount: 500_000,
      });
      expect(page.pristine()).toBeTrue();
      expect(page.form.controls.auto_max_amount.value).toBe(500_000);
    });

    it('activating keeps the other unsaved fields', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      const page = fixture.componentInstance;
      page.form.controls.pos_window_minutes.setValue(20);
      page.form.controls.pos_window_minutes.markAsDirty();
      dialog.confirm.and.resolveTo(true);
      api.update.and.returnValue(of(settings({ enabled: true, mode: 'auto' })));
      await page.selectMode('auto');
      expect(page.form.controls.pos_window_minutes.value).toBe(20);
      expect(page.pristine()).toBeFalse();
    });

    it('turning the AI off while it is on asks again; declining keeps the AI on', async () => {
      const active = settings({ enabled: true, mode: 'auto', ai: { available: true, enabled: true } });
      const fixture = setup(active);
      await flush();
      const page = fixture.componentInstance;

      dialog.confirm.and.resolveTo(false);
      page.aiCtrl.setValue(false);
      await page.onAiToggle(false);
      const message = dialog.confirm.calls.mostRecent().args[0].message;
      expect(message).toContain('Con la IA apagada no se revisa el comprobante.');
      expect(message).toContain('responsabilidad');
      expect(api.update).not.toHaveBeenCalled();
      expect(page.aiCtrl.value).toBeTrue();

      dialog.confirm.and.resolveTo(true);
      api.update.and.returnValue(of({ ...active, ai: { available: true, enabled: false } }));
      page.aiCtrl.setValue(false);
      await page.onAiToggle(false);
      expect(api.update).toHaveBeenCalledOnceWith({ ai_enabled: false, acknowledge_auto_risk: true });
      expect(page.aiCtrl.value).toBeFalse();
    });

    it('an out-of-range threshold blocks activating, without asking', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      fixture.componentInstance.form.controls.auto_threshold.setValue(10);
      await fixture.componentInstance.selectMode('auto');
      expect(toast.error).toHaveBeenCalled();
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.update).not.toHaveBeenCalled();
    });

    it('while on, raising the cap or lowering the threshold asks again; cancelling saves nothing', async () => {
      const wider: Array<{ auto_max_amount?: number; auto_threshold?: number }> = [
        { auto_max_amount: 50_000_000 },
        { auto_threshold: 60 },
      ];
      for (const figures of wider) {
        const fixture = setup(settings({ enabled: true, mode: 'auto' }));
        await flush();
        const page = fixture.componentInstance;
        page.form.patchValue(figures);
        page.form.markAsDirty();
        dialog.confirm.and.resolveTo(false);
        await page.save();
        expect(dialog.confirm.calls.mostRecent().args[0].message).toContain('sin que nadie las revise');
        expect(api.update).not.toHaveBeenCalled();
        expect(page.form.getRawValue()).toEqual(jasmine.objectContaining(figures));

        dialog.confirm.and.resolveTo(true);
        api.update.and.returnValue(of(settings({ enabled: true, mode: 'auto', ...figures })));
        await page.save();
        expect(api.update).toHaveBeenCalledOnceWith(jasmine.objectContaining({ ...figures, acknowledge_auto_risk: true }));
        TestBed.resetTestingModule();
      }
    });

    it('a stricter change while on, or any change while off, saves without asking', async () => {
      for (const [mode, figures] of [
        ['auto', { auto_max_amount: 500_000, auto_threshold: 90 }],
        ['indicator', { auto_max_amount: 50_000_000, auto_threshold: 60 }],
      ] as const) {
        const fixture = setup(settings({ enabled: true, mode }));
        await flush();
        api.update.and.returnValue(of(settings({ enabled: true, mode, ...figures })));
        fixture.componentInstance.form.patchValue(figures);
        await fixture.componentInstance.save();
        expect(dialog.confirm).not.toHaveBeenCalled();
        expect(api.update.calls.mostRecent().args[0].acknowledge_auto_risk).toBeUndefined();
        TestBed.resetTestingModule();
      }
    });

    it('turning it off is immediate, without a question', async () => {
      const fixture = setup(settings({ enabled: true, mode: 'auto' }));
      await flush();
      api.update.and.returnValue(of(settings({ enabled: true })));
      await fixture.componentInstance.selectMode('indicator');
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.update).toHaveBeenCalledOnceWith({ mode: 'indicator' });
      expect(fixture.componentInstance.settings()?.mode).toBe('indicator');
    });

    it('cannot be picked with the assistant off or without the permission', async () => {
      let fixture = setup(settings());
      await flush();
      expect(buttons(fixture)[1].disabled).toBeTrue();
      TestBed.resetTestingModule();
      permissions = ['store:payments:view'];
      fixture = setup(settings({ enabled: true }));
      await flush();
      expect(buttons(fixture)[1].disabled).toBeTrue();
      await fixture.componentInstance.selectMode('auto');
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.update).not.toHaveBeenCalled();
    });
  });

  it('turning the mailbox on also turns the assistant on and shows the new address', async () => {
    const fixture = setup(settings());
    await flush();
    const page = fixture.componentInstance;
    api.update.and.returnValue(
      of(settings({ enabled: true, notices_email_enabled: true, mailbox: { address: 'pagos-abc@in.vendix.com', rotated_at: null } })),
    );

    await page.onToggle('notices_email_enabled', true);

    expect(api.update).toHaveBeenCalledWith({ notices_email_enabled: true, enabled: true });
    expect(page.mailboxAddress()).toBe('pagos-abc@in.vendix.com');
    expect(page.emailOn()).toBeTrue();
    expect(toast.success).toHaveBeenCalledWith('Correo de avisos activado');
  });

  it('turning the assistant off also stops the mailbox; a failed save restores the switch', async () => {
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true }));
    await flush();
    const page = fixture.componentInstance;
    api.update.and.returnValue(throwError(() => ({ error: { message: 'Sin conexión' } })));
    page.enabledCtrl.setValue(false);

    await page.onToggle('enabled', false);

    expect(api.update).toHaveBeenCalledWith({ enabled: false, notices_email_enabled: false });
    expect(page.enabledCtrl.value).toBeTrue();
    expect(toast.error).toHaveBeenCalled();
  });

  it('saving sends minutes for the after window, a lower-case sender and null for an empty sender', async () => {
    const fixture = setup(settings({ enabled: true }));
    await flush();
    const page = fixture.componentInstance;
    api.update.and.callFake((changes) => of(settings({ enabled: true, ...(changes as Partial<AssistantSettings>) })));

    page.form.patchValue({
      destination_bank_account_ids: [3],
      authorized_forwarder_email: 'Pagos@Tienda.co',
      window_after_hours: 48,
      amount_tolerance_abs: 100,
    });
    page.form.markAsDirty();
    await page.save();

    expect(api.update).toHaveBeenCalledWith(
      jasmine.objectContaining({
        destination_bank_account_ids: [3],
        authorized_forwarder_email: 'pagos@tienda.co',
        window_after_minutes: 2880,
        window_before_minutes: 10,
        pos_window_minutes: 15,
        amount_tolerance_abs: 100,
        auto_threshold: 80,
        auto_max_amount: 2_000_000,
      }),
    );

    page.form.patchValue({ authorized_forwarder_email: '' });
    await page.save();
    expect(api.update.calls.mostRecent().args[0].authorized_forwarder_email).toBeNull();
  });

  it('an out-of-range value blocks saving', async () => {
    const fixture = setup(settings({ enabled: true }));
    await flush();
    const page = fixture.componentInstance;

    page.form.patchValue({ amount_tolerance_abs: 500 });
    await page.save();

    expect(api.update).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Revisa los campos marcados.');
  });

  it('«Probar» polls until a notice arrives, then stops and shows it', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-08T15:00:00.000Z'));
    const fixture = setup(
      settings({ enabled: true, notices_email_enabled: true, mailbox: { address: 'pagos-abc@in.vendix.com', rotated_at: null } }),
    );
    await flush();
    const page = fixture.componentInstance;
    const notice: AssistantTestResult = {
      state: 'notice',
      notice_id: 5,
      bank: 'bancolombia',
      bank_name: 'Bancolombia',
      readable: true,
      trusted: true,
      received_at: '2026-12-08T15:00:20.000Z',
    };
    const results: AssistantTestResult[] = [{ state: 'waiting', since: '2026-12-08T14:57:00.000Z' }, notice];
    api.testResult.and.callFake(() => of(results.shift() ?? notice));

    page.startTest();
    jasmine.clock().tick(1);
    await flush();
    expect(page.test().phase).toBe('waiting');
    // The first poll lets the server pick the start; later polls reuse it (browser clock ignored).
    expect(api.testResult.calls.first().args[0]).toBeUndefined();

    jasmine.clock().tick(5_000);
    await flush();
    expect(api.testResult.calls.mostRecent().args[0]).toBe('2026-12-08T14:57:00.000Z');
    expect(page.test()).toEqual({ phase: 'done', result: notice });
    expect(page.testText()).toBe('Recibimos tu aviso de Bancolombia (08/12/2026 10:00).');

    const calls = api.testResult.calls.count();
    jasmine.clock().tick(20_000);
    await flush();
    expect(api.testResult.calls.count()).toBe(calls);
  });

  it('«Probar» gives up after 10 minutes with a clear message', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-08T15:00:00.000Z'));
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true, mailbox: MAILBOX }));
    await flush();
    const page = fixture.componentInstance;
    api.testResult.and.returnValue(of({ state: 'waiting' }));

    page.startTest();
    for (let i = 0; i <= 121; i++) {
      jasmine.clock().tick(5_000);
      await flush();
    }

    expect(page.test().phase).toBe('timeout');
  });

  it('«Probar» survives a network blip and shows the error only after several failures in a row', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-08T15:00:00.000Z'));
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true, mailbox: MAILBOX }));
    await flush();
    const page = fixture.componentInstance;
    api.testResult.and.returnValue(throwError(() => ({ status: 502 })));

    page.startTest();
    jasmine.clock().tick(1);
    await flush();
    jasmine.clock().tick(5_000);
    await flush();
    expect(page.test().phase).toBe('waiting');

    jasmine.clock().tick(5_000);
    await flush();
    expect(page.test().phase).toBe('error');
    const calls = api.testResult.calls.count();
    jasmine.clock().tick(20_000);
    await flush();
    expect(api.testResult.calls.count()).toBe(calls);
  });

  it('«Probar» stops polling when the page is destroyed or the mailbox is turned off', async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date('2026-12-08T15:00:00.000Z'));
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true, mailbox: MAILBOX }));
    await flush();
    const page = fixture.componentInstance;
    api.testResult.and.returnValue(of({ state: 'waiting', since: '2026-12-08T14:59:30.000Z' }));
    api.update.and.returnValue(of(settings({ enabled: true, notices_email_enabled: false })));

    page.startTest();
    jasmine.clock().tick(1);
    await flush();
    await page.onToggle('notices_email_enabled', false);
    expect(page.test().phase).toBe('idle');
    let calls = api.testResult.calls.count();
    jasmine.clock().tick(20_000);
    await flush();
    expect(api.testResult.calls.count()).toBe(calls);

    page.settings.set(settings({ enabled: true, notices_email_enabled: true, mailbox: MAILBOX }));
    page.startTest();
    jasmine.clock().tick(1);
    await flush();
    calls = api.testResult.calls.count();
    fixture.destroy();
    jasmine.clock().tick(20_000);
    await flush();
    expect(api.testResult.calls.count()).toBe(calls);
  });

  describe('notices on without an address (the environment receives no email)', () => {
    const on = (mailbox: AssistantSettings['mailbox']) => settings({ enabled: true, notices_email_enabled: true, mailbox });
    const textOf = (fixture: { nativeElement: HTMLElement }) => fixture.nativeElement.textContent ?? '';
    const emailToggle = (fixture: { nativeElement: HTMLElement }) =>
      fixture.nativeElement.querySelector('app-setting-toggle[label="Correo de avisos bancarios"]') as
        | (HTMLElement & { description?: string })
        | null;

    it('shows a single «no disponible» state: no badge, «Probar» or guide', async () => {
      const fixture = setup(on({ address: null, rotated_at: null }));
      await flush();
      fixture.detectChanges();
      const text = textOf(fixture);

      expect(text).toContain('La recepción de correos no está disponible por ahora');
      expect(text).not.toContain('Esperando el primer correo');
      expect(text).not.toContain('Probar');
      expect(text).not.toContain('Guía de configuración');
      expect(fixture.nativeElement.querySelector('app-assistant-guide')).toBeNull();
      expect(emailToggle(fixture)?.description).toContain('Puedes apagarlo');
      expect(api.gmailCode).not.toHaveBeenCalled();

      fixture.componentInstance.startTest();
      expect(fixture.componentInstance.test().phase).toBe('idle');
      expect(api.testResult).not.toHaveBeenCalled();
    });

    it('the notices can still be turned off', async () => {
      const fixture = setup(on({ address: null, rotated_at: null }));
      await flush();
      const page = fixture.componentInstance;
      expect(page.emailCtrl.enabled).toBeTrue();
      api.update.and.returnValue(of(settings({ enabled: true })));

      await page.onToggle('notices_email_enabled', false);
      fixture.detectChanges();

      expect(api.update).toHaveBeenCalledOnceWith({ notices_email_enabled: false });
      expect(textOf(fixture)).not.toContain('La recepción de correos no está disponible');
    });

    it('with an address the badge, «Probar» and the guide are there', async () => {
      const fixture = setup(on(MAILBOX));
      await flush();
      fixture.detectChanges();
      const text = textOf(fixture);

      expect(text).toContain('pagos-abc@in.vendix.com');
      expect(text).toContain('Esperando el primer correo.');
      expect(text).toContain('Probar la conexión');
      expect(text).toContain('Guía de configuración');
      expect(text).not.toContain('no está disponible por ahora');
      expect(emailToggle(fixture)?.description).toContain('Te damos una dirección única');
      expect(api.gmailCode).toHaveBeenCalledTimes(1);
    });

    it('a running test stops when the address disappears', async () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-08T15:00:00.000Z'));
      const fixture = setup(on(MAILBOX));
      await flush();
      const page = fixture.componentInstance;
      api.testResult.and.returnValue(of({ state: 'waiting', since: '2026-12-08T14:59:30.000Z' }));
      page.startTest();
      jasmine.clock().tick(1);
      await flush();
      expect(page.test().phase).toBe('waiting');

      api.update.and.returnValue(of(on({ address: null, rotated_at: null })));
      await page.save();
      fixture.detectChanges();

      expect(page.test().phase).toBe('idle');
      const calls = api.testResult.calls.count();
      jasmine.clock().tick(20_000);
      await flush();
      expect(api.testResult.calls.count()).toBe(calls);
    });
  });

  it('editing the form enables «Guardar cambios» through the pristine signal', async () => {
    const fixture = setup(settings({ enabled: true }));
    await flush();
    const page = fixture.componentInstance;
    expect(page.pristine()).toBeTrue();
    page.form.controls.window_before_minutes.setValue(30);
    page.form.markAsDirty();
    expect(page.pristine()).toBeFalse();
    page.discard();
    page.form.markAsPristine();
    expect(page.pristine()).toBeTrue();
  });

  it('rotating the address asks first and clears the Gmail code', async () => {
    const fixture = setup(
      settings({ enabled: true, notices_email_enabled: true, mailbox: { address: 'pagos-old@in.vendix.com', rotated_at: null } }),
    );
    await flush();
    const page = fixture.componentInstance;
    dialog.confirm.and.resolveTo(true);
    api.rotateMailbox.and.returnValue(of({ address: 'pagos-new@in.vendix.com', rotated_at: '2026-12-08T15:00:00.000Z' }));
    page.gmailCode.set({ available: true, code: '123456', expires_at: '2026-12-09T15:00:00.000Z' });

    await page.rotate();

    expect(dialog.confirm).toHaveBeenCalled();
    expect(page.mailboxAddress()).toBe('pagos-new@in.vendix.com');
    expect(page.gmailCode()).toBeNull();

    dialog.confirm.and.resolveTo(false);
    await page.rotate();
    expect(api.rotateMailbox).toHaveBeenCalledTimes(1);
  });

  describe('AI switch, balance and usage (QUI-1197 F4)', () => {
    it('the AI switch is a real toggle bound to ai_enabled and saved at once', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      const page = fixture.componentInstance;
      expect(page.aiCtrl.disabled).toBeFalse();
      expect(page.aiCtrl.value).toBeFalse();
      api.update.and.returnValue(of(settings({ enabled: true, ai: { available: true, enabled: true } })));
      page.aiCtrl.setValue(true);

      await page.onAiToggle(true);

      expect(api.update).toHaveBeenCalledOnceWith({ ai_enabled: true });
      expect(page.aiCtrl.value).toBeTrue();
      expect(toast.success).toHaveBeenCalledWith('IA activada');
      // The usage is read again after the change.
      expect(aiApi.getAssistantAiUsage).toHaveBeenCalledTimes(2);
    });

    it('a failed save puts the AI switch back and tells the person', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      const page = fixture.componentInstance;
      api.update.and.returnValue(throwError(() => ({ error: { message: 'Sin conexión' } })));
      page.aiCtrl.setValue(true);

      await page.onAiToggle(true);

      expect(page.aiCtrl.value).toBeFalse();
      expect(toast.error).toHaveBeenCalled();
    });

    it('the AI switch is disabled with the assistant off', async () => {
      const off = setup(settings({ enabled: false }));
      await flush();
      expect(off.componentInstance.aiCtrl.disabled).toBeTrue();
      await off.componentInstance.onAiToggle(true);
      expect(api.update).not.toHaveBeenCalled();
    });

    it('the AI switch is disabled without the validate permission', async () => {
      permissions = ['store:payments:view'];
      const readOnly = setup(settings({ enabled: true }));
      await flush();
      expect(readOnly.componentInstance.aiCtrl.disabled).toBeTrue();
      await readOnly.componentInstance.onAiToggle(true);
      expect(api.update).not.toHaveBeenCalled();
    });

    it('shows the usage card with the balance and the month counters', async () => {
      const fixture = setup(settings({ enabled: true, ai: { available: true, enabled: true } }));
      await flush();
      fixture.detectChanges();
      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

      expect(aiApi.getAssistantAiUsage).toHaveBeenCalledTimes(1);
      expect(text).toContain('Saldo y consumo de IA');
      expect(text).toContain('Con saldo');
      expect(text).toContain('Plan: Pro');
      expect(text).toContain('Lecturas de comprobantes');
      expect(text).toContain('45.000');
      expect(text).not.toContain('Sin saldo de IA');
      expect(text).not.toContain('próximamente');
    });

    it('without balance it warns and offers «Mejorar plan»', async () => {
      aiUsageBlocked = true;
      const fixture = setup(settings({ enabled: true, ai: { available: true, enabled: true } }));
      await flush();
      const page = fixture.componentInstance;
      fixture.detectChanges();
      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

      expect(page.aiNoBalance()).toBeTrue();
      expect(text).toContain('Sin saldo de IA: el asistente sigue solo con reglas');
      expect(text).toContain('Mejorar plan');
      expect(text).toContain('Pausado');
    });

    it('the usage card shows a retryable error when the balance cannot be read', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      const page = fixture.componentInstance;
      aiApi.getAssistantAiUsage.and.returnValue(throwError(() => ({ error: { message: 'Fallo' } })));

      await page.loadAiUsage();

      expect(page.aiUsage()).toBeNull();
      expect(page.aiUsageError()).toBeTruthy();
    });

    it('the privacy text explains what the AI reads, keeps and spends', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      fixture.detectChanges();
      const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

      expect(text).toContain('comprobante que sube el cliente');
      expect(text).toContain('huella del');
      expect(text).toContain('gasta saldo de IA');
      expect(text).toContain('nunca valida un pago por sí sola');
    });
  });
});

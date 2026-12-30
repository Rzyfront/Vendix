import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { AssistantSettings } from '../../interfaces/payment-assistant.interface';
import { AssistantAiUsage } from '../../interfaces/payment-ai.interface';
import { PaymentAiService } from '../../services/payment-ai.service';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentDisclaimer, PaymentDisclaimerService } from '../../services/payment-disclaimer.service';
import { PaymentAssistantPageComponent } from './payment-assistant-page.component';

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
  auto_plan: { included: true, plans: [] },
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

describe('PaymentAssistantPageComponent (QUI-1197 F3)', () => {
  let api: jasmine.SpyObj<PaymentAssistantService>;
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
    ]);
    api.settings.and.returnValue(of(initial));
    aiApi = jasmine.createSpyObj<PaymentAiService>('PaymentAiService', ['getAssistantAiUsage']);
    aiApi.getAssistantAiUsage.and.returnValue(
      of(
        aiUsageBlocked
          ? usage({ balance: { allowed: false, level: 'blocked', paused_until: '2026-12-20T05:00:00.000Z', message: 'Cupo agotado', tier_label: 'Pro' } })
          : usage(),
      ),
    );
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'info', 'warning']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    TestBed.configureTestingModule({
      imports: [PaymentAssistantPageComponent],
      providers: [
        { provide: PaymentAssistantService, useValue: api },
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

  it('starts off by default and shows the limits in the form (hours for the after window)', async () => {
    const fixture = setup(settings());
    await flush();
    const page = fixture.componentInstance;

    expect(page.enabledCtrl.value).toBeFalse();
    expect(page.emailCtrl.value).toBeFalse();
    expect(page.aiCtrl.disabled).toBeTrue();
    expect(page.form.controls.window_after_hours.value).toBe(72);
    expect(page.settings()?.mode).toBe('indicator');
  });

  it('without the validate permission everything is read-only and no edit endpoints are called', async () => {
    permissions = ['store:payments:view'];
    const fixture = setup(settings({ enabled: true, notices_email_enabled: true, mailbox: { address: 'pagos-abc@in.vendix.com', rotated_at: null } }));
    await flush();
    const page = fixture.componentInstance;

    expect(page.form.disabled).toBeTrue();
    expect(page.enabledCtrl.disabled).toBeTrue();
    expect(page.autoFinishCtrl.disabled).toBeTrue();
    await page.onToggle('enabled', false);
    expect(api.update).not.toHaveBeenCalled();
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

    it('QUI-1522: says that the AI is turned on with it, only while it is off', async () => {
      const note = 'La IA de validación se enciende con ella';
      for (const enabled of [false, true]) {
        const fixture = setup(settings({ enabled: true, ai: { available: true, enabled } }));
        await flush();
        dialog.confirm.and.resolveTo(false);
        const option = buttons(fixture)[1];
        expect(option.textContent ?? '').toContain('requiere la IA encendida');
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
        of(settings({ enabled: true, mode: 'auto', ai: { available: true, enabled: true }, auto: { enabled_at: '2026-12-08T15:04:00.000Z', enabled_by: 'Ana' } })),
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

    describe('always with AI and only in the plans that include it (QUI-1522)', () => {
      const active = (over: Partial<AssistantSettings> = {}) =>
        settings({ enabled: true, mode: 'auto', ai: { available: true, enabled: true }, auto: { enabled_at: '2026-12-08T15:04:00.000Z', enabled_by: 'Ana' }, ...over });
      const textOf = (fixture: ReturnType<typeof setup>) => {
        fixture.detectChanges();
        return (fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, ' ') ?? '';
      };
      const REQUIRES_AI = 'La validación automática requiere IA. Para apagarla, vuelve primero a «Solo indicador».';

      it('activating leaves the AI on and locked, and says why', async () => {
        const fixture = setup(settings({ enabled: true }));
        await flush();
        const page = fixture.componentInstance;
        expect(textOf(fixture)).not.toContain(REQUIRES_AI);
        dialog.confirm.and.resolveTo(true);
        api.update.and.returnValue(of(active()));
        await page.selectMode('auto');
        expect(page.aiCtrl.value).toBeTrue();
        expect(page.aiCtrl.disabled).toBeTrue();
        expect(textOf(fixture)).toContain(REQUIRES_AI);

        api.update.calls.reset();
        await page.onAiToggle(false);
        expect(api.update).not.toHaveBeenCalled();
        expect(page.aiCtrl.value).toBeTrue();
      });

      it('back in «Solo indicador» the AI can be turned off without a question', async () => {
        const fixture = setup(active());
        await flush();
        const page = fixture.componentInstance;
        api.update.and.returnValue(of(active({ mode: 'indicator', auto: null })));
        await page.selectMode('indicator');
        expect(page.aiCtrl.disabled).toBeFalse();
        api.update.and.returnValue(of(settings({ enabled: true })));
        await page.onAiToggle(false);
        expect(api.update.calls.mostRecent().args[0]).toEqual({ ai_enabled: false });
        expect(dialog.confirm).not.toHaveBeenCalled();
        expect(page.aiCtrl.value).toBeFalse();
      });

      it('one turned on before with the AI off is paused and the AI can be turned on', async () => {
        const fixture = setup(active({ ai: { available: true, enabled: false } }));
        await flush();
        const page = fixture.componentInstance;
        expect(page.autoActiveText()).toContain('En pausa: requiere IA');
        expect(page.aiCtrl.disabled).toBeFalse();
        api.update.and.returnValue(of(active()));
        await page.onAiToggle(true);
        expect(page.autoActiveText()).toContain('Activa desde');
        expect(page.aiCtrl.disabled).toBeTrue();
      });

      it('without AI balance it says it is paused', async () => {
        aiUsageBlocked = true;
        const fixture = setup(active());
        await flush();
        expect(fixture.componentInstance.autoActiveText()).toContain('no hay saldo');
        expect(textOf(fixture)).toContain('La validación automática queda en pausa');
      });

      const locked = (plans: string[]): Partial<AssistantSettings> => ({
        auto_plan: { included: false, plans },
        mode_options: [
          { value: 'indicator', label: 'Solo indicador', available: true },
          { value: 'auto', label: 'Automático', available: false, testing: true },
        ],
      });

      it('a plan without it shows «Automática» locked and where it is available', async () => {
        for (const [plans, name] of [[[], 'AI Business'], [['Plan Uno', 'Plan Dos'], 'Plan Uno o Plan Dos']] as Array<[string[], string]>) {
          const fixture = setup(settings({ enabled: true, ...locked(plans) }));
          await flush();
          const [indicator, auto] = buttons(fixture);
          expect(auto.disabled).toBeTrue();
          expect(indicator.getAttribute('aria-pressed')).toBe('true');
          expect(textOf(fixture)).toContain(`está disponible en el plan ${name}.`);
          await fixture.componentInstance.selectMode('auto');
          expect(dialog.confirm).not.toHaveBeenCalled();
          expect(api.update).not.toHaveBeenCalled();
          expect(fixture.componentInstance.aiCtrl.disabled).toBeFalse();
          TestBed.resetTestingModule();
        }
      });

      it('a server that does not say yet whether the plan includes it does not break the page', async () => {
        const fixture = setup(active({ ...locked([]), auto_plan: undefined }));
        await flush();
        expect(textOf(fixture)).toContain('está disponible en el plan AI Business.');
      });

      it('a store that had it and changed plan sees it paused with its settings kept, and can go back', async () => {
        disclaimer.current.set({ ...DISCLAIMER, pending: true });
        const fixture = setup(active({ auto_threshold: 91, ...locked([]) }));
        await flush();
        const page = fixture.componentInstance;
        expect(page.autoActiveText()).toContain('En pausa: tu plan no la incluye');
        expect(textOf(fixture)).toContain('conservamos tus ajustes y vuelve cuando tu plan la incluya');
        expect(page.form.controls.auto_threshold.value).toBe(91);
        expect(page.disclaimerPending()).toBeFalse();
        expect(buttons(fixture)[0].disabled).toBeFalse();
      });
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

  it('«Finalizar la orden» viene apagada, se guarda sola aunque el asistente esté apagado y vuelve atrás si falla (QUI-1489)', async () => {
    const page = setup(settings()).componentInstance;
    await flush();
    expect(page.autoFinishCtrl.value).toBe(false);
    api.update.and.returnValue(of(settings({ auto_finish_orders: true })));
    await page.onAutoFinishToggle(true);
    expect(api.update).toHaveBeenCalledOnceWith({ auto_finish_orders: true });
    expect(page.autoFinishCtrl.value).toBe(true);
    api.update.and.returnValue(throwError(() => new Error('sin conexión')));
    await page.onAutoFinishToggle(false);
    expect(page.autoFinishCtrl.value).toBe(true);
    expect(toast.error).toHaveBeenCalled();
  });

  it('saving sends minutes for the after window and nothing of the mails (each one is saved on its own)', async () => {
    const fixture = setup(settings({ enabled: true }));
    await flush();
    const page = fixture.componentInstance;
    api.update.and.callFake((changes) => of(settings({ enabled: true, ...(changes as Partial<AssistantSettings>) })));

    page.form.patchValue({
      window_after_hours: 48,
      amount_tolerance_abs: 100,
    });
    page.form.markAsDirty();
    await page.save();

    expect(api.update).toHaveBeenCalledWith(
      jasmine.objectContaining({
        window_after_minutes: 2880,
        window_before_minutes: 10,
        pos_window_minutes: 15,
        amount_tolerance_abs: 100,
        auto_threshold: 80,
        auto_max_amount: 2_000_000,
      }),
    );

    const sent = api.update.calls.mostRecent().args[0];
    expect('authorized_forwarder_email' in sent).toBeFalse();
    expect('destination_bank_account_ids' in sent).toBeFalse();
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

  describe('notices on without an address (the environment receives no email)', () => {
    const on = (mailbox: AssistantSettings['mailbox']) => settings({ enabled: true, notices_email_enabled: true, mailbox });
    const emailToggle = (fixture: { nativeElement: HTMLElement }) =>
      fixture.nativeElement.querySelector('app-setting-toggle[label="Correo de avisos bancarios"]') as
        | (HTMLElement & { description?: string })
        | null;

    const mails = (fixture: { nativeElement: HTMLElement }) =>
      fixture.nativeElement.querySelector('app-notice-sources') as (HTMLElement & Record<string, unknown>) | null;

    it('the mails are told that nothing can arrive, and the notices can be turned off', async () => {
      const fixture = setup(on({ address: null, rotated_at: null }));
      await flush();
      fixture.detectChanges();

      expect(mails(fixture)?.['unavailable']).toBeTrue();
      expect(emailToggle(fixture)?.description).toContain('Puedes apagarlo');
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
      expect(mails(fixture)?.['unavailable']).toBeFalse();
    });

    it('with an address the mails receive and can be changed; a change in one reads the settings again', async () => {
      const fixture = setup(on(MAILBOX));
      await flush();
      fixture.detectChanges();

      expect(mails(fixture)?.['unavailable']).toBeFalse();
      expect(mails(fixture)?.['receiving']).toBeTrue();
      expect(mails(fixture)?.['canEdit']).toBeTrue();
      expect(emailToggle(fixture)?.description).toContain('avisos de transferencias');

      const page = fixture.componentInstance;
      page.form.controls.window_before_minutes.setValue(30);
      page.form.markAsDirty();
      api.settings.and.returnValue(of(on({ address: 'pagos-otra@in.vendix.com', rotated_at: null })));
      mails(fixture)?.dispatchEvent(new CustomEvent('changed'));
      await flush();
      expect(page.mailboxAddress()).toBe('pagos-otra@in.vendix.com');
      // What was being written in the general settings stays.
      expect(page.form.controls.window_before_minutes.value).toBe(30);
    });

    it('with the notices off the list is still there, without saying it is unavailable', async () => {
      const fixture = setup(settings({ enabled: true }));
      await flush();
      fixture.detectChanges();
      expect(mails(fixture)?.['receiving']).toBeFalse();
      expect(mails(fixture)?.['unavailable']).toBeFalse();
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

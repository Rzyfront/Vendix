import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import type { BankAccountOption } from '../../../../../../shared/components/payment-collector/payment-collector.model';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { BankConnectionStripComponent } from '../../components/bank-connection-strip/bank-connection-strip.component';
import { BankGuideImageComponent } from '../../components/bank-guide-image/bank-guide-image.component';
import { BankGuideProgress, BankGuideUpdate, GUIDE_STEP } from '../../interfaces/bank-guide.interface';
import { AssistantSettings, AssistantSettingsUpdate } from '../../interfaces/payment-assistant.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { BankGuidePageComponent } from './bank-guide-page.component';
import { GUIDE_BANKS, whatsappSteps } from './bank-guide-content';

const ADDRESS = 'pagos-abc@in.example';
const NOTICE_AT = '2026-12-27T14:00:00.000Z';

const settings = (over: Partial<AssistantSettings> = {}): AssistantSettings =>
  ({
    enabled: true,
    notices_email_enabled: true,
    authorized_forwarder_email: 'pagos@gmail.com',
    last_notice_at: null,
    destination_bank_account_ids: [3],
    destination_accounts: [{ id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '1234' }],
    mailbox: { address: ADDRESS, rotated_at: null },
    supported_banks: [
      { key: 'bancolombia', name: 'Bancolombia', status: 'active' },
      { key: 'davivienda', name: 'Davivienda', status: 'coming_soon' },
    ],
    ...over,
  }) as AssistantSettings;

describe('BankGuidePageComponent (QUI-1447)', () => {
  let api: jasmine.SpyObj<PaymentAssistantService>;
  let center: jasmine.SpyObj<PaymentCenterService>;
  let fixture: ComponentFixture<BankGuidePageComponent> | null = null;
  let router: Router;

  async function open(opts: { step?: number; settings?: Partial<AssistantSettings>; guide?: Partial<BankGuideProgress>; canEdit?: boolean; permissions?: string[]; correo?: number; editable?: BankAccountOption[] } = {}) {
    let current = settings(opts.settings);
    let guide: BankGuideProgress = {
      bank: 'bancolombia', step: null, mail_provider: 'gmail', alerts_ready: true, forwarding_confirmed: false, requested_banks: [],
      changed_at: null, accepted_at: null, bank_accepted_at: null, bank_accepted_id: null, refused: null, ...opts.guide,
    };
    api = jasmine.createSpyObj<PaymentAssistantService>('PaymentAssistantService', [
      'settings', 'update', 'bankGuide', 'updateBankGuide', 'bankGuideImages', 'gmailCode', 'testResult',
    ]);
    api.settings.and.callFake(() => of(current));
    api.update.and.callFake((c: AssistantSettingsUpdate) => of((current = { ...current, ...c } as AssistantSettings)));
    api.bankGuide.and.callFake(() => of(guide));
    api.updateBankGuide.and.callFake((c: BankGuideUpdate) => of((guide = { ...guide, ...c })));
    api.bankGuideImages.and.returnValue(of({}));
    api.gmailCode.and.returnValue(of({ available: false, code: null, link: null, expires_at: null }));
    api.testResult.and.returnValue(of({ state: 'waiting', since: '2026-12-27T13:59:00.000Z' }));
    center = jasmine.createSpyObj<PaymentCenterService>('PaymentCenterService', ['bankAccounts', 'createBankAccount', 'editableBankAccounts', 'updateBankAccount', 'notice']);
    center.bankAccounts.and.returnValue(of([{ id: 3, name: 'Principal', bank_name: 'Bancolombia', last4: '1234' }]));
    center.editableBankAccounts.and.returnValue(of(opts.editable ?? []));
    center.updateBankAccount.and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [BankGuidePageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: PaymentAssistantService, useValue: api },
        { provide: PaymentCenterService, useValue: center },
        { provide: AuthFacade, useValue: { hasPermission: (p: string) => opts.permissions?.includes(p) ?? opts.canEdit ?? true, isOwner: () => true, isAdmin: () => false } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota', vexEnabled: () => true } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$ ${v}` } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({ ...(opts.step && { paso: String(opts.step) }), ...(opts.correo && { correo: String(opts.correo) }) }) } },
        },
      ],
    });
    router = TestBed.inject(Router);
    fixture = TestBed.createComponent(BankGuidePageComponent);
    await settle();
    return fixture.componentInstance;
  }

  async function settle(): Promise<void> {
    fixture?.detectChanges();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve));
    fixture?.detectChanges();
  }
  const text = () => (fixture?.nativeElement as HTMLElement).textContent ?? '';

  // Destroying it stops the polling.
  afterEach(() => {
    fixture?.destroy();
    fixture = null;
  });

  it('opens every step with its instructions and images', async () => {
    const page = await open({ step: 1 });
    for (const step of page.steps) {
      page.goTo(step.id);
      await settle();
      expect(text()).toContain(step.title);
    }
    page.goTo(GUIDE_STEP.forwarding);
    await settle();
    expect(text()).toContain('Inhabilitar el reenvío');
    expect(text()).toContain(ADDRESS);
    expect(fixture?.nativeElement.querySelectorAll('app-bank-guide-image svg').length).toBe(6);
  });

  it('continues where the person left off', async () => {
    expect((await open({ guide: { step: 3 } })).step()).toBe(3);
  });

  it('the Gmail code appears by itself', async () => {
    const page = await open({ step: 4 });
    api.testResult.and.returnValue(of({ state: 'gmail_code', received_at: NOTICE_AT, since: NOTICE_AT }));
    api.gmailCode.and.returnValue(of({ available: true, code: '123456789', link: null, expires_at: null }));
    page.goTo(GUIDE_STEP.forwarding);
    await settle();
    await settle();
    expect(fixture?.nativeElement.querySelector('[data-testid="gmail-code"]').textContent).toContain('123456789');
  });

  it('shows the amount and the payer when the test arrives, and warns about an account not chosen', async () => {
    const page = await open({ step: 5, guide: { forwarding_confirmed: true, mail_provider: 'outlook' } });
    api.testResult.and.returnValue(
      of({
        state: 'notice', notice_id: 9, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: true,
        untrusted_reason: null, received_at: NOTICE_AT, since: NOTICE_AT,
      }),
    );
    center.notice.and.returnValue(
      of({ id: 9, status: 'unassigned', received_at: NOTICE_AT, amount: 1000, payer_name: 'PERSONA DE EJEMPLO', destination_account_last4: '9999' }),
    );
    page.goTo(GUIDE_STEP.test);
    await settle();
    await settle();
    expect(text()).toContain('$ 1000');
    expect(text()).toContain('PERSONA DE EJEMPLO');
    expect(text()).toContain('termina en 9999');
    expect(page.listening()).toBeFalse();
  });

  it('a mail forwarded by hand is explained and the test keeps waiting', async () => {
    const page = await open({ step: 5, guide: { mail_provider: 'outlook' } });
    api.testResult.and.returnValue(of({ state: 'discarded', reason: 'manual_forward', received_at: NOTICE_AT, since: NOTICE_AT }));
    page.goTo(GUIDE_STEP.test);
    await settle();
    expect(text()).toContain('reenviado a mano');
    expect(page.listening()).toBeTrue();
  });

  it('choosing an account keeps the ones the store already had', async () => {
    const page = await open({ step: 2 });
    await page.toggleAccount(8);
    expect(api.update).toHaveBeenCalledOnceWith({ destination_bank_account_ids: [3, 8] }, undefined);
  });

  it('creates an account and chooses it', async () => {
    const page = await open({ step: 2 });
    center.createBankAccount.and.returnValue(of({ id: 8, name: 'Bancolombia', bank_name: 'Bancolombia', account_number: '000-005678' }));
    page.accountForm.setValue({ name: '', account_number: '12', bre_b_key: '' });
    await page.createAccount();
    expect(center.createBankAccount).not.toHaveBeenCalled();
    page.accountForm.setValue({ name: '', account_number: '000-005678', bre_b_key: '' });
    await page.createAccount();
    expect(center.createBankAccount).toHaveBeenCalledOnceWith({ name: 'Bancolombia', bank_name: 'Bancolombia', account_number: '000-005678' });
    expect(api.update).toHaveBeenCalledOnceWith({ destination_bank_account_ids: [3, 8] }, undefined);
  });

  const closedAccount = {
    destination_bank_account_ids: [2],
    destination_accounts: [{ id: 2, name: 'Cuenta vieja', bank_name: 'Bancolombia', last4: '9876', available: false }],
  };
  const clickButton = (label: string) =>
    Array.from((fixture?.nativeElement as HTMLElement).querySelectorAll('button')).find((b) => b.textContent?.includes(label))?.click();

  it('a repeated number takes the holder and the key just written, instead of dropping them (QUI-1461)', async () => {
    const page = await open({ step: 2 });
    center.createBankAccount.and.returnValue(of({ id: 3, name: 'Principal', bank_name: 'Persona de Ejemplo', account_number: '000-001234' }));
    page.accountForm.setValue({ name: 'Tienda de Ejemplo', account_number: '000-001234', bre_b_key: ' @mitienda ' });
    await page.createAccount();
    expect(center.createBankAccount.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ bre_b_key: '@mitienda' }));
    expect(center.updateBankAccount).toHaveBeenCalledOnceWith(3, {
      name: 'Tienda de Ejemplo', bank_name: 'Bancolombia', bank_code: null, bre_b_key: '@mitienda',
    });
  });

  it('an unknown bank invites to choose it here, offers the old text as holder and corrects the same account', async () => {
    const editable = [{ id: 3, name: 'Principal', bank_name: 'Persona de Ejemplo', bank_code: null, account_number: '000-001234', bre_b_key: '@vieja' }];
    const page = await open({ step: 2, editable });
    expect(text()).toContain('Elige el banco');
    clickButton('Elige el banco');
    await settle();
    expect(page.editForm.getRawValue()).toEqual({ name: 'Principal', bre_b_key: '@vieja' });
    page.chooseAccountBank({ bank_name: 'Bancolombia', bank_code: null });
    await settle();
    expect(page.editForm.controls.name.value).toBe('Principal');
    clickButton('Pasarlo a Titular');
    await page.saveAccount();
    expect(center.updateBankAccount).toHaveBeenCalledOnceWith(3, { name: 'Persona de Ejemplo', bank_name: 'Bancolombia', bank_code: null });
    expect(center.createBankAccount).not.toHaveBeenCalled();
    expect(page.editing()).toBeNull();
  });

  it('a closed account does not block choosing another one, and does not count as chosen', async () => {
    const page = await open({ step: 2, settings: closedAccount });
    expect(fixture?.nativeElement.querySelector('[data-testid="closed-account"]').textContent).toContain('Cuenta vieja');
    expect(page.done()[GUIDE_STEP.account]).toBeFalse();
    expect(page.hasUsableAccount()).toBeFalse();
    clickButton('Principal');
    await settle();
    expect(api.update).toHaveBeenCalledOnceWith({ destination_bank_account_ids: [3] }, undefined);
    expect(page.hasUsableAccount()).toBeTrue();
  });

  it('a closed account can be removed, and does not block creating a new one', async () => {
    const page = await open({ step: 2, settings: closedAccount });
    center.createBankAccount.and.returnValue(of({ id: 8, name: 'Bancolombia', bank_name: 'Bancolombia', account_number: '000-005678' }));
    page.accountForm.setValue({ name: '', account_number: '000-005678', bre_b_key: '' });
    await page.createAccount();
    expect(api.update).toHaveBeenCalledOnceWith({ destination_bank_account_ids: [8] }, undefined);
    fixture?.destroy();
    TestBed.resetTestingModule();
    await open({ step: 2, settings: closedAccount });
    clickButton('Quitar');
    await settle();
    expect(api.update).toHaveBeenCalledOnceWith({ destination_bank_account_ids: [] }, undefined);
  });

  it('whoever cannot create accounts is told who can, without the form', async () => {
    const page = await open({ step: 2, permissions: ['store:payments:validate'] });
    page.accounts.set([]);
    await settle();
    expect(fixture?.nativeElement.querySelector('form')).toBeNull();
    expect(text()).not.toContain('Crea la primera aquí');
    expect(text()).toContain('Pídele que la cree');
    page.accountForm.setValue({ name: '', account_number: '000-005678', bre_b_key: '' });
    await page.createAccount();
    expect(center.createBankAccount).not.toHaveBeenCalled();
  });

  it('with the notices turned off, the Payments line does not show an old problem', async () => {
    const refused = { reason: 'forwarder_not_authorized', received_at: NOTICE_AT };
    const line = async (enabled: boolean) => {
      await open({ settings: { enabled }, guide: { refused } });
      const strip = TestBed.createComponent(BankConnectionStripComponent);
      strip.detectChanges();
      await settle();
      strip.detectChanges();
      const shown = (strip.nativeElement as HTMLElement).textContent ?? '';
      strip.destroy();
      fixture?.destroy();
      TestBed.resetTestingModule();
      return shown;
    };
    const off = await line(false);
    expect(off).toContain('Sin conectar');
    expect(off).not.toContain('desde otro correo');
    expect(off).not.toContain('Ver cómo arreglarlo');
    expect(await line(true)).toContain('desde otro correo');
  });

  it('without a chosen bank no account is created: the bank is asked first', async () => {
    const page = await open({ step: 2, guide: { bank: null }, settings: { destination_bank_account_ids: [], destination_accounts: [] } });
    page.accounts.set([]);
    await settle();
    expect(text()).toContain('Primero elige tu banco');
    expect(text()).not.toContain('Cuenta nueva de');
    expect(fixture?.nativeElement.querySelector('form')).toBeNull();
    page.accountForm.setValue({ name: '', account_number: '000-005678', bre_b_key: '' });
    await page.createAccount();
    expect(center.createBankAccount).not.toHaveBeenCalled();
    await page.chooseBank('bancolombia');
    await settle();
    expect(text()).toContain('Cuenta nueva de Bancolombia');
  });

  const refusedNotice = {
    state: 'notice' as const, notice_id: 9, bank: 'bancolombia', bank_name: 'Bancolombia', readable: true, trusted: false,
    untrusted_reason: 'forwarder_not_authorized', received_at: NOTICE_AT, since: NOTICE_AT,
  };

  it('a refused notice does not pass the test, and correcting the mail clears it', async () => {
    const page = await open({ step: 5, guide: { mail_provider: 'outlook', forwarding_confirmed: true } });
    api.testResult.and.returnValue(of(refusedNotice));
    page.goTo(GUIDE_STEP.test);
    await settle();
    expect(text()).toContain('desde otro correo');
    expect(fixture?.nativeElement.querySelector('[data-testid="test-notice"]')).toBeNull();
    expect(page.listening()).toBeTrue();
    expect(page.done()[GUIDE_STEP.forwarding]).toBeFalse();
    expect(page.done()[GUIDE_STEP.test]).toBeFalse();
    api.testResult.and.returnValue(of({ state: 'waiting', since: NOTICE_AT }));
    page.goTo(GUIDE_STEP.mail);
    page.emailCtrl.setValue('otro@gmail.com');
    await page.saveEmail();
    await settle();
    expect(api.updateBankGuide).toHaveBeenCalledWith({ mail_provider: 'outlook', forwarding_confirmed: false }, undefined);
    expect(page.problem()).toBeNull();
    page.goTo(GUIDE_STEP.test);
    await settle();
    expect(page.listening()).toBeTrue();
  });

  it('a notice of the bank already connected does not complete the new one', async () => {
    const page = await open({ step: 5, guide: { bank: 'nequi', mail_provider: 'outlook', alerts_ready: false, accepted_at: NOTICE_AT } });
    expect(page.done()[GUIDE_STEP.alerts]).toBeFalse();
    expect(page.done()[GUIDE_STEP.forwarding]).toBeFalse();
    api.testResult.and.returnValue(of({ ...refusedNotice, trusted: true, untrusted_reason: null }));
    page.goTo(GUIDE_STEP.test);
    await settle();
    expect(page.testNotice()).toBeNull();
    expect(page.listening()).toBeTrue();
  });

  const waiting = { state: 'waiting' as const, since: '2026-12-27T13:59:00.000Z' };
  const accepted = { ...refusedNotice, trusted: true, untrusted_reason: null };
  const notice = { id: 9, status: 'unassigned' as const, received_at: NOTICE_AT, amount: 1000, payer_name: 'PERSONA DE EJEMPLO' };

  /** The wait is over its time limit when the next check runs (the phone slept, or 10 minutes went by). */
  async function timeRunsOut(page: BankGuidePageComponent): Promise<void> {
    const session = page['session'];
    if (!session) throw new Error('not listening');
    session.startedAt = 0;
    await page['check'](session);
    await settle();
  }

  it('looks once more before saying nothing arrived', async () => {
    const page = await open({ step: 6 });
    api.testResult.and.returnValue(of(accepted));
    center.notice.and.returnValue(of(notice));
    await timeRunsOut(page);
    expect(text()).toContain('$ 1000');
    expect(text()).not.toContain('No llegó ningún aviso');
  });

  it('a failed last look does not say nothing arrived', async () => {
    const page = await open({ step: 6 });
    api.testResult.and.returnValue(throwError(() => new Error('offline')));
    await timeRunsOut(page);
    expect(page.listening()).toBeTrue();
  });

  it('waiting again continues the same wait: a notice that came meanwhile is shown', async () => {
    const page = await open({ step: 6 });
    await timeRunsOut(page);
    expect(text()).toContain('No llegó ningún aviso en 10 minutos');
    api.testResult.calls.reset();
    api.testResult.and.returnValue(of(accepted));
    center.notice.and.returnValue(of(notice));
    page.listenAgain();
    await settle();
    expect(api.testResult.calls.first().args).toEqual([waiting.since, undefined]);
    expect(text()).toContain('$ 1000');
    // Another test starts from now on.
    api.testResult.calls.reset();
    api.testResult.and.returnValue(of(waiting));
    page.listenAgain();
    await settle();
    expect(api.testResult.calls.first().args).toEqual([undefined, undefined]);
    expect(page.testNotice()).toBeNull();
  });

  it('coming back to the test shows the notice already accepted, and allows another test', async () => {
    const page = await open({ step: 5, guide: { accepted_at: NOTICE_AT, bank_accepted_at: NOTICE_AT, bank_accepted_id: 9 } });
    center.notice.and.returnValue(of(notice));
    page.goTo(GUIDE_STEP.test);
    await settle();
    await settle();
    expect(center.notice).toHaveBeenCalledOnceWith(9);
    expect(text()).toContain('$ 1000');
    expect(text()).toContain('Probar otra vez');
    expect(page.listening()).toBeFalse();
  });

  it('another mail that arrives right after does not hide the accepted notice', async () => {
    const page = await open({ step: 6 });
    center.notice.and.returnValue(of(notice));
    api.bankGuide.and.returnValue(of({ ...page.guide(), accepted_at: NOTICE_AT, bank_accepted_at: NOTICE_AT, bank_accepted_id: 9 }));
    api.testResult.and.returnValue(
      of({ state: 'discarded', reason: 'not_payment_notice', received_at: '2026-12-27T14:00:02.000Z', since: waiting.since }),
    );
    const session = page['session'];
    if (session) await page['check'](session);
    await settle();
    expect(text()).toContain('$ 1000');
    expect(page.listening()).toBeFalse();
  });

  it('reloading stays in the current step', async () => {
    const page = await open({ step: 1 });
    page.goTo(GUIDE_STEP.alerts);
    await settle();
    expect(router.url).toContain('paso=3');
  });

  it('warns before replacing the mail that works today', async () => {
    const page = await open({ step: 4, guide: { accepted_at: NOTICE_AT } });
    const warning = () => fixture?.nativeElement.querySelector('[data-testid="replaced-email"]');
    expect(warning()).toBeNull();
    page.emailCtrl.setValue('nequi@gmail.com');
    await settle();
    expect(warning()?.textContent).toContain('pagos@gmail.com');
    page.emailCtrl.setValue('Pagos@gmail.com');
    await settle();
    expect(warning()).toBeNull();
  });

  it('the steps are sent by WhatsApp only when they carry the address', async () => {
    const page = await open({ step: 3, settings: { mailbox: { address: null, rotated_at: null } } });
    expect(page.whatsappUrl()).toBeNull();
    page.settings.set(settings());
    expect(decodeURIComponent(page.whatsappUrl() ?? '')).toContain(ADDRESS);
  });

  it('who only reads cannot search for the Gmail code', async () => {
    const page = await open({ step: 5, canEdit: false });
    expect(text()).toContain('Todavía no llega el código');
    expect(text()).not.toContain('Buscar de nuevo');
    page.listenAgain();
    expect(page.listening()).toBeFalse();
    expect(api.testResult).not.toHaveBeenCalled();
  });

  it('the mail is saved once as the authorized one and turns the mailbox on', async () => {
    const page = await open({ step: 4, settings: { enabled: false, notices_email_enabled: false, authorized_forwarder_email: null } });
    page.emailCtrl.setValue('Pagos@Gmail.com');
    await page.saveEmail();
    expect(api.update).toHaveBeenCalledOnceWith({ enabled: true, notices_email_enabled: true, authorized_forwarder_email: 'pagos@gmail.com' }, undefined);
    expect(page.step()).toBe(GUIDE_STEP.forwarding);
  });

  describe('one of several mails (QUI-1467)', () => {
    const source = { id: 12, name: 'Correo 2' } as AssistantSettings['source'];

    it('reads, saves and listens only to that mail, and goes back to the list', async () => {
      const page = await open({ correo: 12, step: 4, settings: { source, authorized_forwarder_email: null } });
      expect(api.settings).toHaveBeenCalledWith(12);
      expect(api.bankGuide).toHaveBeenCalledWith(12);
      expect(page.backRoute).toBe('/admin/payments/assistant');
      page.emailCtrl.setValue('nequi@gmail.com');
      page.nameCtrl.setValue(' Correo de Nequi ');
      await page.saveEmail();
      expect(api.update).toHaveBeenCalledOnceWith(
        { enabled: true, notices_email_enabled: true, authorized_forwarder_email: 'nequi@gmail.com', source_name: 'Correo de Nequi' },
        12,
      );
      page.goTo(GUIDE_STEP.test);
      await settle();
      expect(api.testResult.calls.allArgs().every((args) => args[1] === 12)).toBeTrue();
      expect(page.listening()).toBeTrue();
    });

    it('a notice that went to another store still passes the test, without its figures', async () => {
      const page = await open({ correo: 12, step: 5, settings: { source }, guide: { mail_provider: 'outlook', forwarding_confirmed: true } });
      api.testResult.and.returnValue(of({ ...accepted, notice_id: null }));
      page.goTo(GUIDE_STEP.test);
      await settle();
      await settle();
      expect(center.notice).not.toHaveBeenCalled();
      expect(fixture?.nativeElement.querySelector('[data-testid="test-notice"]')?.textContent).toContain('Este correo funciona');
      expect(page.listening()).toBeFalse();
    });
  });

  it('with several mails, the Payments line says how many work and opens their list', async () => {
    await open({ settings: { sources: { total: 3, connected: 2 } } });
    const strip = TestBed.createComponent(BankConnectionStripComponent);
    strip.detectChanges();
    await settle();
    strip.detectChanges();
    const element = strip.nativeElement as HTMLElement;
    expect(element.textContent).toContain('2 de 3 correos conectados');
    expect(element.querySelector('[data-testid="bank-connect-link"]')?.getAttribute('href')).toBe('/admin/payments/assistant');
    strip.destroy();
  });

  it('who cannot validate payments only reads: nothing is saved or listened to', async () => {
    const page = await open({ step: 5, canEdit: false });
    page.goTo(GUIDE_STEP.test);
    await settle();
    expect(api.updateBankGuide).not.toHaveBeenCalled();
    expect(api.testResult).not.toHaveBeenCalled();
    expect(text()).toContain('Solo quien puede validar pagos');
  });

  it('shows the reason when it cannot open', async () => {
    const page = await open();
    api.settings.and.returnValue(throwError(() => new Error('x')));
    page.settings.set(null);
    await page.load();
    await settle();
    expect(text()).toContain('No pudimos abrir el paso a paso');
  });

  it('sends the whole mail steps by WhatsApp and asks Vex with the question written', async () => {
    const steps = whatsappSteps('gmail', GUIDE_BANKS['bancolombia'], ADDRESS);
    expect(steps).toContain(ADDRESS);
    expect(steps).toContain('notificacionesbancolombia.com');
    expect(steps).not.toContain('**');
    const page = await open({ step: 5 });
    const navigate = spyOn(router, 'navigate').and.resolveTo(true);
    page.askVex();
    expect(navigate.calls.mostRecent().args[1]?.state?.['vexDraft']).toContain('Bancolombia');
  });
});

describe('BankGuideImageComponent (QUI-1447)', () => {
  it('uses the uploaded image and falls back to the drawing when it does not load', () => {
    TestBed.configureTestingModule({ imports: [BankGuideImageComponent], providers: [provideZonelessChangeDetection()] });
    const fixture = TestBed.createComponent(BankGuideImageComponent);
    fixture.componentRef.setInput('slug', 'gmail-filter');
    fixture.componentRef.setInput('images', { 'gmail-filter': 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' });
    fixture.detectChanges();
    const img = fixture.nativeElement.querySelector('img') as HTMLImageElement;
    expect(img.alt).toContain('Gmail');
    expect(fixture.nativeElement.textContent + img.alt).not.toContain('Ilustración');
    img.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('svg')?.textContent).toContain('Crear filtro');
  });
});

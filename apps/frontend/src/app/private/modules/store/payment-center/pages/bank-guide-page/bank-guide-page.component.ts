import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription, firstValueFrom, timer } from 'rxjs';
import {
  AlertBannerComponent,
  BankPickerComponent,
  ButtonComponent,
  CardComponent,
  EmptyStateComponent,
  IconComponent,
  InputComponent,
  SpinnerComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../shared/components';
import type { BankChoice } from '../../../../../../shared/components';
import type { BankAccountOption } from '../../../../../../shared/components/payment-collector/payment-collector.model';
import { bankAccountChanges, withTypedData } from '../../../../../../shared/utils/bank-account-changes.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { needsBankChoice } from '@colombian-banks';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { BankGuideImageComponent } from '../../components/bank-guide-image/bank-guide-image.component';
import {
  BANK_GUIDE_SOURCE_PARAM,
  BANK_GUIDE_STEP_PARAM,
  BankGuideProgress,
  BankGuideUpdate,
  GUIDE_STEP,
  GUIDE_STEPS,
  MailProvider,
  acceptedNotice,
  connectionOverview,
  currentNotice,
  currentProblem,
  guessMailProvider,
  hasAccountOfBank,
  refusalProblem,
  usableAccountIds,
} from '../../interfaces/bank-guide.interface';
import {
  ASSISTANT_TEST_MAX_MS,
  ASSISTANT_TEST_POLL_MS,
  AssistantGmailCode,
  AssistantSettings,
  AssistantTestResult,
} from '../../interfaces/payment-assistant.interface';
import {
  BANK_ACCOUNT_CREATE_PERMISSIONS,
  BankNotice,
  PAYMENTS_VALIDATE_PERMISSION,
  StoreBankAccount,
} from '../../interfaces/payment-center.interface';
import { PaymentAssistantService } from '../../services/payment-assistant.service';
import { PaymentCenterService } from '../../services/payment-center.service';
import { GUIDE_BANKS, GuideBank, MAIL_GUIDES, boldParts, whatsappShareUrl, whatsappSteps } from './bank-guide-content';

const EMPTY_GUIDE: BankGuideProgress = {
  bank: null,
  step: null,
  mail_provider: null,
  alerts_ready: false,
  forwarding_confirmed: false,
  requested_banks: [],
  changed_at: null,
  accepted_at: null,
  bank_accepted_at: null,
  bank_accepted_id: null,
  refused: null,
};
/** The Gmail step is long: it listens for the code longer than a test. */
const GMAIL_LISTEN_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** One listening session of the mailbox (Gmail code or test). */
interface Listening {
  /** Where the wait began, and the next mail to look at (server clock). */
  from: string | undefined;
  since: string | undefined;
  /** First show the accepted notice of this bank that already arrived. */
  showAccepted: boolean;
  startedAt: number;
  maxMs: number;
  busy: boolean;
}

/**
 * QUI-1447 · «Conectar mi banco»: paso a paso para que los avisos del banco
 * lleguen a Vendix. El avance se guarda en el servidor, así que se puede salir
 * y seguir desde otro equipo. Reutiliza la configuración del asistente: no
 * tiene ajustes propios.
 */
@Component({
  selector: 'app-bank-guide-page',
  standalone: true,
  imports: [
    NgTemplateOutlet,
    ReactiveFormsModule,
    AlertBannerComponent,
    BankPickerComponent,
    BankGuideImageComponent,
    ButtonComponent,
    CardComponent,
    EmptyStateComponent,
    IconComponent,
    InputComponent,
    SpinnerComponent,
    StickyHeaderComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './bank-guide-page.component.html',
})
export class BankGuidePageComponent {
  private readonly api = inject(PaymentAssistantService);
  private readonly center = inject(PaymentCenterService);
  private readonly auth = inject(AuthFacade);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  readonly STEP = GUIDE_STEP;
  readonly steps = GUIDE_STEPS;
  readonly boldParts = boldParts;
  readonly mailProviders: ReadonlyArray<{ id: MailProvider; label: string }> = [
    { id: 'gmail', label: 'Gmail' },
    { id: 'outlook', label: 'Outlook' },
    { id: 'other', label: 'Otro' },
  ];

  /** Mail being connected (QUI-1467); without it the server uses the first one of the store. */
  readonly sourceId = Number(this.route.snapshot.queryParamMap.get(BANK_GUIDE_SOURCE_PARAM)) || undefined;
  /** One of several mails: the way back is their list. */
  readonly backRoute = this.sourceId ? '/admin/payments/assistant' : '/admin/payments/list';

  readonly loading = signal(true);
  readonly error = signal<string | null>(null);
  readonly saving = signal(false);
  readonly settings = signal<AssistantSettings | null>(null);
  readonly guide = signal<BankGuideProgress>(EMPTY_GUIDE);
  readonly images = signal<Record<string, string>>({});
  readonly accounts = signal<StoreBankAccount[]>([]);
  /** Accounts this person can correct, by id: the list of the guide hides the number and the key. */
  readonly editableAccounts = signal<ReadonlyMap<number, BankAccountOption>>(new Map());
  /** The account being corrected, with the bank as chosen so far. */
  readonly editing = signal<(BankAccountOption & { id: number }) | null>(null);
  readonly step = signal<number>(GUIDE_STEP.bank);

  readonly gmailCode = signal<AssistantGmailCode | null>(null);
  readonly latest = signal<AssistantTestResult | null>(null);
  readonly testNotice = signal<BankNotice | null>(null);
  readonly listening = signal(false);
  readonly addingAccount = signal(false);

  readonly canEdit = computed(() => this.auth.hasPermission(PAYMENTS_VALIDATE_PERMISSION));
  /** Validating payments does not include creating accounts: the server asks for another permission. */
  readonly canCreateAccount = computed(
    () => this.canEdit() && BANK_ACCOUNT_CREATE_PERMISSIONS.some((p) => this.auth.hasPermission(p)),
  );
  readonly canAskVex = computed(() => this.storeSettings.vexEnabled() && (this.auth.isOwner() || this.auth.isAdmin()));
  readonly address = computed(() => this.settings()?.mailbox.address ?? null);
  readonly current = computed(() => GUIDE_STEPS[this.step() - 1]);
  readonly bank = computed<GuideBank | null>(() => GUIDE_BANKS[this.guide().bank ?? ''] ?? null);
  /** `null` until a bank is chosen: an account is never created without its real bank. */
  readonly chosenBankName = computed(
    () => this.settings()?.supported_banks.find((b) => b.key === this.guide().bank)?.name ?? null,
  );
  readonly bankName = computed(() => this.chosenBankName() ?? 'tu banco');
  readonly activeBanks = computed(
    () => this.settings()?.supported_banks.filter((b) => b.status === 'active' && !!GUIDE_BANKS[b.key]) ?? [],
  );
  readonly comingBanks = computed(() => this.settings()?.supported_banks.filter((b) => b.status !== 'active') ?? []);
  /** Requested banks that are not in the list. */
  readonly otherRequested = computed(() => {
    const listed = (this.settings()?.supported_banks ?? []).map((b) => b.name);
    return this.guide().requested_banks.filter((name) => !listed.includes(name));
  });
  readonly overview = computed(() => {
    const s = this.settings();
    return s ? connectionOverview(s, this.guide(), this.latest()) : null;
  });
  readonly problem = computed(() => currentProblem(this.guide(), this.latest()));
  readonly refused = computed(() => !!refusalProblem(this.guide(), this.latest()));
  /** Latest accepted notice of the chosen bank. */
  readonly receivedAt = computed(() => {
    const s = this.settings();
    return s && this.mailOn() ? currentNotice(s, this.guide().bank_accepted_at) : null;
  });
  readonly provider = computed<MailProvider>(
    () => this.guide().mail_provider ?? guessMailProvider(this.settings()?.authorized_forwarder_email) ?? 'gmail',
  );
  readonly mailSteps = computed(() => MAIL_GUIDES[this.provider()]);
  readonly mailOn = computed(() => {
    const s = this.settings();
    return !!s?.enabled && s.notices_email_enabled && !!s.authorized_forwarder_email;
  });
  readonly selectedAccounts = computed(() => this.settings()?.destination_accounts ?? []);
  /** Chosen before and closed since: the list of accounts does not bring them. */
  readonly closedAccounts = computed(() => this.selectedAccounts().filter((a) => a.available === false));
  readonly hasUsableAccount = computed(() => {
    const s = this.settings();
    return !!s && usableAccountIds(s).length > 0;
  });
  /** The code (or Google link) only while it is valid. */
  readonly visibleCode = computed(() => {
    const code = this.gmailCode();
    if (!code?.available || (!code.code && !code.link)) return null;
    return code.expires_at && new Date(code.expires_at).getTime() <= Date.now() ? null : code;
  });
  /** The test notice reached an account that is not chosen: it would never match a payment. */
  readonly otherAccount = computed(() => {
    const last4 = this.testNotice()?.destination_account_last4;
    if (!last4) return null;
    return this.selectedAccounts().some((a) => a.last4?.replace(/\D/g, '').endsWith(last4)) ? null : last4;
  });
  readonly done = computed<Record<number, boolean>>(() => {
    const s = this.settings();
    const g = this.guide();
    const received = !!this.receivedAt();
    const account = !!s && hasAccountOfBank(s, g.bank);
    const working = received && !this.refused();
    return {
      [GUIDE_STEP.bank]: !!g.bank || received,
      [GUIDE_STEP.account]: account,
      [GUIDE_STEP.alerts]: g.alerts_ready || received,
      [GUIDE_STEP.mail]: this.mailOn(),
      [GUIDE_STEP.forwarding]: !this.refused() && (g.forwarding_confirmed || received),
      [GUIDE_STEP.test]: working,
      [GUIDE_STEP.done]: working && account,
    };
  });

  readonly accountForm = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(100)] }),
    account_number: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.maxLength(50), Validators.pattern(/^(?:\D*\d){4,}\D*$/)],
    }),
    bre_b_key: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(100)] }),
  });
  readonly editForm = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(100)] }),
    bre_b_key: new FormControl('', { nonNullable: true, validators: [Validators.maxLength(100)] }),
  });
  readonly emailCtrl = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, Validators.email, Validators.maxLength(254)],
  });
  private readonly typedEmail = toSignal(this.emailCtrl.valueChanges, { initialValue: '' });
  readonly nameCtrl = new FormControl('', { nonNullable: true, validators: [Validators.maxLength(80)] });
  /** The mail that works today, when another one is being written in its place. */
  readonly replacedEmail = computed(() => {
    const s = this.settings();
    const current = s?.authorized_forwarder_email;
    const typed = this.typedEmail().trim().toLowerCase();
    if (!s || !current || !this.mailOn() || !typed || typed === current.toLowerCase()) return null;
    return currentNotice(s, this.guide().accepted_at) ? current : null;
  });
  readonly otherBankCtrl = new FormControl('', { nonNullable: true, validators: [Validators.maxLength(60)] });

  private poll: Subscription | null = null;
  private session: Listening | null = null;
  /** A wait that ran out of time: «Esperar de nuevo» continues it, so what arrived meanwhile is not lost. */
  private timedOut: Pick<Listening, 'from' | 'since'> | null = null;
  private pendingSave: Promise<unknown> = Promise.resolve();

  constructor() {
    this.destroyRef.onDestroy(() => this.stopListening());
    // The Gmail step waits for the code and the test step for the notice: nobody has to press anything.
    effect(() => {
      const step = this.step();
      const ready = this.canEdit() && this.mailOn() && !!this.address();
      const gmail = this.provider() === 'gmail';
      untracked(() => {
        this.stopListening();
        this.timedOut = null;
        if (!ready) return;
        if (step === GUIDE_STEP.forwarding && gmail) {
          void this.refreshCode();
          this.listen(GMAIL_LISTEN_MS);
        } else if (step === GUIDE_STEP.test && !this.testNotice()) {
          this.listen(ASSISTANT_TEST_MAX_MS, { showAccepted: true });
        }
      });
    });
    void this.load();
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const [settings, guide] = await Promise.all([
        firstValueFrom(this.api.settings(this.sourceId)),
        firstValueFrom(this.api.bankGuide(this.sourceId)),
      ]);
      this.settings.set(settings);
      this.guide.set(guide);
      this.emailCtrl.setValue(settings.authorized_forwarder_email ?? '');
      this.nameCtrl.setValue(settings.source?.name ?? '');
      this.step.set(this.firstStep(settings, guide));
      void this.loadAccounts();
      void this.loadImages();
      if (this.canEdit() && this.mailOn()) void this.loadLatest();
    } catch (error) {
      this.error.set(extractApiErrorMessage(error) || 'No pudimos abrir el paso a paso.');
    } finally {
      this.loading.set(false);
    }
  }

  /** The step of the link, where the person left off, or what is missing. */
  private firstStep(settings: AssistantSettings, guide: BankGuideProgress): number {
    const asked = Number(this.route.snapshot.queryParamMap.get(BANK_GUIDE_STEP_PARAM));
    if (Number.isInteger(asked) && asked >= 1 && asked <= GUIDE_STEPS.length) return asked;
    return guide.step ?? connectionOverview(settings, guide).step;
  }

  // ---------- navigation ----------

  goTo(step: number): void {
    if (step < 1 || step > GUIDE_STEPS.length) return;
    this.step.set(step);
    window.scrollTo?.({ top: 0 });
    // Reloading the page stays in this step.
    void this.router.navigate([], {
      queryParams: { [BANK_GUIDE_STEP_PARAM]: step },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    if (this.canEdit()) void this.saveGuide({ step });
  }

  /** Saves in order, so a late answer never overwrites a newer one. */
  private saveGuide(changes: BankGuideUpdate): Promise<boolean> {
    const save = this.pendingSave.then(async () => {
      try {
        this.guide.set(await firstValueFrom(this.api.updateBankGuide(changes, this.sourceId)));
        return true;
      } catch (error) {
        this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar tu avance.');
        return false;
      }
    });
    this.pendingSave = save;
    return save;
  }

  /** Reads again what the received notices say, after any save in progress. */
  private refreshGuide(): Promise<unknown> {
    this.pendingSave = this.pendingSave.then(async () => {
      try {
        this.guide.set(await firstValueFrom(this.api.bankGuide(this.sourceId)));
      } catch {
        // The next save or visit brings it.
      }
    });
    return this.pendingSave;
  }

  private async advance(changes: BankGuideUpdate, step: number): Promise<void> {
    if (!this.canEdit() || this.saving()) return;
    this.saving.set(true);
    const saved = await this.saveGuide(changes);
    this.saving.set(false);
    if (saved) this.goTo(step);
  }

  // ---------- 1 · bank ----------

  chooseBank(key: string): Promise<void> {
    if (key !== this.guide().bank) this.forgetTest();
    return this.advance({ bank: key }, GUIDE_STEP.account);
  }

  requestBank(name: string): void {
    const asked = this.guide().requested_banks;
    if (!this.canEdit() || !name.trim() || asked.includes(name.trim())) return;
    void this.saveGuide({ requested_banks: [...asked, name.trim()].slice(-10) });
  }

  requestOtherBank(): void {
    if (this.otherBankCtrl.invalid) return;
    this.requestBank(this.otherBankCtrl.value);
    this.otherBankCtrl.reset('');
  }

  // ---------- 2 · account ----------

  isChosen(id: number): boolean {
    return !!this.settings()?.destination_bank_account_ids.includes(id);
  }

  /** Adds or removes one account; the others stay, except the closed ones: the server no longer admits them. */
  async toggleAccount(id: number): Promise<void> {
    const s = this.settings();
    if (!s) return;
    const others = usableAccountIds(s).filter((other) => other !== id);
    await this.saveSettings({ destination_bank_account_ids: this.isChosen(id) ? others : [...others, id] });
  }

  async createAccount(): Promise<void> {
    this.accountForm.markAllAsTouched();
    const bank = this.chosenBankName();
    if (!bank || !this.canCreateAccount() || this.saving() || this.accountForm.invalid) return;
    const { name, account_number, bre_b_key } = this.accountForm.getRawValue();
    const key = bre_b_key.trim();
    this.saving.set(true);
    let id: number;
    try {
      const created = await firstValueFrom(
        this.center.createBankAccount({
          name: name.trim() || bank,
          bank_name: bank,
          account_number: account_number.trim(),
          ...(key && { bre_b_key: key }),
        }),
      );
      id = created.id;
      await this.correctExisting(created, { name, bank_name: bank, bank_code: null, bre_b_key: key });
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo crear la cuenta.');
      return;
    } finally {
      this.saving.set(false);
    }
    await this.loadAccounts();
    if (!this.isChosen(id)) await this.toggleAccount(id);
    this.accountForm.reset({ name: '', account_number: '', bre_b_key: '' });
    this.addingAccount.set(false);
  }

  /** The number was already saved: that same account takes what was just written. */
  private async correctExisting(existing: BankAccountOption & { id: number }, typed: BankAccountOption): Promise<void> {
    const changes = bankAccountChanges(existing, withTypedData(existing, typed));
    if (!Object.keys(changes).length) return;
    try {
      await firstValueFrom(this.center.updateBankAccount(existing.id, changes));
    } catch (error) {
      if (parseApiError(error).errorCode !== 'BANK_ACCOUNT_ORG_MANAGED') throw error;
      this.toast.warning('Esa cuenta ya existía y la administra tu organización: quedó con los datos que tenía.');
    }
  }

  /** Only for who can correct it; the others see what is written. */
  needsBankChoice(id: number): boolean {
    const account = this.editableAccounts().get(id);
    return !!account && needsBankChoice(account);
  }

  /** What the bank says today, when it is not recognized: it may be the holder. */
  unknownBank(id: number): string | null {
    return this.needsBankChoice(id) ? (this.editableAccounts().get(id)?.bank_name ?? null) : null;
  }

  editAccount(id: number): void {
    const account = this.editableAccounts().get(id);
    if (!account) return;
    this.editing.set({ ...account, id });
    this.editForm.reset({ name: account.name ?? '', bre_b_key: account.bre_b_key ?? '' });
  }

  chooseAccountBank(choice: BankChoice): void {
    this.editing.update((account) => account && { ...account, ...choice });
  }

  async saveAccount(): Promise<void> {
    const account = this.editing();
    const saved = account && this.editableAccounts().get(account.id);
    if (!account || !saved || this.saving() || this.editForm.invalid) return;
    if (!account.bank_name?.trim()) {
      this.toast.error('Elige el banco de la cuenta.');
      return;
    }
    const changes = bankAccountChanges(saved, { ...account, ...this.editForm.getRawValue() });
    if (Object.keys(changes).length) {
      this.saving.set(true);
      try {
        await firstValueFrom(this.center.updateBankAccount(account.id, changes));
        // The chosen accounts carry their bank: the steps are read again with it.
        this.settings.set(await firstValueFrom(this.api.settings(this.sourceId)));
      } catch (error) {
        this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar la cuenta.');
        return;
      } finally {
        this.saving.set(false);
      }
      await this.loadAccounts();
    }
    this.editing.set(null);
  }

  // ---------- 3 · alerts ----------

  confirmAlerts(): Promise<void> {
    return this.advance({ alerts_ready: true }, GUIDE_STEP.mail);
  }

  // ---------- 4 · mail ----------

  onEmailInput(): void {
    const guess = guessMailProvider(this.emailCtrl.value);
    if (guess && guess !== this.guide().mail_provider) this.chooseProvider(guess);
  }

  chooseProvider(provider: MailProvider): void {
    if (!this.canEdit()) return;
    this.guide.update((g) => ({ ...g, mail_provider: provider }));
    void this.saveGuide({ mail_provider: provider });
  }

  async saveEmail(): Promise<void> {
    this.emailCtrl.markAsTouched();
    if (this.emailCtrl.invalid || this.nameCtrl.invalid) return;
    const name = this.nameCtrl.value.trim();
    const renamed = !!name && !!this.settings()?.source && name !== this.settings()?.source?.name;
    const email = this.emailCtrl.value.trim().toLowerCase();
    const changed = email !== (this.settings()?.authorized_forwarder_email ?? '').toLowerCase();
    const saved = await this.saveSettings({
      enabled: true,
      notices_email_enabled: true,
      authorized_forwarder_email: email,
      ...(renamed && { source_name: name }),
    });
    if (!saved) return;
    // What arrived through the previous mail says nothing about the new one.
    if (changed) {
      this.forgetTest();
      this.gmailCode.set(null);
    }
    await this.advance(
      { mail_provider: this.provider(), ...(changed ? { forwarding_confirmed: false } : {}) },
      GUIDE_STEP.forwarding,
    );
  }

  // ---------- 5 · forwarding ----------

  confirmForwarding(): Promise<void> {
    // A test that already passed stays; an old refusal does not.
    if (!this.testNotice()) this.latest.set(null);
    return this.advance({ forwarding_confirmed: true }, GUIDE_STEP.test);
  }

  private forgetTest(): void {
    this.latest.set(null);
    this.testNotice.set(null);
  }

  async copy(value: string | null, message: string): Promise<void> {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      this.toast.success(message);
    } catch {
      this.toast.error('No se pudo copiar. Selecciona el texto y cópialo a mano.');
    }
  }

  readonly whatsappUrl = computed(() => {
    const bank = this.bank();
    const address = this.address();
    // Without the address whoever receives the steps cannot finish them.
    return bank && address ? whatsappShareUrl(whatsappSteps(this.provider(), bank, address)) : null;
  });

  askVex(): void {
    const state = this.overview()?.label ?? '';
    void this.router.navigate(['/admin/vex'], {
      state: {
        vexDraft: `Estoy conectando los avisos de ${this.bankName()} en Pagos y necesito ayuda con el paso ${this.step()}: ${this.current().title} Estado: ${state}.`,
      },
    });
  }

  private async refreshCode(): Promise<void> {
    try {
      this.gmailCode.set(await firstValueFrom(this.api.gmailCode(this.sourceId)));
    } catch {
      // The next mail or «Buscar de nuevo» tries again.
    }
  }

  // ---------- listening to the mailbox (steps 5 and 6) ----------

  /** «Buscar de nuevo» after the time ran out (it continues that wait), or another test from now on. */
  listenAgain(): void {
    if (!this.canEdit()) return;
    const continued = this.testNotice() ? {} : (this.timedOut ?? {});
    this.testNotice.set(null);
    if (this.step() === GUIDE_STEP.forwarding) void this.refreshCode();
    this.listen(this.step() === GUIDE_STEP.forwarding ? GMAIL_LISTEN_MS : ASSISTANT_TEST_MAX_MS, continued);
  }

  private listen(maxMs: number, options: Partial<Pick<Listening, 'from' | 'since' | 'showAccepted'>> = {}): void {
    this.stopListening();
    this.timedOut = null;
    const session: Listening = {
      from: undefined, since: undefined, showAccepted: false, ...options, startedAt: Date.now(), maxMs, busy: false,
    };
    this.session = session;
    this.listening.set(true);
    this.poll = timer(0, ASSISTANT_TEST_POLL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => void this.check(session));
  }

  private stopListening(): void {
    this.poll?.unsubscribe();
    this.poll = null;
    this.session = null;
    this.listening.set(false);
  }

  private async check(session: Listening): Promise<void> {
    if (session.busy || session !== this.session) return;
    // The phone may have slept past the limit: it always looks once more before saying nothing arrived.
    const last = Date.now() - session.startedAt >= session.maxMs;
    session.busy = true;
    try {
      if (session.showAccepted) {
        await this.pendingSave;
        if (session !== this.session) return;
        session.showAccepted = false;
        const { bank_accepted_id, bank_accepted_at } = this.guide();
        if (bank_accepted_id && this.receivedAt() && !this.refused()) {
          await this.showNotice(session, bank_accepted_id, bank_accepted_at);
          return;
        }
      }
      const result = await firstValueFrom(this.api.testResult(session.since, this.sourceId));
      if (session !== this.session) return;
      session.since ??= result.since;
      session.from ??= result.since;
      await this.onMail(session, result);
      if (last && session === this.session) {
        this.stopListening();
        this.timedOut = { from: session.from, since: session.since };
      }
    } catch {
      // A network blip does not end the wait; the next check tries again.
    } finally {
      session.busy = false;
    }
  }

  private async onMail(session: Listening, result: AssistantTestResult): Promise<void> {
    if (result.state === 'waiting' || result.state === 'disabled') return;
    // Keep listening from the next mail on: a refused one does not end the test.
    session.since = new Date(new Date(result.received_at).getTime() + 1).toISOString();
    if (result.state === 'gmail_code' || this.step() === GUIDE_STEP.forwarding) await this.refreshCode();
    if (session !== this.session) return;
    if (result.state !== 'gmail_code') this.latest.set(result);
    if (result.state === 'notice' && !acceptedNotice(result)) this.testNotice.set(null);
    await this.refreshGuide();
    if (session !== this.session) return;
    if (result.state === 'notice' && this.passesTest(result)) {
      await this.showNotice(session, result.notice_id, result.received_at);
      return;
    }
    // Only the newest mail is returned: another one may hide the notice that came just before it.
    const { bank_accepted_id, bank_accepted_at, refused } = this.guide();
    if (!bank_accepted_id || !bank_accepted_at || !session.from || refused) return;
    if (new Date(bank_accepted_at).getTime() >= new Date(session.from).getTime()) {
      await this.showNotice(session, bank_accepted_id, bank_accepted_at);
    }
  }

  /** Accepted and from the bank being connected: another one already connected proves nothing. */
  private passesTest(result: Extract<AssistantTestResult, { state: 'notice' }>): boolean {
    const bank = this.guide().bank;
    return acceptedNotice(result) && (!bank || !result.bank || result.bank === bank);
  }

  /** Without `id` the notice went to another store, or waits for its own: only that it arrived is known. */
  private async showNotice(session: Listening, id: number | null, receivedAt: string | null): Promise<void> {
    const arrived: BankNotice = { id: id ?? 0, status: 'unassigned', received_at: receivedAt };
    const notice = id ? await firstValueFrom(this.center.notice(id)).catch(() => arrived) : arrived;
    if (session !== this.session) return;
    this.testNotice.set(notice);
    if (this.step() === GUIDE_STEP.test) this.stopListening();
  }

  // ---------- helpers ----------

  money(value: number | null | undefined): string {
    return value == null ? 'Valor sin leer' : this.currency.format(value);
  }

  formatDate(value: string | null | undefined): string {
    return value ? formatPanelDateTime(value, this.storeSettings.timezone()) : '';
  }

  private async saveSettings(changes: Parameters<PaymentAssistantService['update']>[0]): Promise<boolean> {
    if (!this.canEdit() || this.saving()) return false;
    this.saving.set(true);
    try {
      this.settings.set(await firstValueFrom(this.api.update(changes, this.sourceId)));
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo guardar.');
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  private async loadAccounts(): Promise<void> {
    try {
      this.accounts.set(await firstValueFrom(this.center.bankAccounts()));
    } catch {
      this.toast.error('No pudimos cargar tus cuentas. Vuelve a abrir esta pantalla.');
    }
    if (!this.canCreateAccount()) return;
    try {
      const editable = await firstValueFrom(this.center.editableBankAccounts());
      this.editableAccounts.set(new Map(editable.flatMap((a) => (a.id ? [[a.id, a] as const] : []))));
    } catch {
      // Without them the accounts can still be chosen; they are corrected in the settings.
    }
  }

  private async loadImages(): Promise<void> {
    try {
      this.images.set(await firstValueFrom(this.api.bankGuideImages()));
    } catch {
      // Without uploaded images the built-in illustrations are used.
    }
  }

  /** Latest mail of the last day, to explain a refused one as soon as the screen opens. */
  private async loadLatest(): Promise<void> {
    try {
      const result = await firstValueFrom(this.api.testResult(new Date(Date.now() - DAY_MS).toISOString(), this.sourceId));
      this.latest.update((seen) => seen ?? result);
    } catch {
      // Only an extra explanation: the guide works without it.
    }
  }
}

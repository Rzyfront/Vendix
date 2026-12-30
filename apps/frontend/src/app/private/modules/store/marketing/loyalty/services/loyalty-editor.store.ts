import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, Validators } from '@angular/forms';
import { Observable, catchError, debounceTime, firstValueFrom, map, of, startWith, switchMap } from 'rxjs';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import {
  LoyaltyService,
  type LoyaltyDesign,
  type LoyaltyEarnMode,
  type LoyaltyEquivalents,
  type LoyaltyNamed,
  type LoyaltyOption,
  type LoyaltyOverview,
  type LoyaltyProgram,
  type LoyaltyRewardType,
  type LoyaltyRules,
  type LoyaltySettings,
} from './loyalty.service';
import {
  MIN_CONTRAST,
  cleanRules,
  contrast,
  invalidRule,
  missingRule,
  rewardsLeft,
  sameDesign,
  sameRules,
} from '../utils/loyalty-card.util';

const text = (value = '') => new FormControl(value, { nonNullable: true });
const amount = () => new FormControl<number | null>(null);
const whole = (value: number) => new FormControl(value, { nonNullable: true });

/** An empty or zero amount is «not set». Number inputs hand over text. */
const positive = (value: number | string | null | undefined): number | null => Number(value) || null;

/** What earns a stamp. */
export type LoyaltyItemKind = 'products' | 'categories';

/** Which store still has to choose its own products, and for what. */
export interface EquivalentsRequest {
  store_id: number;
  name: string;
  rules: LoyaltyRules;
}

/** The loyalty card being edited: what the server has, what is on screen and what to do with it. */
@Injectable()
export class LoyaltyEditorStore {
  private readonly api = inject(LoyaltyService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);

  readonly overview = signal<LoyaltyOverview | null>(null);
  readonly settings = signal<LoyaltySettings | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);

  readonly canManage = computed(() => this.auth.hasPermission('store:loyalty:manage'));
  readonly program = computed(() => this.overview()?.program ?? null);
  readonly store = computed(() => this.overview()?.store ?? null);
  /** A store that shares someone else's card sees it, but only its creator changes it. */
  readonly editable = computed(() => this.canManage() && (this.program()?.is_owner ?? true));
  readonly isDraft = computed(() => (this.program()?.status ?? 'draft') === 'draft');

  /** Cards of a card that ended and was replaced: just now, or before opening the screen. */
  readonly hasPastCards = computed(() => {
    const overview = this.overview();
    return !!overview && (overview.has_past_cards || (!!overview.previous && !this.isDraft()));
  });

  readonly form = new FormGroup({
    name: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(80)] }),
    card_title: text(),
    bg_color: text('#1F2937'),
    fg_color: text('#FFFFFF'),
    accent_color: text('#FFFFFF'),
    icon: text('star'),
    earn_mode: new FormControl<LoyaltyEarnMode>('purchase', { nonNullable: true }),
    min_purchase: amount(),
    amount_per_stamp: amount(),
    max_stamps_per_sale: whole(1),
    stamps_required: whole(8),
    welcome_stamps: whole(1),
    cooldown_minutes: whole(240),
    /** 0: it never expires. */
    inactivity_months: whole(0),
    reward_type: new FormControl<LoyaltyRewardType>('product', { nonNullable: true }),
    reward_product_id: amount(),
    reward_variant_id: amount(),
    reward_value: amount(),
    reward_max_discount: amount(),
    claim_days: whole(30),
    on_complete: new FormControl<LoyaltyRules['on_complete']>('restart', { nonNullable: true }),
    terms_text: text(),
    earn_product_ids: new FormControl<number[]>([], { nonNullable: true }),
    earn_category_ids: new FormControl<number[]>([], { nonNullable: true }),
  });
  private readonly value = toSignal(
    this.form.valueChanges.pipe(
      startWith(null),
      map(() => this.form.getRawValue()),
    ),
    { initialValue: this.form.getRawValue() },
  );

  readonly design = computed<LoyaltyDesign>(() => {
    const { name, card_title, bg_color, fg_color, accent_color, icon } = this.value();
    return { name: name.trim(), card_title: card_title.trim() || null, bg_color, fg_color, accent_color, icon };
  });

  readonly rules = computed<LoyaltyRules>(
    () => {
      const value = this.value();
      return cleanRules({
        ...value,
        min_purchase: Number(value.min_purchase) || 0,
        amount_per_stamp: positive(value.amount_per_stamp),
        max_stamps_per_sale: Number(value.max_stamps_per_sale),
        stamps_required: Number(value.stamps_required),
        welcome_stamps: Number(value.welcome_stamps),
        cooldown_minutes: Number(value.cooldown_minutes),
        inactivity_months: positive(value.inactivity_months),
        reward_product_id: positive(value.reward_product_id),
        reward_variant_id: positive(value.reward_variant_id),
        reward_value: positive(value.reward_value),
        reward_max_discount: positive(value.reward_max_discount),
        claim_days: Number(value.claim_days),
      });
    },
    // Changing a color does not ask for the cost again.
    { equal: (a, b) => sameRules(a, b) },
  );

  /** Name of the chosen product, with its variant: the preview shows it before saving. */
  readonly rewardName = signal<string | null>(null);
  /** Names seen while searching: they outlive the selector, which goes away with its tab or mode. */
  private readonly found = signal<Record<LoyaltyItemKind, LoyaltyNamed[]>>({ products: [], categories: [] });
  readonly rewardLabel = computed(() => {
    const { reward_type, reward_value, reward_max_discount } = this.rules();
    const value = reward_value ?? 0;
    switch (reward_type) {
      case 'product':
        return `${this.rewardName() ?? 'Un producto'} gratis`;
      case 'percent':
        return `${value} % de descuento${reward_max_discount ? `, hasta ${this.money(reward_max_discount)}` : ''}`;
      case 'fixed':
        return `${this.money(value)} de descuento`;
      case 'store_credit':
        return `${this.money(value)} de saldo a favor`;
    }
  });

  private readonly saved = computed(() => this.program() ?? this.overview()?.example ?? null);
  readonly rulesChanged = computed(() => {
    const saved = this.saved();
    return saved != null && !sameRules(saved.rules, this.rules());
  });
  private readonly designChanged = computed(() => {
    const saved = this.saved();
    return saved != null && !sameDesign(saved.design, this.design());
  });
  readonly dirty = computed(() => this.rulesChanged() || this.designChanged());

  readonly textReads = computed(() => contrast(this.design().fg_color, this.design().bg_color) >= MIN_CONTRAST);
  readonly stampsRead = computed(
    () => contrast(this.design().accent_color, this.design().bg_color) >= MIN_CONTRAST,
  );

  /** Why it cannot be saved. */
  readonly problem = computed<string | null>(() => {
    if (!this.design().name) return 'Escribe un nombre para la tarjeta.';
    if (!this.textReads() || !this.stampsRead()) return 'Cambia los colores que no se leen bien.';
    return this.isDraft() ? invalidRule(this.rules()) : missingRule(this.rules());
  });
  /** Why it cannot be activated. */
  readonly pending = computed(() => this.problem() ?? missingRule(this.rules()));

  /** `undefined`: still being calculated. */
  readonly estimate = toSignal(
    toObservable(computed(() => (this.overview() && this.editable() ? this.rules() : null))).pipe(
      switchMap((rules) =>
        !rules || missingRule(rules)
          ? of(null)
          : of(rules).pipe(
              debounceTime(400),
              switchMap(() => this.api.estimate(rules)),
              catchError(() => of(null)),
              startWith(undefined),
            ),
      ),
    ),
    { initialValue: null },
  );
  readonly estimateText = computed(() => {
    const estimate = this.estimate();
    if (!estimate) return null;
    const cost = `Cada premio cuesta unos ${this.money(estimate.reward_cost)}`;
    if (!estimate.sales_per_reward) return `${cost}.`;
    const percent = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 1 }).format(estimate.percent ?? 0);
    return `${cost} por cada ${this.money(estimate.sales_per_reward)} vendidos (${percent} %).`;
  });
  readonly estimateNote = computed(() => {
    const estimate = this.estimate();
    if (!estimate) return null;
    const notes = [
      estimate.cost_basis === 'price' ? 'Ese producto no tiene costo registrado: se usó su precio de venta.' : null,
      estimate.sales_basis === 'minimum' ? 'Todavía no hay ventas para calcularlo: se usó la compra mínima.' : null,
    ].filter(Boolean);
    return notes.length ? notes.join(' ') : null;
  });

  /** The dialog that asks a store for its products; the answer resumes the save. */
  readonly equivalentsRequest = signal<EquivalentsRequest | null>(null);
  private answerEquivalents: ((answer: LoyaltyEquivalents | null) => void) | null = null;

  constructor() {
    // «20 %» must not turn into «$20». `value` still has the type from before; when what is
    // saved is put back, the amounts are filled after the type.
    this.form.controls.reward_type.valueChanges
      .pipe(takeUntilDestroyed())
      .subscribe((type) => {
        if (type === this.value().reward_type) return;
        this.form.patchValue({ reward_value: null, reward_max_discount: null }, { emitEvent: false });
      });
  }

  money(value: number): string {
    return this.currency.format(value);
  }

  remember(kind: LoyaltyItemKind, rows: LoyaltyNamed[]): void {
    this.found.update((found) => ({ ...found, [kind]: [...found[kind], ...rows] }));
  }

  /** Only of what is asked for: another store's products are not to be offered here. */
  namesOf(kind: LoyaltyItemKind, ids: number[]): LoyaltyNamed[] {
    const program = this.program();
    const saved = kind === 'products' ? program?.earn_products : program?.earn_categories;
    const names = new Map([...(saved ?? []), ...this.found()[kind]].map(({ id, name }) => [id, name]));
    return ids.flatMap((id) => {
      const name = names.get(id);
      return name ? [{ id, name }] : [];
    });
  }

  // ── Read ───────────────────────────────────────────────────────────────────

  load(): void {
    this.error.set('');
    const failed = (error: unknown) => this.error.set(parseApiError(error).userMessage);
    this.api
      .overview()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (overview) => {
          this.overview.set(overview);
          this.fill();
        },
        error: failed,
      });
    this.api
      .settings()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (settings) => this.settings.set(settings), error: failed });
  }

  /** Puts back what is saved. */
  fill(): void {
    const saved = this.saved();
    if (!saved) return;
    const { design, rules } = saved;
    const product = this.program()?.reward_product;
    this.rewardName.set(
      product ? [product.name, product.variant_name].filter(Boolean).join(' · ') : null,
    );
    this.form.reset({
      ...design,
      card_title: design.card_title ?? '',
      ...rules,
      inactivity_months: rules.inactivity_months ?? 0,
      terms_text: rules.terms_text ?? '',
    });
  }

  // ── Save and activate ──────────────────────────────────────────────────────

  async save(): Promise<boolean> {
    if (this.busy() || !this.editable()) return false;
    const problem = this.problem();
    if (problem) {
      this.toast.warning(problem);
      return false;
    }
    if (!this.isDraft() && this.rulesChanged() && !(await this.confirmNewRules())) return false;
    const program = await this.run(() => this.store$());
    if (!program) return false;
    this.adopt(program, true);
    this.toast.success(this.isDraft() ? 'Borrador guardado' : 'Cambios guardados');
    return true;
  }

  /** Saves what is on screen and turns the card on. */
  async activate(accept_brand: boolean): Promise<boolean> {
    if (this.busy() || this.pending()) return false;
    const saved =
      !this.program() || this.dirty() ? await this.run(() => this.store$()) : this.program();
    if (!saved) return false;
    this.adopt(saved, true);
    const program = await this.run(() => firstValueFrom(this.api.activate(saved.id, accept_brand)));
    if (!program) return false;
    this.adopt(program);
    this.settings.update((settings) => settings && { ...settings, enabled: true });
    this.toast.success('Tu tarjeta de fidelidad está activa');
    return true;
  }

  /** Resumes a pause. An announced end date stays. */
  resume(): Promise<boolean> {
    return this.change((id) => this.api.activate(id, true), 'Tu tarjeta de fidelidad está activa');
  }

  async pause(): Promise<void> {
    const accepted = await this.dialog.confirm({
      title: 'Pausar la tarjeta',
      message:
        'Las compras no sumarán sellos hasta que la reanudes. Los sellos y los premios ya ganados se conservan.',
      confirmText: 'Pausar',
      cancelText: 'Cancelar',
    });
    if (accepted) await this.change((id) => this.api.pause(id), 'Tarjeta en pausa');
  }

  end(day: string): Promise<boolean> {
    return this.change((id) => this.api.end(id, day), 'Fecha de fin guardada');
  }

  /** Takes back an end date that has not arrived. */
  clearEnd(): Promise<boolean> {
    return this.change((id) => this.api.clearEnd(id), 'Fecha de fin quitada');
  }

  // ── Stores ─────────────────────────────────────────────────────────────────

  share(equivalents: LoyaltyEquivalents): Promise<boolean> {
    return this.change((id) => this.api.share(id, equivalents), 'Tienda guardada');
  }

  /** Unlike new rules, the products of a store also change for the cards already started. */
  confirmNewProducts(name: string, new_reward: boolean): Promise<boolean> {
    const rewards = new_reward ? (this.program()?.counts.live_rewards ?? 0) : 0;
    const won = rewards
      ? ` ${rewardsLeft(rewards)}: quien ganó el premio de hoy también recibirá allá el producto nuevo.`
      : '';
    return this.dialog.confirm({
      title: `Cambiar productos de ${name}`,
      message: `El cambio también vale para las tarjetas ya empezadas: en ${name} usarán los productos nuevos desde ahora.${won}`,
      confirmText: 'Cambiar',
      cancelText: 'Cancelar',
    });
  }

  /** The store is only asked for today's products: the cards started before keep the owner's. */
  confirmOlderCards(name: string, cards: number): Promise<boolean> {
    const started =
      cards === 1
        ? 'Hay 1 tarjeta empezada con otro premio u otros productos, y sigue así hasta completarse.'
        : `Hay ${cards} tarjetas empezadas con otro premio u otros productos, y siguen así hasta completarse.`;
    return this.dialog.confirm({
      title: `Agregar ${name}`,
      message: `${started} Mientras tanto, en ${name} pueden no sumar sellos o ganar un producto que allá no se vende.`,
      confirmText: 'Agregar',
      cancelText: 'Cancelar',
    });
  }

  async unshare(store_id: number, name: string): Promise<void> {
    const accepted = await this.dialog.confirm({
      title: `Quitar ${name}`,
      message:
        'Esa tienda dejará de sumar sellos y de entregar premios de esta tarjeta. Los premios ya ganados se reclaman en las demás tiendas.',
      confirmText: 'Quitar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (accepted) await this.change((id) => this.api.unshare(id, store_id), 'Tienda quitada');
  }

  resolveEquivalents(answer: LoyaltyEquivalents | null): void {
    this.equivalentsRequest.set(null);
    this.answerEquivalents?.(answer);
    this.answerEquivalents = null;
  }

  // ── Where it is offered ────────────────────────────────────────────────────

  /** Painted at once; it goes back to its place when it is canceled or it fails. */
  async setOption(option: LoyaltyOption, on: boolean): Promise<void> {
    const before = this.settings();
    if (!before || this.busy()) return;
    this.settings.set({ ...before, [option]: on });
    const rewards = this.program()?.counts.live_rewards ?? 0;
    if (option === 'enabled' && !on && !(await this.confirmTurnOff(rewards))) {
      this.settings.set(before);
      return;
    }
    const settings = await this.run(() => firstValueFrom(this.api.saveSettings({ [option]: on })));
    this.settings.set(settings ?? before);
  }

  /** The QR to print. It is saved, so a change of address can be noticed later. */
  async ownQr(): Promise<{ url: string; image: string } | null> {
    const qr = await this.run(() => firstValueFrom(this.api.ownQr()));
    if (qr) {
      this.settings.update(
        (settings) =>
          settings && {
            ...settings,
            own_qr: {
              url: qr.url,
              current_url: qr.url,
              generated_at: new Date().toISOString(),
              outdated: false,
            },
          },
      );
    }
    return qr;
  }

  // ── Pieces ─────────────────────────────────────────────────────────────────

  private confirmTurnOff(rewards: number): Promise<boolean> {
    const kept = 'Los sellos y los premios quedan guardados.';
    const waiting =
      rewards === 1
        ? 'Hay 1 premio sin reclamar que no se podrá entregar mientras esté apagada. '
        : rewards > 1
          ? `Hay ${rewards} premios sin reclamar que no se podrán entregar mientras esté apagada. `
          : '';
    return this.dialog.confirm({
      title: 'Apagar la tarjeta en esta tienda',
      message: `${waiting}Las compras dejarán de sumar sellos aquí. ${kept}`,
      confirmText: 'Apagar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
  }

  private confirmNewRules(): Promise<boolean> {
    const reopens =
      this.program()?.rules.on_complete === 'stop' && this.rules().on_complete === 'restart'
        ? ' Las que ya se completaron no se vuelven a abrir.'
        : '';
    return this.dialog.confirm({
      title: 'Cambiar las reglas',
      message: `Las tarjetas ya empezadas terminan con las reglas de hoy. Las nuevas valen para las que empiecen desde ahora.${reopens}`,
      confirmText: 'Guardar',
      cancelText: 'Cancelar',
    });
  }

  /**
   * Creates or updates. When the reward or the products that earn change, each store that
   * shares the card must choose its own: it asks one by one and tries again.
   */
  private async store$(): Promise<LoyaltyProgram | null> {
    const program = this.program();
    const design = this.design();
    const rules = this.rules();
    if (!program) return firstValueFrom(this.api.create(design, rules));
    const equivalents: LoyaltyEquivalents[] = [];
    for (;;) {
      try {
        return await firstValueFrom(
          this.api.update(program.id, {
            ...(this.designChanged() ? { design } : {}),
            ...(this.rulesChanged() ? { rules } : {}),
            ...(equivalents.length ? { equivalents } : {}),
          }),
        );
      } catch (error) {
        const { errorCode, details } = parseApiError(error);
        const store_id: unknown = details?.store_ids?.[0];
        const store = program.stores.find((row) => row.store_id === store_id);
        // Asked already: the problem is another one.
        if (
          errorCode !== 'LOYALTY_STORE_ITEMS_MISSING' ||
          !store ||
          equivalents.some((row) => row.store_id === store_id)
        ) {
          throw error;
        }
        const answer = await new Promise<LoyaltyEquivalents | null>((resolve) => {
          this.answerEquivalents = resolve;
          this.equivalentsRequest.set({ store_id: store.store_id, name: store.name, rules });
        });
        if (!answer) return null;
        equivalents.push(answer);
      }
    }
  }

  private async change(
    request: (id: number) => Observable<LoyaltyProgram>,
    done: string,
  ): Promise<boolean> {
    const id = this.program()?.id;
    if (!id || this.busy()) return false;
    const program = await this.run(() => firstValueFrom(request(id)));
    if (!program) return false;
    this.adopt(program);
    this.toast.success(done);
    return true;
  }

  /** What was being written stays unless it was just saved. */
  private adopt(program: LoyaltyProgram, refill = false): void {
    this.overview.update((overview) => overview && { ...overview, program });
    if (refill) this.fill();
  }

  private async run<T>(work: () => Promise<T | null>): Promise<T | null> {
    if (this.busy()) return null;
    this.busy.set(true);
    try {
      return await work();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return null;
    } finally {
      this.busy.set(false);
    }
  }
}

import {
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
  viewChild,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable, Subscription, timer } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';
import {
  WompiCheckoutService,
  WompiTransaction,
} from '../../../../../../core/services/wompi-checkout.service';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ApiResponse } from '../../interfaces/store-subscription.interface';
import type { BillingProfile } from '../../services/store-subscription.service';
import {
  AI_TOPUP_BILLING_DATA_ERRORS,
  AI_TOPUP_CARD_REVOKED_REASON,
  AI_TOPUP_NO_CARD_ERROR,
  AI_TOPUP_NEVER_PAID_REASON,
  AI_TOPUP_NOT_REJECTED_REASONS,
  AI_TOPUP_OFFER_CHANGED_ERRORS,
  AiTopup,
  AiTopupBalance,
  AiTopupBetterPlan,
  AiTopupOffer,
  AiTopupPaymentMethod,
  AiTopupService,
  AiTopupSummary,
  approxAiMessages,
  formatAiTokens,
  newAiTopupIdempotencyKey,
} from '../../services/ai-topup.service';
import { BillingProfileFormComponent } from '../billing-profile-form/billing-profile-form.component';
import { AiTopupHistoryComponent } from './ai-topup-history.component';

const CONFIRM_POLL_MS = 4000;
const CONFIRM_POLL_MAX = 8;
const DAY_MS = 24 * 60 * 60 * 1000;

const CYCLE_LABELS: Record<string, string> = {
  monthly: 'al mes',
  quarterly: 'al trimestre',
  semiannual: 'al semestre',
  annual: 'al año',
};

const NEW_CYCLE_LABELS: Record<string, string> = {
  monthly: 'un mes nuevo',
  quarterly: 'un trimestre nuevo',
  semiannual: 'un semestre nuevo',
  annual: 'un año nuevo',
};

type Step =
  | 'offer'
  | 'processing'
  | 'paid'
  | 'pending'
  | 'unfinished'
  | 'unverified'
  | 'failed'
  | 'no_card'
  | 'billing'
  | 'history';

let nextModalId = 0;

/**
 * Cuotas de IA T7 / QUI-1475 — «Recargar IA» modal.
 *
 * The person picks a size and how to pay (saved card, or Wompi's window for
 * PSE, Nequi...). One idempotency key per choice: a double click or a retry of
 * the same purchase never charges twice. Tokens show as credited only when the
 * backend reports `paid`; what the window says is only a cue to ask it.
 *
 * Skills: vendix-frontend-modal, vendix-zoneless-signals, vendix-frontend-icons.
 */
@Component({
  selector: 'app-ai-topup-modal',
  standalone: true,
  imports: [
    PanelDatePipe,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    CurrencyPipe,
    AiTopupHistoryComponent,
    BillingProfileFormComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      [size]="'md'"
      [title]="step() === 'history' ? 'Historial de recargas de IA' : 'Recargar IA'"
      [subtitle]="
        step() === 'history'
          ? 'Lo que has comprado y lo que te queda'
          : 'Sigue usando la IA aunque llegues al tope de tu plan'
      "
      [escapeSuspended]="busy()"
      [showCloseButton]="!charging()"
    >
      <div class="flex flex-col gap-4 p-4">
        @switch (step()) {
          @case ('history') {
            <app-ai-topup-history></app-ai-topup-history>
          }
          @case ('billing') {
            <div class="flex flex-col gap-1">
              <h3 class="text-base font-bold text-text-primary">Datos para tu factura</h3>
              <p class="text-sm text-text-secondary">
                Con estos datos emitimos la factura electrónica de tu recarga. Quedan
                guardados para las próximas.
              </p>
            </div>
            @if (errorMessage(); as message) {
              <p
                class="rounded-lg border border-border bg-amber-50 p-3 text-sm text-text-primary"
                role="alert"
              >
                {{ message }}
              </p>
            }
            <app-billing-profile-form [draft]="billingProfile()"></app-billing-profile-form>
          }
          @case ('paid') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="status">
              <div class="p-4 bg-green-100 rounded-full">
                <app-icon name="check-circle" [size]="32" class="text-green-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">Recarga activa</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Sumaste {{ resultTokens() }} tokens de IA.
                @if (result()?.expires_at) {
                  Vencen el {{ result()!.expires_at | panelDate: 'd MMM y, h:mm a' }}.
                }
              </p>
            </div>
          }
          @case ('pending') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="status">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="clock" [size]="32" class="text-amber-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">Pago en confirmación</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Tu banco aún no confirma el pago de {{ resultTokens() }} tokens por
                {{ result()?.amount | currency: 0 }}. Se suman apenas se confirme; no
                vuelvas a comprar mientras tanto.
              </p>
              @if (result()?.payment_method === 'checkout') {
                @if (confirmingLeave()) {
                  <p class="text-sm font-semibold text-text-primary max-w-xs" role="alert">
                    Si tu banco aprueba este pago más tarde, te cobraría los dos y
                    recibirías los tokens de los dos. ¿Intentar de nuevo?
                  </p>
                } @else {
                  <p class="text-xs text-text-secondary max-w-xs">
                    ¿No terminaste el pago en tu banco? Puedes intentar de nuevo.
                  </p>
                }
              }
              @if (errorMessage(); as message) {
                <p class="text-sm text-red-600 max-w-xs" role="alert">{{ message }}</p>
              }
            </div>
          }
          @case ('unfinished') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="status">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="clock" [size]="32" class="text-amber-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">No terminaste el pago</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Quedó sin pagar la recarga de {{ resultTokens() }} tokens por
                {{ result()?.amount | currency: 0 }}. No se ha cobrado nada.
              </p>
              @if (errorMessage(); as message) {
                <p class="text-sm text-red-600 max-w-xs" role="alert">{{ message }}</p>
              }
            </div>
          }
          @case ('unverified') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="status">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="clock" [size]="32" class="text-amber-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">No pudimos confirmar el pago</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Aún no sabemos si se pagó la recarga de {{ resultTokens() }} tokens por
                {{ result()?.amount | currency: 0 }}. Consulta de nuevo en un momento y no
                vuelvas a comprar mientras tanto. Si ya pagaste, los tokens se suman solos.
              </p>
              @if (errorMessage(); as message) {
                <p class="text-sm text-red-600 max-w-xs" role="alert">{{ message }}</p>
              }
            </div>
          }
          @case ('failed') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="alert">
              <div class="p-4 bg-red-100 rounded-full">
                <app-icon name="alert-circle" [size]="32" class="text-red-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">
                {{ retryable() ? 'No pudimos completar la recarga' : 'No se pudo cobrar' }}
              </h3>
              <p class="text-sm text-text-secondary max-w-xs">
                {{ errorMessage() || 'El pago no fue aprobado. No se sumaron tokens.' }}
              </p>
            </div>
          }
          @case ('no_card') {
            <div class="flex flex-col items-center text-center gap-3 py-4" role="alert">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="credit-card" [size]="32" class="text-amber-600"></app-icon>
              </div>
              @if (cardRevoked()) {
                <h3 class="text-lg font-bold text-text-primary">Tu tarjeta guardada ya no es válida</h3>
                <p class="text-sm text-text-secondary max-w-xs">
                  Tu banco la rechazó o la dio de baja. No se cobró nada.
                  Actualiza tu tarjeta o paga con PSE o Nequi.
                </p>
              } @else {
                <h3 class="text-lg font-bold text-text-primary">Falta una tarjeta guardada</h3>
                <p class="text-sm text-text-secondary max-w-xs">
                  Agrega o actualiza tu tarjeta, o paga con PSE o Nequi.
                </p>
              }
            </div>
          }
          @default {
            @if (errorMessage(); as message) {
              <p
                class="rounded-lg border border-border bg-amber-50 p-3 text-sm text-text-primary"
                role="alert"
              >
                {{ message }}
              </p>
            }
            @if (loading()) {
              <p class="py-6 text-center text-sm text-text-secondary" role="status">
                Cargando recargas…
              </p>
            } @else if (loadFailed()) {
              <div class="flex flex-col items-center gap-3 py-4 text-center">
                <p class="text-sm text-text-secondary">No pudimos cargar las recargas.</p>
                <app-button variant="outline" size="sm" (clicked)="loadOffers()">Reintentar</app-button>
              </div>
            } @else if (offers().length === 0) {
              <p class="py-6 text-center text-sm text-text-secondary">
                Por ahora no hay recargas disponibles.
              </p>
            } @else {
              @if (balance(); as b) {
                @if (b.tokens > 0) {
                  <p class="text-sm text-text-secondary">
                    Ya tienes <strong class="text-text-primary">{{ tokens(b.tokens) }} tokens</strong>
                    de recargas sin usar.
                  </p>
                }
              }
              <fieldset class="flex flex-col gap-2 min-w-0" [disabled]="busy()">
                <legend class="mb-2 text-sm font-semibold text-text-primary">Escoge tu recarga</legend>
                @for (o of offers(); track o.code) {
                  <label
                    class="flex cursor-pointer items-center gap-3 rounded-xl border p-3 focus-within:ring-2 focus-within:ring-primary"
                    [class]="
                      selectedCode() === o.code
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-surface'
                    "
                  >
                    <input
                      type="radio"
                      class="h-4 w-4 shrink-0 accent-primary"
                      [name]="groupName + '-size'"
                      [value]="o.code"
                      [checked]="selectedCode() === o.code"
                      (change)="selectOffer(o.code)"
                    />
                    <span class="flex min-w-0 flex-1 flex-col">
                      <span class="text-sm font-bold text-text-primary">
                        {{ o.name }} · {{ tokens(o.tokens) }} tokens
                      </span>
                      <span class="text-xs text-text-secondary">{{ messages(o.tokens) }}</span>
                      <span class="text-xs text-text-secondary">
                        Vence el {{ expiry(o) | panelDate: 'd MMM y' }}
                      </span>
                    </span>
                    <span class="shrink-0 text-base font-extrabold text-text-primary">
                      {{ o.price | currency: 0 }}
                    </span>
                  </label>
                }
              </fieldset>

              @if (betterPlan(); as plan) {
                <div class="flex flex-col gap-2 rounded-xl border border-primary/20 bg-primary/5 p-3">
                  <div class="flex items-start gap-2">
                    <app-icon name="trending-up" [size]="18" class="mt-0.5 shrink-0 text-primary"></app-icon>
                    <p class="min-w-0 text-sm text-text-primary">
                      @if (plan.price_saved > 0) {
                        <strong>Te conviene más el plan {{ plan.plan_name }}.</strong>
                      } @else {
                        <strong>También puedes subir al plan {{ plan.plan_name }}.</strong>
                      }
                      Hoy pagas {{ plan.today_price | currency: 0 }} y empieza
                      {{ newCycle(plan) }}; después, {{ plan.extra_price | currency: 0 }} más
                      {{ cycle(plan) }} que ahora. Recibes {{ tokens(plan.extra_tokens) }}
                      tokens más cada mes, {{ tokens(plan.tokens_gained) }} más que con esta
                      recarga.
                      @if (plan.price_saved > 0) {
                        Hoy son {{ plan.price_saved | currency: 0 }} menos que la recarga.
                      }
                    </p>
                  </div>
                  <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="goToPlan(plan)">
                      Ver el plan {{ plan.plan_name }}
                    </app-button>
                    <span class="text-xs text-text-secondary">Si prefieres, puedes recargar igual.</span>
                  </div>
                </div>
              }

              <fieldset class="flex flex-col gap-2 min-w-0" [disabled]="busy()">
                <legend class="mb-2 text-sm font-semibold text-text-primary">¿Cómo quieres pagar?</legend>
                <label
                  class="flex items-center gap-3 rounded-xl border p-3 focus-within:ring-2 focus-within:ring-primary"
                  [class]="
                    method() === 'card'
                      ? 'cursor-pointer border-primary bg-primary/5'
                      : savedCard()
                        ? 'cursor-pointer border-border bg-surface'
                        : 'border-border bg-surface opacity-60'
                  "
                >
                  <input
                    type="radio"
                    class="h-4 w-4 shrink-0 accent-primary"
                    [name]="groupName + '-method'"
                    value="card"
                    [disabled]="!savedCard()"
                    [checked]="method() === 'card'"
                    (change)="selectMethod('card')"
                  />
                  <app-icon name="credit-card" [size]="18" class="shrink-0 text-text-secondary"></app-icon>
                  <span class="flex min-w-0 flex-col">
                    <span class="text-sm font-semibold text-text-primary">Tarjeta guardada</span>
                    <span class="text-xs text-text-secondary">{{ cardLabel() }}</span>
                  </span>
                </label>
                <label
                  class="flex cursor-pointer items-center gap-3 rounded-xl border p-3 focus-within:ring-2 focus-within:ring-primary"
                  [class]="
                    method() === 'checkout'
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-surface'
                  "
                >
                  <input
                    type="radio"
                    class="h-4 w-4 shrink-0 accent-primary"
                    [name]="groupName + '-method'"
                    value="checkout"
                    [checked]="method() === 'checkout'"
                    (change)="selectMethod('checkout')"
                  />
                  <app-icon name="landmark" [size]="18" class="shrink-0 text-text-secondary"></app-icon>
                  <span class="flex min-w-0 flex-col">
                    <span class="text-sm font-semibold text-text-primary">PSE, Nequi u otro medio</span>
                    <span class="text-xs text-text-secondary">
                      Lo escoges en la ventana segura de Wompi
                    </span>
                  </span>
                </label>
              </fieldset>

              <ul class="flex flex-col gap-1 text-xs text-text-secondary">
                <li class="flex items-start gap-2">
                  <app-icon name="zap" [size]="14" class="mt-0.5 shrink-0"></app-icon>
                  <span>Se usa solo cuando llegas al tope de tu plan, sin topes de 5 horas ni semanales.</span>
                </li>
                <li class="flex items-start gap-2">
                  <app-icon name="clock" [size]="14" class="mt-0.5 shrink-0"></app-icon>
                  <span>Tus recargas se suman y se gasta primero la que vence antes. Lo no usado al vencer se pierde.</span>
                </li>
              </ul>
            }
            <div>
              <app-button variant="ghost" size="sm" [disabled]="busy()" (clicked)="step.set('history')">
                Historial de recargas
              </app-button>
            </div>
          }
        }
      </div>

      <div
        slot="footer"
        class="flex flex-col sm:flex-row sm:justify-end gap-2 p-4 border-t border-border w-full"
      >
        @switch (step()) {
          @case ('no_card') {
            <app-button variant="ghost" (clicked)="goToPaymentMethod()">Ir a mi tarjeta</app-button>
            <app-button variant="primary" (clicked)="payAnotherWay()">Pagar con PSE o Nequi</app-button>
          }
          @case ('billing') {
            <app-button variant="ghost" (clicked)="backToOffer()">Volver</app-button>
            <app-button
              variant="primary"
              [disabled]="!billingForm()?.ready()"
              (clicked)="saveBillingAndPay()"
            >
              Guardar y pagar {{ selected()?.price | currency: 0 }}
            </app-button>
          }
          @case ('failed') {
            <app-button variant="ghost" [disabled]="busy()" (clicked)="close()">Cerrar</app-button>
            @if (retryable()) {
              <app-button variant="primary" (clicked)="retry()">Intentar de nuevo</app-button>
            } @else {
              <app-button variant="primary" (clicked)="chooseAgain()">Volver a intentar</app-button>
            }
          }
          @case ('unfinished') {
            <app-button variant="ghost" [disabled]="busy()" (clicked)="leavePayment()">Escoger otra</app-button>
            <app-button variant="primary" [loading]="busy()" [disabled]="busy()" (clicked)="resumePayment()">
              Terminar el pago
            </app-button>
          }
          @case ('unverified') {
            <app-button variant="ghost" [disabled]="busy()" (clicked)="close()">Cerrar</app-button>
            <app-button variant="primary" [loading]="busy()" [disabled]="busy()" (clicked)="checkAgain()">
              Consultar de nuevo
            </app-button>
          }
          @case ('pending') {
            @if (result()?.payment_method === 'checkout') {
              @if (confirmingLeave()) {
                <app-button variant="ghost" [loading]="busy()" [disabled]="busy()" (clicked)="leavePayment()">
                  Sí, intentar de nuevo
                </app-button>
              } @else {
                <app-button variant="ghost" (clicked)="confirmingLeave.set(true)">
                  Intentar de nuevo
                </app-button>
              }
            }
            <app-button variant="primary" [disabled]="busy()" (clicked)="close()">
              {{ confirmingLeave() ? 'Esperar al banco' : 'Entendido' }}
            </app-button>
          }
          @case ('paid') {
            <app-button variant="primary" (clicked)="close()">Entendido</app-button>
          }
          @case ('history') {
            @if (initialView() !== 'history') {
              <app-button variant="ghost" (clicked)="chooseAgain()">Volver</app-button>
            }
            <app-button variant="primary" (clicked)="close()">Cerrar</app-button>
          }
          @default {
            <app-button variant="ghost" [disabled]="busy()" (clicked)="close()">Cancelar</app-button>
            <app-button
              variant="primary"
              [loading]="busy()"
              [disabled]="busy() || !canPay()"
              (clicked)="buy()"
            >
              @if (selected(); as o) {
                Pagar {{ o.price | currency: 0 }}
              } @else {
                Pagar
              }
            </app-button>
          }
        }
      </div>
    </app-modal>
  `,
})
export class AiTopupModalComponent {
  private readonly topups = inject(AiTopupService);
  private readonly wompi = inject(WompiCheckoutService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Opens on the outcome of this top-up (coming back from the bank). */
  readonly topupId = input<number | null>(null);
  readonly initialView = input<'offer' | 'history'>('offer');
  /** Emits the top-up once it is credited (`paid`). */
  readonly purchased = output<AiTopup>();

  readonly offers = signal<AiTopupOffer[]>([]);
  readonly savedCard = signal<AiTopupSummary['saved_card']>(null);
  readonly balance = signal<AiTopupBalance | null>(null);
  readonly loading = signal(false);
  readonly loadFailed = signal(false);
  /** Nothing is chosen for the person: neither the size nor how to pay. */
  readonly selectedCode = signal<string | null>(null);
  readonly method = signal<AiTopupPaymentMethod | null>(null);
  readonly step = signal<Step>('offer');
  readonly busy = signal(false);
  readonly result = signal<AiTopup | null>(null);
  readonly errorMessage = signal<string | null>(null);
  /** The answer never arrived: the same purchase can be sent again safely. */
  readonly retryable = signal(false);
  /** Leaving a payment the bank may still approve is asked twice. */
  readonly confirmingLeave = signal(false);
  /** The no_card step was reached because Wompi revoked the saved card. */
  readonly cardRevoked = signal(false);
  /** Its invoice needs data the store has not given yet. */
  private readonly billingRequired = signal(false);
  readonly billingProfile = signal<BillingProfile | null>(null);
  readonly billingForm = viewChild(BillingProfileFormComponent);

  /** A charge is on its way: the modal stays open until it is answered. */
  readonly charging = computed(() => this.step() === 'processing' && this.busy());

  readonly selected = computed(
    () => this.offers().find((o) => o.code === this.selectedCode()) ?? null,
  );
  readonly betterPlan = computed(() => this.selected()?.better_plan ?? null);
  readonly canPay = computed(
    () => !!this.selected() && !!this.method() && !this.loading() && !this.loadFailed(),
  );
  readonly resultTokens = computed(() => formatAiTokens(this.result()?.tokens_purchased ?? 0));
  readonly cardLabel = computed(() => {
    const card = this.savedCard();
    if (!card) return 'No tienes una tarjeta guardada';
    return [card.brand, card.last4 ? `•••• ${card.last4}` : null].filter(Boolean).join(' ') ||
      'La de tu suscripción';
  });

  readonly groupName = `ai-topup-${++nextModalId}`;
  private readonly openedAt = signal(Date.now());
  private idempotencyKey = newAiTopupIdempotencyKey();
  private pollSub: Subscription | null = null;
  /** Changes on every open/close: answers of a previous opening are ignored. */
  private session = 0;

  constructor() {
    // Every opening is a new purchase intent with a fresh key and state.
    effect(() => {
      const open = this.isOpen();
      untracked(() => {
        this.session += 1;
        this.stopPolling();
        if (open) this.reset();
      });
    });
  }

  // ── Choosing ──────────────────────────────────────────────────────

  selectOffer(code: string): void {
    if (this.busy() || this.selectedCode() === code) return;
    this.selectedCode.set(code);
    this.newIntent();
  }

  selectMethod(method: AiTopupPaymentMethod): void {
    if (this.busy() || this.method() === method) return;
    this.method.set(method);
    this.newIntent();
  }

  tokens(value: number): string {
    return formatAiTokens(value);
  }

  messages(value: number): string {
    return approxAiMessages(value);
  }

  expiry(offer: AiTopupOffer): number {
    return this.openedAt() + offer.validity_days * DAY_MS;
  }

  cycle(plan: AiTopupBetterPlan): string {
    return CYCLE_LABELS[plan.billing_cycle] ?? 'por periodo';
  }

  newCycle(plan: AiTopupBetterPlan): string {
    return NEW_CYCLE_LABELS[plan.billing_cycle] ?? 'un periodo nuevo';
  }

  // ── Paying ────────────────────────────────────────────────────────

  buy(): void {
    const offer = this.selected();
    const method = this.method();
    if (this.busy() || !offer || !method) return;
    if (this.billingRequired() && !this.billingProfile()) {
      this.errorMessage.set(null);
      this.step.set('billing');
      return;
    }
    this.step.set('processing');
    this.errorMessage.set(null);
    this.retryable.set(false);
    this.topups.setUnanswered(this.idempotencyKey);
    this.ask(
      this.topups.purchase(
        this.idempotencyKey,
        offer,
        method,
        this.billingProfile() ?? undefined,
      ),
      (topup) => {
        // The store may already have another payment going on: show that one
        // instead of opening a window for something the person did not pick.
        const isThisSale =
          topup.payment_method === method &&
          topup.tokens_purchased === offer.tokens &&
          topup.amount === offer.price;
        if (isThisSale && topup.awaiting_payment && topup.checkout) {
          this.openWindow(topup);
        } else {
          this.applyResult(topup);
        }
      },
      (err) => this.onPurchaseError(err),
    );
  }

  backToOffer(): void {
    this.errorMessage.set(null);
    this.step.set('offer');
  }

  saveBillingAndPay(): void {
    const profile = this.billingForm()?.submit();
    if (!profile) return;
    this.billingProfile.set(profile);
    this.buy();
  }

  /** Same purchase, same key: if it had gone through, it is not charged again. */
  retry(): void {
    if (this.canPay()) this.buy();
    else this.chooseAgain();
  }

  /** Goes on with a window payment that was left halfway. */
  resumePayment(): void {
    const topup = this.result();
    if (!topup || this.busy()) return;
    this.errorMessage.set(null);
    this.ask(
      this.topups.confirm(topup.id),
      (current) => {
        if (current.awaiting_payment && current.checkout) this.openWindow(current);
        else this.applyResult(current);
      },
      (err) => this.errorMessage.set(extractApiErrorMessage(err)),
    );
  }

  /** Asks again about a payment Wompi could not confirm; opens nothing. */
  checkAgain(): void {
    const topup = this.result();
    if (!topup || this.busy()) return;
    this.errorMessage.set(null);
    this.ask(
      this.topups.confirm(topup.id),
      (current) => this.applyResult(current),
      (err) => this.errorMessage.set(extractApiErrorMessage(err)),
    );
  }

  /** Leaves a window payment to choose again. */
  leavePayment(): void {
    const topup = this.result();
    if (!topup || this.busy()) return;
    this.errorMessage.set(null);
    this.ask(
      this.topups.abandon(topup.id, this.confirmingLeave()),
      (current) => {
        if (current.state === 'failed') {
          this.topups.setUnanswered(null);
          this.chooseAgain();
        } else {
          this.applyResult(current);
        }
      },
      (err) => this.errorMessage.set(extractApiErrorMessage(err)),
    );
  }

  chooseAgain(): void {
    this.stopPolling();
    this.newIntent();
    this.result.set(null);
    this.step.set('offer');
    this.loadOffers();
  }

  payAnotherWay(): void {
    this.method.set('checkout');
    this.chooseAgain();
  }

  close(): void {
    this.isOpen.set(false);
  }

  goToPaymentMethod(): void {
    this.close();
    this.router.navigate(['/admin/subscription/payment']);
  }

  goToPlan(plan: AiTopupBetterPlan): void {
    this.close();
    this.router.navigate(['/admin/subscription/plans'], {
      queryParams: { plan: plan.plan_code, cycle: plan.billing_cycle },
    });
  }

  // ── Internals ─────────────────────────────────────────────────────

  /** One request at a time; an answer to an already closed modal is dropped. */
  private ask(
    request: Observable<ApiResponse<AiTopup>>,
    onResult: (topup: AiTopup) => void,
    onError: (err: unknown) => void,
  ): void {
    const session = this.session;
    this.busy.set(true);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (res) => {
        if (session !== this.session) return;
        this.busy.set(false);
        onResult(res.data);
      },
      error: (err) => {
        if (session !== this.session) return;
        this.busy.set(false);
        onError(err);
      },
    });
  }

  private onPurchaseError(err: unknown): void {
    const http = err as { status?: number; error?: { error_code?: string }; error_code?: string };
    const code = http?.error?.error_code ?? http?.error_code ?? '';
    const status = http?.status ?? 0;
    const unknown = status === 0 || status === 429 || status >= 500;
    if (!unknown) this.topups.setUnanswered(null);
    if (code === AI_TOPUP_NO_CARD_ERROR) {
      this.cardRevoked.set(false);
      this.step.set('no_card');
      return;
    }
    const message = extractApiErrorMessage(err);
    if (AI_TOPUP_BILLING_DATA_ERRORS.includes(code)) {
      this.billingRequired.set(true);
      this.errorMessage.set(message);
      this.step.set('billing');
      return;
    }
    if (AI_TOPUP_OFFER_CHANGED_ERRORS.includes(code)) {
      // The new terms have to be read and chosen again before paying.
      this.selectedCode.set(null);
      this.chooseAgain();
      this.errorMessage.set(message);
      return;
    }
    this.retryable.set(unknown);
    this.errorMessage.set(message);
    this.step.set('failed');
  }

  private openWindow(topup: AiTopup): void {
    const checkout = topup.checkout;
    if (!checkout) return this.applyResult(topup);
    const session = this.session;
    this.topups.setUnanswered(topup.idempotency_key, topup.id);
    this.result.set(topup);
    this.step.set('unfinished');
    this.busy.set(true);
    // Whatever the window says, only the backend's word counts.
    const onAnswer = (transaction: WompiTransaction) => {
      if (session === this.session) this.checkAfterWindow(topup, !!transaction?.id);
    };
    void this.wompi.openWidget(checkout, {
      onApproved: onAnswer,
      onDeclined: onAnswer,
      onPending: onAnswer,
      onError: () => {
        if (session !== this.session) return;
        this.busy.set(false);
        this.errorMessage.set('No pudimos abrir la ventana de pago. Intenta de nuevo.');
      },
    });
  }

  private checkAfterWindow(topup: AiTopup, started: boolean): void {
    const settle = (current: AiTopup) =>
      this.applyResult(started ? { ...current, awaiting_payment: false } : current);
    this.ask(
      this.topups.confirm(topup.id),
      settle,
      // Not asked: it may be paid even if the window answered nothing.
      () => settle({ ...topup, payment_unverified: true }),
    );
  }

  private applyResult(topup: AiTopup): void {
    // Until its end is seen, the next opening looks for this purchase first.
    if (topup.state === 'pending') this.topups.setUnanswered(topup.idempotency_key, topup.id);
    else this.topups.setUnanswered(null);
    this.result.set(topup);
    this.confirmingLeave.set(false);
    this.errorMessage.set(null);
    this.retryable.set(false);
    if (topup.state === 'pending') {
      if (topup.awaiting_payment) {
        this.stopPolling();
        this.step.set(topup.payment_unverified ? 'unverified' : 'unfinished');
      } else {
        this.step.set('pending');
        this.startPolling(topup.id);
      }
      return;
    }
    this.stopPolling();
    if (topup.state === 'paid') {
      this.step.set('paid');
      this.purchased.emit(topup);
    } else if (topup.failure_reason === AI_TOPUP_CARD_REVOKED_REASON) {
      // The saved card is gone: nothing was charged, ask for a new card.
      this.cardRevoked.set(true);
      this.step.set('no_card');
    } else {
      if (topup.state === 'reversed') {
        this.errorMessage.set('Ese pago fue devuelto y sus tokens ya no cuentan.');
      }
      this.step.set('failed');
    }
  }

  private startPolling(id: number): void {
    if (this.pollSub) return;
    let attempts = 0;
    this.pollSub = timer(CONFIRM_POLL_MS, CONFIRM_POLL_MS)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        attempts += 1;
        if (attempts > CONFIRM_POLL_MAX) {
          this.stopPolling();
          return;
        }
        const session = this.session;
        this.topups
          .confirm(id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (res) => {
              const waiting = session === this.session && this.step() === 'pending';
              if (waiting && !this.busy() && res.data.state !== 'pending') {
                this.applyResult(res.data);
              }
            },
            error: () => undefined,
          });
      });
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = null;
  }

  private newIntent(): void {
    this.idempotencyKey = newAiTopupIdempotencyKey();
    this.errorMessage.set(null);
    this.retryable.set(false);
  }

  private reset(): void {
    this.newIntent();
    this.openedAt.set(Date.now());
    this.selectedCode.set(null);
    this.method.set(null);
    this.busy.set(false);
    this.result.set(null);
    this.cardRevoked.set(false);
    this.billingRequired.set(false);
    this.billingProfile.set(null);
    this.confirmingLeave.set(false);
    this.step.set(this.initialView());

    const returned = this.topupId();
    if (returned) {
      this.loading.set(true);
      this.ask(
        this.topups.confirm(returned),
        (topup) => this.applyResult(topup),
        () => this.loadOffers(),
      );
      return;
    }
    if (this.initialView() === 'offer') this.loadOffers();
  }

  /** Reads sizes and prices; a payment already going on is shown first. */
  loadOffers(): void {
    const session = this.session;
    this.loading.set(true);
    this.loadFailed.set(false);
    this.topups
      .getSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (session !== this.session) return;
          this.loading.set(false);
          const { offers, saved_card, balance, topups } = res.data;
          this.balance.set(balance);
          this.offers.set(offers);
          this.savedCard.set(saved_card);
          this.billingRequired.set(res.data.billing_data_required === true);
          if (!offers.some((o) => o.code === this.selectedCode())) this.selectedCode.set(null);
          if (this.method() === 'card' && !saved_card) this.method.set(null);
          if (this.step() !== 'offer') return;
          // A purchase whose end was not seen (even if it is already credited),
          // or one still going on, is shown before offering another.
          const lost = this.topups.unanswered();
          const known =
            topups.find((t) => lost !== null && t.idempotency_key === lost) ??
            topups.find((t) => t.state === 'pending');
          const lostId = this.topups.unansweredId();
          if (known) this.applyResult(known);
          else if (lostId) this.showLostPurchase(lostId);
          else this.topups.setUnanswered(null);
        },
        error: () => {
          if (session !== this.session) return;
          this.loading.set(false);
          this.loadFailed.set(true);
        },
      });
  }

  /**
   * The summary only brings live purchases: one that ended otherwise is asked by
   * its id. A rejection is told above the sizes, ready to try again. If it cannot
   * be asked, the next opening does.
   */
  private showLostPurchase(id: number): void {
    this.ask(
      this.topups.confirm(id),
      (topup) => {
        if (topup.state !== 'failed' || topup.failure_reason === AI_TOPUP_CARD_REVOKED_REASON) {
          this.applyResult(topup);
          return;
        }
        this.topups.setUnanswered(null);
        if (topup.failure_reason === AI_TOPUP_NEVER_PAID_REASON) {
          this.errorMessage.set('Tu pago anterior no se completó. No se sumaron tokens.');
        } else if (!AI_TOPUP_NOT_REJECTED_REASONS.includes(topup.failure_reason ?? '')) {
          this.errorMessage.set('Tu pago anterior no fue aprobado. No se sumaron tokens.');
        }
      },
      () => undefined,
    );
  }
}

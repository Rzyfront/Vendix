import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, timer } from 'rxjs';

import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  AI_TOPUP_CARD_REVOKED_REASON,
  AI_TOPUP_NO_CARD_ERROR,
  AiTopup,
  AiTopupOffer,
  AiTopupService,
  approxAiMessages,
  formatAiTokens,
  newAiTopupIdempotencyKey,
} from '../../services/ai-topup.service';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

/** Fallback offer while the summary loads; the backend value always wins. */
const DEFAULT_OFFER: AiTopupOffer = {
  tokens: 100_000_000,
  price: 25_000,
  currency: 'COP',
  validity_days: 30,
};

const CONFIRM_POLL_MS = 4000;
const CONFIRM_POLL_MAX = 8;

type Step = 'offer' | 'processing' | 'paid' | 'pending' | 'failed' | 'no_card';

/**
 * Cuotas de IA T7 — «Recargar IA» modal (R10, R18, R28).
 *
 * Buys one top-up with the subscription's saved card. One idempotency key per
 * opening: a double click or retry of the same intent never charges twice.
 * Tokens show as credited only when the backend reports `paid`.
 *
 * Skills: vendix-frontend-modal, vendix-zoneless-signals, vendix-frontend-icons.
 */
@Component({
  selector: 'app-ai-topup-modal',
  standalone: true,
  imports: [PanelDatePipe, ModalComponent, ButtonComponent, IconComponent, CurrencyPipe],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      [size]="'sm'"
      [title]="'Recargar IA'"
      [subtitle]="'Sigue usando la IA aunque llegues al tope de tu plan'"
    >
      <div class="flex flex-col gap-4 p-4">
        @switch (step()) {
          @case ('paid') {
            <div class="flex flex-col items-center text-center gap-3 py-4">
              <div class="p-4 bg-green-100 rounded-full">
                <app-icon name="check-circle" [size]="32" class="text-green-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">Recarga activa</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Sumaste {{ tokensLabel() }} tokens de IA.
                @if (result()?.expires_at) {
                  Vencen el {{ result()!.expires_at | panelDate: 'd MMM y, h:mm a' }}.
                }
              </p>
            </div>
          }
          @case ('pending') {
            <div class="flex flex-col items-center text-center gap-3 py-4">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="clock" [size]="32" class="text-amber-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">Pago en confirmación</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                Tu banco aún no confirma el cobro. Los tokens se suman apenas se
                confirme; no vuelvas a comprar mientras tanto.
              </p>
            </div>
          }
          @case ('failed') {
            <div class="flex flex-col items-center text-center gap-3 py-4">
              <div class="p-4 bg-red-100 rounded-full">
                <app-icon name="alert-circle" [size]="32" class="text-red-600"></app-icon>
              </div>
              <h3 class="text-lg font-bold text-text-primary">No se pudo cobrar</h3>
              <p class="text-sm text-text-secondary max-w-xs">
                {{ errorMessage() || 'El cobro fue rechazado. No se sumaron tokens.' }}
              </p>
            </div>
          }
          @case ('no_card') {
            <div class="flex flex-col items-center text-center gap-3 py-4">
              <div class="p-4 bg-amber-100 rounded-full">
                <app-icon name="credit-card" [size]="32" class="text-amber-600"></app-icon>
              </div>
              @if (cardRevoked()) {
                <h3 class="text-lg font-bold text-text-primary">Tu tarjeta guardada ya no es válida</h3>
                <p class="text-sm text-text-secondary max-w-xs">
                  Tu banco la rechazó o la dio de baja. No se cobró nada.
                  Actualiza tu tarjeta y vuelve a intentarlo.
                </p>
              } @else {
                <h3 class="text-lg font-bold text-text-primary">Falta una tarjeta guardada</h3>
                <p class="text-sm text-text-secondary max-w-xs">
                  La recarga se cobra con la misma tarjeta de tu suscripción.
                  Agrega o actualiza tu tarjeta y vuelve a intentarlo.
                </p>
              }
            </div>
          }
          @default {
            <div class="rounded-xl border border-primary/20 bg-primary/5 p-4 flex items-start gap-3">
              <div class="p-2 rounded-lg bg-primary/10 shrink-0">
                <app-icon name="sparkles" [size]="22" class="text-primary"></app-icon>
              </div>
              <div class="flex flex-col gap-1 min-w-0">
                <p class="text-base font-bold text-text-primary">
                  {{ tokensLabel() }} tokens de IA
                </p>
                <p class="text-xs text-text-secondary">{{ messagesLabel() }}</p>
                <p class="text-2xl font-extrabold text-text-primary mt-1">
                  {{ offer().price | currency: 0 }}
                </p>
              </div>
            </div>

            <ul class="flex flex-col gap-2 text-sm text-text-secondary">
              <li class="flex items-start gap-2">
                <app-icon name="clock" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                <span>Vence a los {{ offer().validity_days }} días de la compra; lo no usado se pierde.</span>
              </li>
              <li class="flex items-start gap-2">
                <app-icon name="zap" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                <span>Se usa solo cuando llegas al tope de tu plan y sin topes de 5 horas ni semanales.</span>
              </li>
              <li class="flex items-start gap-2">
                <app-icon name="credit-card" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                <span>Se cobra con la tarjeta guardada de tu suscripción.</span>
              </li>
            </ul>
          }
        }
      </div>

      <div
        slot="footer"
        class="flex flex-col sm:flex-row sm:justify-end gap-2 p-4 border-t border-border w-full"
      >
        @if (step() === 'offer' || step() === 'processing') {
          <app-button variant="ghost" [disabled]="busy()" (clicked)="close()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            [loading]="busy()"
            [disabled]="busy()"
            (clicked)="buy()"
          >
            Pagar {{ offer().price | currency: 0 }}
          </app-button>
        } @else if (step() === 'no_card') {
          <app-button variant="ghost" (clicked)="close()">Cerrar</app-button>
          <app-button variant="primary" (clicked)="goToPaymentMethod()">
            Ir a mi tarjeta
          </app-button>
        } @else {
          <app-button variant="primary" (clicked)="close()">Entendido</app-button>
        }
      </div>
    </app-modal>
  `,
})
export class AiTopupModalComponent {
  private readonly topups = inject(AiTopupService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Emits the top-up once it is credited (`paid`). */
  readonly purchased = output<AiTopup>();

  readonly offer = signal<AiTopupOffer>(DEFAULT_OFFER);
  readonly step = signal<Step>('offer');
  readonly busy = signal(false);
  readonly result = signal<AiTopup | null>(null);
  readonly errorMessage = signal<string | null>(null);
  /** The no_card step was reached because Wompi revoked the saved card. */
  readonly cardRevoked = signal(false);

  readonly tokensLabel = computed(() => formatAiTokens(this.offer().tokens));
  readonly messagesLabel = computed(() => approxAiMessages(this.offer().tokens));

  private idempotencyKey = newAiTopupIdempotencyKey();
  private pollSub: Subscription | null = null;

  constructor() {
    // Every opening is a new purchase intent with a fresh key and state.
    effect(() => {
      if (this.isOpen()) {
        untracked(() => this.reset());
      } else {
        untracked(() => this.stopPolling());
      }
    });
    this.destroyRef.onDestroy(() => this.stopPolling());
  }

  buy(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.step.set('processing');
    this.errorMessage.set(null);

    this.topups
      .purchase(this.idempotencyKey)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.applyResult(res.data),
        error: (err) => {
          this.busy.set(false);
          const body = err?.error ?? err;
          if (body?.error_code === AI_TOPUP_NO_CARD_ERROR) {
            this.step.set('no_card');
            return;
          }
          this.errorMessage.set(extractApiErrorMessage(err));
          this.step.set('failed');
        },
      });
  }

  close(): void {
    this.isOpen.set(false);
  }

  goToPaymentMethod(): void {
    this.close();
    this.router.navigate(['/admin/subscription/payment']);
  }

  private applyResult(topup: AiTopup): void {
    this.result.set(topup);
    this.busy.set(false);
    if (topup.state === 'paid') {
      this.stopPolling();
      this.step.set('paid');
      this.purchased.emit(topup);
    } else if (
      topup.state === 'failed' &&
      topup.failure_reason === AI_TOPUP_CARD_REVOKED_REASON
    ) {
      // The saved card is gone: nothing was charged, ask for a new card.
      this.stopPolling();
      this.cardRevoked.set(true);
      this.step.set('no_card');
    } else if (topup.state === 'failed' || topup.state === 'reversed') {
      this.stopPolling();
      this.errorMessage.set(null);
      this.step.set('failed');
    } else {
      this.step.set('pending');
      this.startPolling(topup.id);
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
        this.topups
          .confirm(id)
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: (res) => {
              if (res.data.state !== 'pending') this.applyResult(res.data);
            },
            error: () => undefined,
          });
      });
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = null;
  }

  private reset(): void {
    this.stopPolling();
    this.idempotencyKey = newAiTopupIdempotencyKey();
    this.step.set('offer');
    this.busy.set(false);
    this.result.set(null);
    this.errorMessage.set(null);
    this.cardRevoked.set(false);
    this.topups
      .getSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (res?.data?.offer) this.offer.set(res.data.offer);
          // A charge already in flight: show it instead of offering a new one.
          const inFlight = res?.data?.topups?.find((t) => t.state === 'pending');
          if (inFlight) this.applyResult(inFlight);
        },
        error: () => undefined,
      });
  }
}

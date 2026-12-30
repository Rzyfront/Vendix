import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, model, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { rememberedCard } from './loyalty-phone.util';
import { LoyaltyOnlineReward, LoyaltyOnlineRewards, LoyaltyPublicService } from './loyalty-public.service';
import { rewardErrorText, rewardText } from './loyalty-text.util';

/** El premio que se usa en este pedido. */
export interface AppliedLoyaltyReward {
  id: string;
  label: string;
  coupon_code: string;
  /** El enlace que prueba de quién es. `null`: entró con su cuenta. */
  card_token: string | null;
}

/** QUI-1492 · Los premios de la persona al pagar. Sin premios, o apagada la función, no se ve. */
@Component({
  selector: 'app-loyalty-reward-picker',
  standalone: true,
  imports: [ButtonComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (found() || applied()) {
      <section
        class="my-4 flex flex-col gap-2 rounded-2xl border border-border bg-background p-3 text-sm text-text-primary"
        aria-labelledby="loyalty-rewards-title"
        data-testid="loyalty-rewards"
      >
        <h4 id="loyalty-rewards-title" class="font-bold">Tu tarjeta de fidelidad</h4>
        @if (unlisted(); as reward) {
          <div class="flex min-h-11 flex-wrap items-center justify-between gap-2" data-testid="applied-reward">
            <span class="min-w-0 font-semibold">{{ reward.label }}</span>
            <app-button size="sm" variant="outline" customClasses="min-h-11" (clicked)="remove()">
              Quitar premio
            </app-button>
          </div>
        }
        @if (found()?.can_use === false) {
          <p data-testid="confirm-how">
            Para usar tus premios en línea confirma tu tarjeta: entra con tu cuenta, o muéstrala una vez en la caja.
          </p>
        } @else {
          @for (reward of found()?.rewards ?? []; track reward.id) {
            <div class="flex min-h-11 flex-wrap items-center justify-between gap-2" data-testid="reward">
              <span class="min-w-0">
                <span class="font-semibold">{{ text(reward) }}</span>
                @if (reward.reserved) {
                  <span class="block text-xs text-text-secondary">
                    Está apartado en otro pedido tuyo. Si no terminaste de pagarlo, se libera cuando ese pedido se cancele.
                  </span>
                }
              </span>
              @if (applied()?.id === reward.id) {
                <app-button size="sm" variant="outline" customClasses="min-h-11" (clicked)="remove()">
                  Quitar premio
                </app-button>
              } @else {
                <app-button
                  size="sm" variant="outline" customClasses="min-h-11"
                  [disabled]="blocked() || reward.reserved || preparing() !== null"
                  [loading]="preparing() === reward.id"
                  (clicked)="use(reward)"
                >
                  Usar premio
                </app-button>
              }
            </div>
          }
          @if (applied()) {
            <p class="text-xs text-text-secondary">
              Un premio y un cupón no se juntan. Quita el premio si prefieres usar un cupón.
            </p>
            @if (!signedIn()) {
              <p class="text-xs text-text-secondary">Haz el pedido con el mismo celular de tu tarjeta.</p>
            }
          } @else if (couponTyped()) {
            <p class="text-xs text-text-secondary" data-testid="coupon-blocks">
              Un premio y un cupón no se juntan. Borra el cupón para usar tu premio.
            </p>
          }
          @if (message()) {
            <p class="text-error" role="alert">{{ message() }}</p>
          }
          @if (missing(); as name) {
            <a class="flex min-h-11 items-center font-semibold underline" routerLink="/catalog" [queryParams]="{ search: name }">
              Buscar {{ name }} en la tienda
            </a>
          }
        }
      </section>
    }
  `,
})
export class LoyaltyRewardPickerComponent {
  readonly signedIn = input.required<boolean>();
  /** Lo que lleva el pedido: un premio de producto exige ese producto. */
  readonly items = input<ReadonlyArray<{ product_id: number; product_variant_id?: number | null }>>([]);
  readonly couponTyped = input(false);
  readonly applied = model<AppliedLoyaltyReward | null>(null);

  private readonly api = inject(LoyaltyPublicService);
  private readonly money = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  private request?: Subscription;
  private card_token: string | null = null;

  readonly found = signal<LoyaltyOnlineRewards | null>(null);
  readonly preparing = signal<string | null>(null);
  readonly message = signal('');
  /** El producto del premio que falta en el pedido. */
  readonly missing = signal<string | null>(null);
  readonly blocked = computed(() => this.couponTyped() || this.applied() !== null);

  /** El premio puesto, si la lista no cargó o ya no lo trae: siempre se puede quitar. */
  readonly unlisted = computed(() => {
    const applied = this.applied();
    const found = this.found();
    return applied && !(found?.can_use && found.rewards.some(({ id }) => id === applied.id)) ? applied : null;
  });

  constructor() {
    effect(() => {
      const signed_in = this.signedIn();
      untracked(() => this.load(signed_in));
    });
  }

  text(reward: LoyaltyOnlineReward): string {
    return rewardText(reward, (value) => this.money.format(value));
  }

  use(reward: LoyaltyOnlineReward): void {
    if (this.blocked() || this.preparing()) return;
    this.say('');
    this.preparing.set(reward.id);
    const card_token = this.card_token;
    this.api
      .prepareReward(reward.id, card_token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ coupon_code, product_id, variant_id }) => {
          this.preparing.set(null);
          // Mientras respondía pudo escribir un cupón.
          if (this.blocked()) return;
          const here = this.items().some(
            (item) =>
              item.product_id === product_id && (variant_id === null || item.product_variant_id === variant_id),
          );
          if (product_id !== null && !here) {
            this.say(`Agrega ${reward.name ?? 'el producto del premio'} a tu pedido para usar este premio.`, reward.name);
            return;
          }
          this.applied.set({ id: reward.id, label: this.text(reward), coupon_code, card_token });
        },
        error: (error: unknown) => {
          this.preparing.set(null);
          const { errorCode, userMessage } = parseApiError(error);
          this.say(rewardErrorText(errorCode) ?? userMessage);
        },
      });
  }

  remove(): void {
    this.say('');
    this.applied.set(null);
  }

  private say(message: string, missing: string | null = null): void {
    this.message.set(message);
    this.missing.set(missing);
  }

  /** Con su cuenta manda la cuenta: el enlace del teléfono puede ser de otra persona. */
  private load(signed_in: boolean): void {
    this.request?.unsubscribe();
    this.found.set(null);
    this.say('');
    this.card_token = signed_in ? null : rememberedCard();
    // Al volver a este paso el premio sigue puesto; si entró o salió de su cuenta, no.
    const applied = this.applied();
    if (applied && (applied.card_token !== this.card_token || (!signed_in && !this.card_token))) this.applied.set(null);
    if (!signed_in && !this.card_token) return;
    this.request = this.api
      .rewards(this.card_token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (found) => this.found.set(found), error: () => this.found.set(null) });
  }
}

import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { forgetCard, isOrderUsed, markOrderUsed, rememberedCard } from './loyalty-phone.util';
import { LoyaltyOrderOffer, LoyaltyOrderRef, LoyaltyPublicService } from './loyalty-public.service';
import { earnText, rewardText, welcomeText } from './loyalty-text.util';

/** QUI-1492 · «Junta esta compra en tu tarjeta», junto al seguimiento del pedido. */
@Component({
  selector: 'app-loyalty-order-invite',
  standalone: true,
  imports: [ButtonComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (offer(); as o) {
      <section
        class="my-4 flex flex-col gap-1 rounded-2xl border border-border bg-surface p-4 text-sm text-text-primary"
        aria-labelledby="loyalty-invite-title"
        data-testid="loyalty-invite"
      >
        <h2 id="loyalty-invite-title" class="text-base font-bold">Junta esta compra en tu tarjeta</h2>
        <p>Completa {{ o.stamps_required }} sellos y recibe {{ reward() }}. {{ o.has_card ? '' : welcome() }}</p>
        <p class="text-text-secondary">{{ earn() }}</p>
        @if (o.has_card) {
          <p class="text-xs text-text-secondary">Una compra que ya pagaste sin tus datos puede no sumar.</p>
          @if (message()) {
            <p class="text-error" role="alert">{{ message() }}</p>
          }
          <app-button
            class="mt-2 self-start" variant="outline" customClasses="min-h-11" data-testid="join"
            [loading]="joining()" [disabled]="joining()" (clicked)="join()"
          >
            Juntar a mi tarjeta
          </app-button>
        } @else {
          <a
            class="mt-2 inline-flex min-h-11 items-center justify-center self-start rounded-xl border border-border px-4 font-semibold"
            routerLink="/fidelidad"
            [queryParams]="link()"
          >
            Activar mi tarjeta
          </a>
        }
      </section>
    }
  `,
})
export class LoyaltyOrderInviteComponent {
  /** El enlace del pedido, si se ve sin entrar con una cuenta. */
  readonly token = input<string | null>(null);
  /** El número del pedido, si se ve desde la cuenta. */
  readonly orderId = input<number | null>(null);

  private readonly api = inject(LoyaltyPublicService);
  private readonly money = inject(CurrencyFormatService);
  private readonly auth = inject(AuthFacade);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private request?: Subscription;
  private card_token: string | null = null;
  readonly offer = signal<LoyaltyOrderOffer | null>(null);
  readonly joining = signal(false);
  readonly message = signal('');

  private readonly format = (value: number) => this.money.format(value);
  readonly reward = computed(() => {
    const offer = this.offer();
    return offer ? rewardText(offer.reward, this.format) : '';
  });
  readonly earn = computed(() => {
    const offer = this.offer();
    return offer ? earnText(offer, this.format) : '';
  });
  readonly welcome = computed(() => welcomeText(this.offer()?.welcome_stamps ?? 0));
  readonly link = computed(() => (this.token() ? { pedido: this.token() } : { orden: this.orderId() }));

  constructor() {
    effect(() => {
      const token = this.token();
      const order_id = this.orderId();
      const signed_in = this.auth.isAuthenticated();
      untracked(() => this.load(token, order_id, signed_in));
    });
  }

  /** Quien ya tiene su tarjeta en este teléfono no activa otra: la nueva mostraría menos sellos. */
  join(): void {
    const token = this.card_token;
    const order = this.token() || String(this.orderId());
    if (!token || this.joining()) return;
    this.joining.set(true);
    this.message.set('');
    this.request?.unsubscribe();
    this.request = this.api
      .joinOrder(this.ref(this.token(), this.orderId()), token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.joining.set(false);
          markOrderUsed(order);
          this.offer.set(null);
          void this.router.navigate(['/fidelidad', token]);
        },
        error: (error: unknown) => {
          this.joining.set(false);
          const { errorCode, userMessage } = parseApiError(error);
          if (errorCode === 'LOYALTY_CARD_NOT_FOUND') {
            // La anularon mientras miraba el pedido: puede activar otra.
            forgetCard(token);
            this.load(this.token(), this.orderId(), this.auth.isAuthenticated());
          } else {
            this.message.set(userMessage);
          }
        },
      });
  }

  private ref(token: string | null, order_id: number | null): LoyaltyOrderRef {
    return token ? { order_token: token } : { order_id: order_id! };
  }

  /** Si falla o no se puede juntar, no aparece nada: el seguimiento sigue igual. */
  private load(token: string | null, order_id: number | null, signed_in: boolean): void {
    this.request?.unsubscribe();
    this.offer.set(null);
    this.joining.set(false);
    this.message.set('');
    // Con su cuenta manda la cuenta: el enlace del teléfono puede ser de otra persona.
    this.card_token = signed_in ? null : rememberedCard();
    const order = token || (order_id ? String(order_id) : '');
    if (!order || isOrderUsed(order)) return;
    this.request = this.api
      .orderOffer(this.ref(token, order_id), this.card_token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (offer) => this.offer.set(offer), error: () => this.offer.set(null) });
  }
}

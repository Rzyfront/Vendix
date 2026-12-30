import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { isOrderUsed } from './loyalty-phone.util';
import { LoyaltyProgramView, LoyaltyPublicService } from './loyalty-public.service';
import { earnText, rewardText, welcomeText } from './loyalty-text.util';

/** QUI-1492 · «Junta esta compra en tu tarjeta», junto al seguimiento del pedido. */
@Component({
  selector: 'app-loyalty-order-invite',
  standalone: true,
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (offer(); as o) {
      <section
        class="my-4 flex flex-col gap-1 rounded-2xl border border-border bg-surface p-4 text-sm text-text-primary"
        aria-labelledby="loyalty-invite-title"
        data-testid="loyalty-invite"
      >
        <h2 id="loyalty-invite-title" class="text-base font-bold">Junta esta compra en tu tarjeta</h2>
        <p>Completa {{ o.stamps_required }} sellos y recibe {{ reward() }}. {{ welcome() }}</p>
        <p class="text-text-secondary">{{ earn() }}</p>
        <a
          class="mt-2 inline-flex min-h-11 items-center justify-center self-start rounded-xl border border-border px-4 font-semibold"
          routerLink="/fidelidad"
          [queryParams]="link()"
        >
          Activar mi tarjeta
        </a>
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
  private readonly destroyRef = inject(DestroyRef);
  private request?: Subscription;
  readonly offer = signal<LoyaltyProgramView | null>(null);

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
      untracked(() => this.load(token, order_id));
    });
  }

  /** Si falla o no se puede juntar, no aparece nada: el seguimiento sigue igual. */
  private load(token: string | null, order_id: number | null): void {
    this.request?.unsubscribe();
    this.offer.set(null);
    const order = token || (order_id ? String(order_id) : '');
    if (!order || isOrderUsed(order)) return;
    this.request = this.api
      .orderOffer(token ? { order_token: token } : { order_id: order_id! })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (offer) => this.offer.set(offer), error: () => this.offer.set(null) });
  }
}

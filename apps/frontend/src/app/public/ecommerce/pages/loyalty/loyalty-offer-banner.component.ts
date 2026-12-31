import { Location } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, DOCUMENT, effect, inject, input, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { closeOffer, isOfferClosed, rememberedCard } from './loyalty-phone.util';
import { LoyaltyOffer, LoyaltyPublicService } from './loyalty-public.service';
import { rewardText, welcomeText } from './loyalty-text.util';

/** Donde la persona está mirando. Nunca en el carrito, el pago, un pedido ni su cuenta. */
const BROWSING = ['/', '/cartas', '/catalog', '/products', '/productos'];
/** El QR de la tienda abre su dirección a secas. */
const STORE_QR_OPENS = ['/', '/cartas'];

/**
 * QUI-1492 · La franja que ofrece la tarjeta al abrir por el QR de la tienda o de la mesa.
 * Va en el flujo de la página: no tapa nada.
 */
@Component({
  selector: 'app-loyalty-offer-banner',
  standalone: true,
  imports: [IconComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (shown(); as o) {
      <aside
        class="flex items-center gap-2 border-b border-border bg-surface pl-4 pr-1 text-sm text-text-primary"
        aria-label="Tarjeta de fidelidad"
        data-testid="loyalty-banner"
      >
        <a
          class="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-x-2 py-2"
          routerLink="/fidelidad"
          [queryParams]="{ origen: 'tienda' }"
        >
          <span class="min-w-0">Completa {{ o.stamps_required }} sellos y recibe {{ reward() }}. {{ welcome() }}</span>
          <span class="font-semibold underline">Activar mi tarjeta</span>
        </a>
        <button
          type="button"
          class="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
          aria-label="Cerrar la oferta de la tarjeta"
          (click)="close()"
        >
          <app-icon name="x" [size]="18" />
        </button>
      </aside>
    }
  `,
})
export class LoyaltyOfferBannerComponent {
  readonly path = input.required<string>();
  /** Abrió por el QR de una mesa. */
  readonly atTable = input(false);

  private readonly api = inject(LoyaltyPublicService);
  private readonly money = inject(CurrencyFormatService);
  private readonly destroyRef = inject(DestroyRef);
  /**
   * El QR de la tienda no lleva marca (cambiarlo dañaría los impresos): cuenta quien
   * llegó directo a la portada, sin venir de otra página.
   */
  private readonly from_store_qr =
    inject(DOCUMENT).referrer === '' &&
    STORE_QR_OPENS.includes(inject(Location).path().split(/[?#]/)[0] || '/');

  private readonly closed = signal(false);
  private readonly auth = inject(AuthFacade);
  private request?: Subscription;
  /** Con qué sesión se preguntó: a quien entra con su cuenta y ya la tiene no se le ofrece. */
  private asked_as: boolean | null = null;
  readonly offer = signal<LoyaltyOffer | null>(null);

  private readonly wanted = computed(
    () =>
      // El teléfono se vuelve a mirar en cada página: pudo activar la tarjeta en esta visita.
      BROWSING.includes(this.path()) &&
      (this.atTable() || this.from_store_qr) &&
      !this.closed() &&
      !isOfferClosed() &&
      !rememberedCard(),
  );
  readonly shown = computed(() => {
    const offer = this.offer();
    return this.wanted() && offer?.on_store_qr ? offer : null;
  });
  readonly reward = computed(() => {
    const offer = this.offer();
    return offer ? rewardText(offer.reward, (value) => this.money.format(value)) : '';
  });
  readonly welcome = computed(() => welcomeText(this.offer()?.welcome_stamps ?? 0));

  constructor() {
    effect(() => {
      const signed_in = this.auth.isAuthenticated();
      if (this.wanted()) untracked(() => this.ask(signed_in));
    });
  }

  close(): void {
    closeOffer();
    this.closed.set(true);
  }

  /** Una vez por visita, y otra si entra o sale de su cuenta. Si falla o está apagada, no aparece nada. */
  private ask(signed_in: boolean): void {
    if (this.asked_as === signed_in) return;
    this.asked_as = signed_in;
    this.request?.unsubscribe();
    this.offer.set(null);
    this.request = this.api
      .offer()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (offer) => this.offer.set(offer), error: () => this.offer.set(null) });
  }
}

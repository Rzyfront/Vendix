import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { extractApiErrorMessage } from '../../../../../core/utils/api-error-handler';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CartService } from '../../services/cart.service';
import { AddiOrderStatus, CheckoutService } from '../../services/checkout.service';

const POLL_MS = 5_000;
/** After this the page stops asking on its own; reloading asks again. */
const MAX_POLLS = 120;

/** QUI-1406 · «Esperando a Addi» in the customer's order, until Addi's notice arrives. */
@Component({
  selector: 'app-addi-order-status',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (status(); as current) {
      @switch (current.status) {
        @case ('waiting') {
          <section class="rounded-2xl border border-warning/25 bg-warning/10 p-4" role="status">
            <div class="flex items-start gap-3">
              <app-icon name="hourglass" [size]="20" />
              <div class="min-w-0 flex-1">
                <h2 class="text-base font-bold">Esperando a Addi</h2>
                <p class="mt-1 text-sm text-text-secondary">
                  {{ current.message
                    ? current.message + ' La tienda lo está revisando; no pagues de nuevo.'
                    : 'Tu pedido se confirma solo cuando Addi apruebe la compra.' }}
                </p>
              </div>
            </div>
            @if (!current.message) {
              <div class="mt-3 flex flex-wrap gap-2">
                @if (current.checkout_url; as url) {
                  <app-button size="sm" [disabled]="busy()" (clicked)="open(url)">Continuar en Addi</app-button>
                }
                <app-button size="sm" variant="secondary" [loading]="busy()" (clicked)="payAnotherWay()">
                  Pagar de otra forma
                </app-button>
              </div>
            }
          </section>
        }
        @case ('approved') {
          @if (justApproved()) {
            <section class="flex items-start gap-3 rounded-2xl border border-success/25 bg-success/10 p-4" role="status">
              <app-icon name="check-circle" [size]="20" />
              <div>
                <h2 class="text-base font-bold">Addi aprobó tu compra</h2>
                <p class="mt-1 text-sm text-text-secondary">Tu pago quedó confirmado.</p>
              </div>
            </section>
          }
        }
        @case ('closed') {
          <section class="rounded-2xl border border-error/25 bg-error/10 p-4" role="alert">
            <h2 class="text-base font-bold text-error">
              {{ current.reopened
                ? 'Tu compra con Addi está en revisión'
                : current.late ? 'Este pedido está cancelado' : 'Este pedido no se pagó con Addi' }}
            </h2>
            <p class="mt-1 text-sm text-text-secondary">
              {{ current.message }}{{ current.late ? '' : ' No se te cobró nada por este pedido.' }}
            </p>
            @if (!current.reopened) {
              <div class="mt-3">
                <app-button size="sm" (clicked)="goToCart()">Volver al carrito</app-button>
              </div>
            }
          </section>
        }
      }
    }
    @if (error(); as message) {
      <p class="mt-2 text-sm text-error" role="alert">{{ message }}</p>
    }
  `,
  styles: [':host { display: block; margin-bottom: 1rem; }'],
})
export class AddiOrderStatusComponent implements OnInit {
  private readonly checkout = inject(CheckoutService);
  private readonly cart = inject(CartService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);

  readonly orderId = input<number | null>(null);
  readonly publicOrderToken = input<string | null>(null);

  /** Addi answered while the customer was here: the order has to be read again. */
  readonly resolved = output<void>();
  /** The payment is approved, whether it was just answered or already was on opening. */
  readonly approved = output<void>();

  readonly status = signal<AddiOrderStatus | null>(null);
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  private readonly sawWaiting = signal(false);
  readonly justApproved = computed(() => this.sawWaiting() && this.status()?.status === 'approved');

  private polls = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  ngOnInit(): void {
    this.destroyRef.onDestroy(() => this.stop());
    this.ask();
  }

  open(url: string): void {
    window.location.assign(url);
  }

  payAnotherWay(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    this.checkout
      .abandonAddi(this.reference())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.busy.set(false);
          this.show(data);
          // Addi may have approved it meanwhile: then there is nothing else to pay.
          if (data?.status === 'closed') this.goToCart();
        },
        error: (error) => {
          this.busy.set(false);
          this.error.set(extractApiErrorMessage(error));
        },
      });
  }

  goToCart(): void {
    void this.router.navigate(['/cart']);
  }

  private ask(): void {
    this.checkout
      .addiStatus(this.reference())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => this.show(data),
        // Without connection it asks again: it never says that it was not paid.
        error: () => this.again(),
      });
  }

  private show(status: AddiOrderStatus | null): void {
    this.status.set(status);
    if (status?.status === 'waiting') {
      this.sawWaiting.set(true);
      this.again();
      return;
    }
    this.stop();
    if (status?.status === 'approved') {
      this.cart.clearCartPaidWithAddi(this.cartKey());
      this.approved.emit();
    }
    if (status && this.sawWaiting()) this.resolved.emit();
  }

  private again(): void {
    this.stop();
    if (++this.polls > MAX_POLLS) return;
    this.timer = setTimeout(() => this.ask(), POLL_MS);
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private reference() {
    return { orderId: this.orderId(), publicOrderToken: this.publicOrderToken() };
  }

  private cartKey(): string {
    return this.publicOrderToken() || String(this.orderId() ?? '');
  }
}

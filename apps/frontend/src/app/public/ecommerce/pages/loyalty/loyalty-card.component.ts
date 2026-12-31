import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { fromEvent } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { ConfirmationModalComponent } from '../../../../shared/components/confirmation-modal/confirmation-modal.component';
import { NotFoundRedirectComponent } from '../../../../shared/components/not-found-redirect/not-found-redirect.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { formatStoreDate, formatStoreDateTime } from '../../../../shared/utils/date.util';
import { LoyaltyCardFaceComponent } from './loyalty-card-face.component';
import { forgetCard, rememberCard, rememberedCard } from './loyalty-phone.util';
import { LoyaltyCardView, LoyaltyPublicService, LoyaltyReward, worthKeeping } from './loyalty-public.service';
import { endText, movementText, programRules, rewardText } from './loyalty-text.util';
import { isAppleMobile, keepLinkPrivate } from './private-page.util';

type Preference = keyof LoyaltyCardView['preferences'];

/** QUI-1492 · `/fidelidad/:token`: la tarjeta del cliente. Quien tenga el enlace la ve. */
@Component({
  selector: 'app-loyalty-card',
  standalone: true,
  imports: [ButtonComponent, ConfirmationModalComponent, LoyaltyCardFaceComponent, NotFoundRedirectComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @switch (state()) {
      @case ('loading') {
        <p class="px-4 py-10 text-center text-sm text-text-secondary" role="status">Cargando tu tarjeta…</p>
      }
      @case ('off') {
        <app-not-found-redirect />
      }
      @case ('missing') {
        <section class="mx-auto my-6 max-w-md px-4 text-center" role="alert">
          <h1 class="text-lg font-bold text-text-primary">Esta tarjeta no está disponible</h1>
          <p class="mt-1 text-sm text-text-secondary">El enlace no es de esta tienda, se eliminó o se reemplazó por otro.</p>
          <a routerLink="/fidelidad" class="mt-2 inline-flex min-h-11 items-center font-semibold text-text-primary underline">
            Activar mi tarjeta
          </a>
        </section>
      }
      @case ('left') {
        <section class="mx-auto my-6 max-w-md px-4 text-center" role="alert" data-testid="left">
          <h1 class="text-lg font-bold text-text-primary">Esta tienda ya no tiene esta tarjeta</h1>
          @if (claimStores().length) {
            <p class="mt-1 text-sm text-text-secondary">Los premios que ganaste los reclamas en:</p>
            <ul class="mt-2 text-sm font-semibold text-text-primary">
              @for (store of claimStores(); track $index) {
                <li>{{ store }}</li>
              }
            </ul>
          } @else {
            <p class="mt-1 text-sm text-text-secondary">Los premios que ganaste los reclamas en las otras sedes de la promoción.</p>
          }
        </section>
      }
      @case ('deleted') {
        <section class="mx-auto my-6 max-w-md px-4 text-center" role="status">
          <h1 class="text-lg font-bold text-text-primary">Eliminamos tu tarjeta</h1>
          <p class="mt-1 text-sm text-text-secondary">Este enlace ya no abre. La tienda conserva las ventas que la ley le exige guardar.</p>
        </section>
      }
      @case ('error') {
        <section class="mx-auto my-6 max-w-md px-4 text-center" role="alert">
          <h1 class="text-lg font-bold text-text-primary">No pudimos cargar tu tarjeta</h1>
          <p class="mb-4 mt-1 text-sm text-text-secondary">Revisa tu conexión e intenta de nuevo.</p>
          <app-button size="lg" variant="outline" customClasses="min-h-11" (clicked)="load()">Intentar de nuevo</app-button>
        </section>
      }
      @default {
        @if (card(); as c) {
          <section class="mx-auto flex w-full max-w-md flex-col gap-4 px-4 py-6 text-text-primary">
            <h1 class="sr-only">Tarjeta de fidelidad de {{ c.store_name }}</h1>
            <app-loyalty-card-face [program]="c" [stamps]="c.stamps">
              <dl class="mt-4 flex justify-between gap-4 text-sm">
                <div class="min-w-0">
                  <dt class="text-xs font-semibold uppercase">Tu premio</dt>
                  <dd class="font-bold">{{ reward(c.reward) }}</dd>
                </div>
                @if (c.holder_name) {
                  <div class="min-w-0 text-right">
                    <dt class="text-xs font-semibold uppercase">Cliente</dt>
                    <dd class="truncate font-bold">{{ c.holder_name }}</dd>
                  </div>
                }
              </dl>
              @if (qr(); as image) {
                <img [src]="image" alt="Código QR de tu tarjeta" class="mx-auto mt-4 h-44 w-44 rounded-xl bg-white" />
              }
              @if (c.many_stores) {
                <p class="mt-3 text-center text-xs">Funciona en todas las sedes de la promoción</p>
              }
            </app-loyalty-card-face>

            @if (end(); as text) {
              <p class="rounded-2xl border border-border bg-surface p-4 text-sm" role="status" data-testid="end">{{ text }}</p>
            }
            @if (c.paused) {
              <p class="rounded-2xl border border-warning/25 bg-warning/10 p-4 text-sm" role="status">
                Tu tarjeta está en pausa. Pregunta en la tienda.
              </p>
            }
            @if (!c.verified) {
              <p class="rounded-2xl border border-primary/25 bg-primary/10 p-4 text-sm" role="status">
                Muestra esta tarjeta en la caja una vez para ver todos tus sellos.
              </p>
            }

            @for (benefit of c.benefits; track $index) {
              <section class="rounded-2xl border border-primary/25 bg-primary/10 p-4" data-testid="benefit">
                <h2 class="text-base font-bold">{{ benefit.kind === 'coupon' ? 'Tienes un cupón' : 'Doble sello' }}</h2>
                @if (benefit.message) {
                  <p class="mt-1 whitespace-pre-line break-words text-sm">{{ benefit.message }}</p>
                }
                @if (benefit.coupon_code) {
                  <p class="mt-1 text-sm">Código: <strong class="select-all">{{ benefit.coupon_code }}</strong></p>
                }
                <p class="mt-1 text-sm text-text-secondary">
                  Vale en {{ benefit.store_name }}@if (benefit.ends_at) {<span> hasta el {{ moment(benefit.ends_at, benefit.timezone) }}</span>}.
                </p>
              </section>
            }
            @for (prize of c.rewards; track prize.id) {
              <section class="rounded-2xl border border-success/25 bg-success/10 p-4" data-testid="reward">
                <h2 class="text-base font-bold">¡Premio listo! {{ reward(prize) }}</h2>
                <p class="mt-1 text-sm text-text-secondary">
                  @if (prize.reserved) {
                    Está apartado en una compra en curso.
                  } @else {
                    Muestra esta tarjeta en la caja para usarlo.
                    @if (prize.expires_at) {
                      Vence el {{ date(prize.expires_at) }}.
                    }
                  }
                </p>
              </section>
            }

            <section class="rounded-2xl border border-border bg-surface p-4">
              <h2 class="text-sm font-semibold">Guarda tu tarjeta</h2>
              @if (replaced()) {
                <p class="mt-1 text-sm font-semibold" role="status">
                  Como entraste con tu cuenta, te dimos un enlace nuevo. El anterior ya no abre.
                </p>
              }
              <p class="mb-3 mt-1 text-sm text-text-secondary">
                Este enlace es tu tarjeta: guárdalo y no lo compartas. Quien lo tenga puede verla.
              </p>
              @if (c.wallets.google && !apple) {
                <button
                  type="button" data-testid="google-wallet"
                  class="mx-auto my-2 block rounded-full p-0 disabled:opacity-60"
                  [disabled]="opening()" [attr.aria-busy]="opening()" (click)="saveToGoogle()"
                >
                  <img
                    src="assets/images/wallet/add-to-google-wallet-es419.svg" alt="Agregar a la Billetera de Google"
                    width="239" height="55"
                  />
                </button>
                <p class="mb-4 mt-3 text-center text-xs text-text-secondary">
                  Se actualiza sola. Google recibe tu primer nombre y una inicial, la tienda, tus sellos y tus premios.
                </p>
                @if (walletError()) {
                  <p class="mb-3 text-sm text-error" role="alert">{{ walletError() }}</p>
                }
              }
              <app-button size="lg" variant="outline" [fullWidth]="true" customClasses="min-h-11" (clicked)="copy()">
                {{ copied() ? 'Enlace copiado' : 'Copiar enlace' }}
              </app-button>
            </section>

            @if (c.movements.length) {
              <section class="rounded-2xl border border-border bg-surface p-4" data-testid="movements">
                <h2 class="text-sm font-semibold">Tus movimientos</h2>
                <ul class="mt-2 divide-y divide-border">
                  @for (row of c.movements; track $index) {
                    <li class="flex items-center justify-between gap-3 py-2 text-sm">
                      <span class="min-w-0">
                        <span class="block">{{ movement(row.kind) }}</span>
                        <span class="block truncate text-xs text-text-secondary">
                          {{ date(row.at, row.timezone) }} · {{ row.store_name }}
                        </span>
                      </span>
                      <span class="font-bold tabular-nums">{{ row.stamps > 0 ? '+' : '' }}{{ row.stamps }}</span>
                    </li>
                  }
                </ul>
              </section>
            }

            <section class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-4">
              <h2 class="text-sm font-semibold">Mis datos</h2>
              <label class="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox" class="h-5 w-5 shrink-0 accent-primary" data-testid="promotions"
                  [checked]="c.preferences.promotions" [disabled]="saving()" (change)="prefer('promotions', $event)"
                />
                <span>Quiero recibir promociones de {{ c.signup_store_name }}</span>
              </label>
              <label class="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox" class="h-5 w-5 shrink-0 accent-primary" data-testid="notices"
                  [checked]="c.preferences.notices" [disabled]="saving()" (change)="prefer('notices', $event)"
                />
                <span>Avísenme de mis sellos y premios</span>
              </label>
              <details class="text-xs text-text-secondary">
                <summary class="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-text-primary">
                  Condiciones
                </summary>
                <ul class="flex list-disc flex-col gap-1 pl-4">
                  @for (rule of rules(); track rule) {
                    <li class="whitespace-pre-line">{{ rule }}</li>
                  }
                </ul>
                @for (line of c.terms.text; track line) {
                  <p class="mt-2">{{ line }}</p>
                }
                @if (c.terms.accepted_at; as accepted) {
                  <p class="mt-2">Aceptaste el {{ date(accepted) }}.</p>
                }
              </details>
              @if (message()) {
                <p class="text-sm text-error" role="alert">{{ message() }}</p>
              }
              <button
                type="button" data-testid="delete"
                class="min-h-11 rounded-xl border border-error/25 bg-error/10 px-4 text-sm font-semibold text-error disabled:opacity-60"
                [disabled]="saving()" (click)="asking.set(true)"
              >
                Eliminar mi tarjeta
              </button>
            </section>
          </section>

          <app-confirmation-modal
            [(isOpen)]="asking"
            title="¿Eliminar tu tarjeta?"
            [message]="removal()"
            confirmText="Eliminar"
            confirmVariant="danger"
            (confirm)="remove()"
          />
        }
      }
    }
  `,
})
export class LoyaltyCardComponent {
  private readonly api = inject(LoyaltyPublicService);
  private readonly auth = inject(AuthFacade);
  private readonly money = inject(CurrencyFormatService);
  private readonly document = inject(DOCUMENT);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private token = inject(ActivatedRoute).snapshot.paramMap.get('token') ?? '';

  readonly state = signal<'loading' | 'ready' | 'off' | 'missing' | 'left' | 'deleted' | 'error'>('loading');
  readonly card = signal<LoyaltyCardView | null>(null);
  /** Dónde se reclaman los premios si esta sede dejó la tarjeta. */
  readonly claimStores = signal<string[]>([]);
  readonly qr = signal<string | null>(null);
  readonly saving = signal(false);
  readonly asking = signal(false);
  readonly copied = signal(false);
  readonly replaced = signal(false);
  readonly message = signal('');
  readonly opening = signal(false);
  readonly walletError = signal('');
  /** En iPhone y iPad no hay Billetera de Google: se usa el enlace. */
  protected readonly apple = isAppleMobile(this.document.defaultView?.navigator);

  readonly reward = (reward: LoyaltyReward) => rewardText(reward, this.format);
  readonly movement = movementText;
  readonly rules = computed(() => {
    const card = this.card();
    return card ? programRules(card, this.format) : [];
  });
  readonly end = computed(() => {
    const card = this.card();
    return card ? endText(card) : '';
  });
  readonly removal = computed(
    () =>
      'Este enlace deja de abrir y borramos tu nombre y tu celular de la tarjeta. Tus sellos y premios dejan de estar disponibles; si la activas otra vez y la confirmas en la caja o con tu cuenta, vuelve tu avance. ' +
      `Eliminarla no cambia tu permiso de promociones de ${this.card()?.signup_store_name ?? 'la tienda'}: si no las quieres, apágalas antes en «Mis datos».`,
  );
  private readonly format = (value: number) => this.money.format(value);

  constructor() {
    keepLinkPrivate();
    this.load();
    // Vuelve a mirarla después de comprar: los sellos ya están al día.
    fromEvent(this.document, 'visibilitychange')
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        if (this.document.visibilityState === 'visible' && this.state() === 'ready' && !this.saving()) this.load();
      });
  }

  load(): void {
    this.api
      .card(this.token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (card) => {
          if (this.state() === 'deleted') return;
          if (card.card_token) this.useLink(card.card_token);
          else if (!this.auth.isAuthenticated()) this.remember();
          if (this.saving()) return;
          this.show(card);
          this.state.set('ready');
        },
        error: (error: unknown) => this.fail(error),
      });
  }

  date(value: string, timezone?: string | null): string {
    return formatStoreDate(value, timezone || 'America/Bogota');
  }

  moment(value: string, timezone: string | null): string {
    return formatStoreDateTime(value, timezone || 'America/Bogota');
  }

  prefer(key: Preference, event: Event): void {
    const box = event.target as HTMLInputElement;
    this.saving.set(true);
    this.message.set('');
    this.api
      .updatePreferences(this.token, { [key]: box.checked })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (card) => {
          this.saving.set(false);
          this.show(card);
        },
        error: (error: unknown) => {
          this.saving.set(false);
          box.checked = !box.checked;
          this.message.set(parseApiError(error).userMessage);
        },
      });
  }

  saveToGoogle(): void {
    this.opening.set(true);
    this.walletError.set('');
    this.api
      .saveToGoogle(this.token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ url }) => {
          // Al volver atrás el botón sigue sirviendo.
          this.opening.set(false);
          this.open(url);
        },
        error: (error: unknown) => {
          this.opening.set(false);
          this.walletError.set(parseApiError(error).userMessage);
        },
      });
  }

  /** Aparte para poder probarlo: sale de la página. */
  open(url: string): void {
    this.document.location.assign(url);
  }

  remove(): void {
    this.saving.set(true);
    this.message.set('');
    this.api
      .close(this.token)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          forgetCard(this.token);
          this.card.set(null);
          this.state.set('deleted');
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.message.set(parseApiError(error).userMessage);
        },
      });
  }

  async copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(`${this.document.location.origin}/fidelidad/${this.token}`);
      this.copied.set(true);
    } catch {
      this.message.set('No pudimos copiar el enlace. Cópialo desde la barra de direcciones.');
    }
  }

  /** Con su cuenta recibió un enlace propio: queda en la dirección y es el que se copia. */
  private useLink(token: string): void {
    forgetCard(this.token);
    this.token = token;
    this.copied.set(false);
    this.replaced.set(true);
    void this.router.navigate(['/fidelidad', token], { replaceUrl: true });
  }

  /**
   * El enlace de otra persona no reemplaza al que ya se activó aquí, salvo que ese ya no
   * abra: al confirmar una tarjeta en la caja, las otras de la misma persona se anulan.
   */
  private remember(): void {
    const old = rememberedCard();
    const { token } = this;
    if (!old) rememberCard(token);
    if (!old || old === token) return;
    worthKeeping(this.api, old)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((keeps) => {
        if (!keeps && rememberedCard() === old) rememberCard(token);
      });
  }

  private show(card: LoyaltyCardView): void {
    const drawn = this.card()?.scan_code;
    this.card.set(card);
    if (card.scan_code !== drawn || !this.qr()) void this.draw(card.scan_code);
  }

  private async draw(code: string): Promise<void> {
    try {
      // `qrcode` es CommonJS: en el navegador solo llega como `default`.
      const module: typeof import('qrcode') & { default?: typeof import('qrcode') } = await import('qrcode');
      this.qr.set(await (module.default ?? module).toDataURL(code, { width: 352, margin: 2 }));
    } catch {
      this.qr.set(null);
    }
  }

  private fail(error: unknown): void {
    const { errorCode, details } = parseApiError(error);
    if (errorCode === 'LOYALTY_CARD_NOT_FOUND') {
      forgetCard(this.token);
      this.state.set('missing');
    } else if (errorCode === 'LOYALTY_CARD_STORE_LEFT') {
      const stores: unknown = details?.stores;
      this.claimStores.set(Array.isArray(stores) ? stores.filter((name) => typeof name === 'string') : []);
      this.state.set('left');
    }
    else if (errorCode === 'LOYALTY_NOT_AVAILABLE') this.state.set('off');
    // Un fallo de conexión al refrescar no quita la tarjeta de la pantalla.
    else if (!this.card()) this.state.set('error');
  }
}

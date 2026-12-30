import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { map, Observable, of, switchMap, tap } from 'rxjs';
import { AuthFacade } from '../../../../core/store';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { TableContextService } from '../../../../private/modules/ecommerce/services/table-context.service';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { NotFoundRedirectComponent } from '../../../../shared/components/not-found-redirect/not-found-redirect.component';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { LegalPreviewModalComponent } from '../../components/legal-preview-modal/legal-preview-modal.component';
import { LegalService, PendingDocument } from '../../services/legal.service';
import { LoyaltyCardFaceComponent } from './loyalty-card-face.component';
import { closeOffer, markOrderUsed, rememberCard, rememberedCard } from './loyalty-phone.util';
import { LoyaltyOffer, LoyaltyPublicService, worthKeeping } from './loyalty-public.service';
import { earnText, endText, programRules, rewardText, welcomeText } from './loyalty-text.util';

/** QUI-1492 · `/fidelidad`: la oferta de la tienda y el alta con nombre y celular. */
@Component({
  selector: 'app-loyalty-enroll',
  standalone: true,
  imports: [FormsModule, ButtonComponent, InputComponent, LegalPreviewModalComponent, LoyaltyCardFaceComponent, NotFoundRedirectComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @switch (state()) {
      @case ('loading') {
        <p class="px-4 py-10 text-center text-sm text-text-secondary" role="status">Cargando la promoción…</p>
      }
      @case ('closed') {
        <app-not-found-redirect />
      }
      @case ('error') {
        <section class="mx-auto my-6 max-w-md px-4 text-center" role="alert">
          <h1 class="text-lg font-bold text-text-primary">No pudimos cargar la promoción</h1>
          <p class="mb-4 mt-1 text-sm text-text-secondary">Revisa tu conexión e intenta de nuevo.</p>
          <app-button size="lg" variant="outline" customClasses="min-h-11" (clicked)="load()">Intentar de nuevo</app-button>
        </section>
      }
      @default {
        @if (offer(); as o) {
          <section class="mx-auto flex w-full max-w-md flex-col gap-4 px-4 py-6 text-text-primary">
            <app-loyalty-card-face [program]="o" [stamps]="o.welcome_stamps" label="Promoción de fidelidad">
              <h1 class="mt-4 text-lg font-bold">
                Completa {{ o.stamps_required }} sellos y recibe {{ reward() }}
              </h1>
              <p class="mt-1 text-sm">{{ earn() }}</p>
              @if (welcome(o.welcome_stamps); as text) {
                <p class="mt-1 text-sm font-semibold">{{ text }}</p>
              }
              @if (end(); as text) {
                <p class="mt-1 text-sm" data-testid="end">{{ text }}</p>
              }
            </app-loyalty-card-face>

            @if (saved(); as token) {
              <p class="rounded-2xl border border-border bg-surface p-4 text-sm" data-testid="saved">
                Este teléfono ya guarda una tarjeta. Si es tuya, no necesitas activar otra.
                <a class="flex min-h-11 items-center font-semibold underline" [routerLink]="['/fidelidad', token]">Ver mi tarjeta</a>
              </p>
            }

            <form class="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-4" (ngSubmit)="submit()">
              <app-input
                label="Nombre" name="name" [required]="true" [maxlength]="60" [error]="errors().name"
                [ngModel]="name()" (ngModelChange)="name.set($event ?? '')"
              />
              <app-input
                label="Celular" name="phone" type="tel" [required]="true" [maxlength]="25" [error]="errors().phone"
                [ngModel]="phone()" (ngModelChange)="phone.set($event ?? '')"
              />
              <label class="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox" class="h-5 w-5 shrink-0 accent-primary" data-testid="promotions"
                  [checked]="promotions()" (change)="promotions.set($any($event.target).checked)"
                />
                <span>Quiero recibir promociones de {{ o.store_name }} (opcional)</span>
              </label>

              <div class="flex flex-col gap-2 rounded-xl bg-background p-3 text-xs text-text-secondary">
                @for (line of o.terms.text; track line) {
                  <p>{{ line }}</p>
                }
                @if (policy()) {
                  <button
                    type="button" data-testid="policy" (click)="policyOpen.set(true)"
                    class="flex min-h-11 items-center self-start font-semibold text-text-primary underline"
                  >
                    Ver la política de tratamiento de datos
                  </button>
                }
                <details>
                  <summary class="flex min-h-11 cursor-pointer items-center font-semibold text-text-primary">
                    Condiciones de la promoción
                  </summary>
                  <ul class="flex list-disc flex-col gap-1 pl-4">
                    @for (rule of rules(); track rule) {
                      <li class="whitespace-pre-line">{{ rule }}</li>
                    }
                  </ul>
                </details>
              </div>

              @if (table_token()) {
                <p class="text-xs text-text-secondary">
                  Si la mesa está a nombre de otra persona, esta compra no suma en tu tarjeta.
                </p>
              }
              @if (order_token) {
                <p class="text-xs text-text-secondary">
                  Escribe el celular que diste en el pedido: con otro, esta compra puede no sumar.
                  Si ya tenías tarjeta, una compra que pagaste sin tus datos no suma sellos después.
                </p>
              }
              @if (message()) {
                <p class="text-sm text-error" role="alert">{{ message() }}</p>
              }
              <app-button
                type="submit" size="lg" [fullWidth]="true" customClasses="min-h-11"
                [loading]="sending()" [disabled]="sending()"
              >
                Aceptar y activar mi tarjeta
              </app-button>
            </form>
          </section>
          @if (policy(); as p) {
            <app-legal-preview-modal
              [(isOpen)]="policyOpen" [title]="p.title" [version]="p.version" [content]="p.content"
            />
          }
        }
      }
    }
  `,
})
export class LoyaltyEnrollComponent {
  private readonly api = inject(LoyaltyPublicService);
  private readonly legal = inject(LegalService);
  private readonly auth = inject(AuthFacade);
  private readonly table = inject(TableContextService);
  private readonly money = inject(CurrencyFormatService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly table_token = this.table.tableToken;
  /** `?pedido=`: el enlace del pedido que acaba de hacer. */
  private readonly query = inject(ActivatedRoute).snapshot.queryParamMap;
  protected readonly order_token = this.query.get('pedido');
  /** `?orden=`: el número de un pedido de su cuenta. */
  private readonly order_id = Number(this.query.get('orden')) || null;

  readonly state = signal<'loading' | 'ready' | 'closed' | 'error'>('loading');
  readonly offer = signal<LoyaltyOffer | null>(null);
  /** La política de la tienda, o la de Vendix si no tiene: la misma del registro. */
  readonly policy = signal<PendingDocument | null>(null);
  readonly policyOpen = signal(false);
  readonly name = signal('');
  readonly phone = signal('');
  readonly promotions = signal(false);
  readonly errors = signal<{ name?: string; phone?: string }>({});
  readonly message = signal('');
  readonly sending = signal(false);

  /** La tarjeta que ya guarda este teléfono, sin haber entrado con una cuenta. */
  readonly saved = computed(() => (this.auth.isAuthenticated() ? null : rememberedCard()));

  protected readonly welcome = welcomeText;
  private readonly format = (value: number) => this.money.format(value);
  readonly reward = computed(() => {
    const offer = this.offer();
    return offer ? rewardText(offer.reward, this.format) : '';
  });
  readonly earn = computed(() => {
    const offer = this.offer();
    return offer ? earnText(offer, this.format) : '';
  });
  readonly end = computed(() => {
    const offer = this.offer();
    return offer ? endText(offer) : '';
  });
  readonly rules = computed(() => {
    const offer = this.offer();
    return offer ? programRules(offer, this.format) : [];
  });

  constructor() {
    this.load();
  }

  load(): void {
    this.api
      .offer()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (offer) => {
          this.offer.set(offer);
          this.state.set(offer ? 'ready' : 'closed');
          if (offer && !this.policy()) this.loadPolicy();
        },
        error: () => this.state.set('error'),
      });
  }

  /** Si no carga, la tarjeta se puede activar igual: el texto de la autorización ya está a la vista. */
  private loadPolicy(): void {
    this.legal
      .getPendingDocumentsForCustomer()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (documents) =>
          this.policy.set(
            documents?.find((row) => row.document_type === 'PRIVACY_POLICY' && row.content) ?? null,
          ),
        error: () => this.policy.set(null),
      });
  }

  submit(): void {
    const offer = this.offer();
    if (!offer || this.sending()) return;
    const first_name = this.name().trim();
    const phone = this.phone().trim();
    const errors = {
      ...(!first_name && { name: 'Escribe tu nombre.' }),
      ...(phone.replace(/\D/g, '').length < 10 && { phone: 'Escribe un número de celular válido.' }),
    };
    this.errors.set(errors);
    this.message.set('');
    if (Object.keys(errors).length > 0) return;

    const table_token = this.table_token();
    const order = this.order_token || (this.order_id ? String(this.order_id) : null);
    this.sending.set(true);
    this.api
      .enroll({
        first_name,
        phone,
        marketing_opt_in: this.promotions(),
        terms_version: offer.terms.version,
        // El QR propio de la tarjeta abre esta página a secas; la franja marca su origen.
        source: table_token
          ? 'table_qr'
          : order
            ? 'checkout'
            : this.query.get('origen') === 'tienda'
              ? 'store_qr'
              : 'own_qr',
        ...(table_token && { table_token }),
        ...(this.order_token
          ? { order_token: this.order_token }
          : this.order_id && { order_id: this.order_id }),
      })
      .pipe(
        tap(() => {
          closeOffer();
          if (order) markOrderUsed(order);
        }),
        switchMap(({ card_token }) => this.keepsOldCard().pipe(map((keeps) => ({ card_token, keeps })))),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ card_token, keeps }) => {
          if (!keeps) rememberCard(card_token);
          void this.router.navigate(['/fidelidad', card_token], { replaceUrl: true });
        },
        error: (error: unknown) => {
          this.sending.set(false);
          const { errorCode, userMessage, field } = parseApiError(error);
          if (field === 'phone') {
            this.errors.set({ phone: 'Escribe un número de celular válido.' });
            return;
          }
          this.message.set(userMessage);
          // Cambiaron las condiciones o se apagó la promoción: muestra lo vigente.
          if (errorCode === 'LOYALTY_TERMS_CHANGED' || errorCode === 'LOYALTY_NOT_AVAILABLE') this.load();
        },
      });
  }

  /**
   * Si el teléfono sigue con lo que recordaba. Con su cuenta no guarda nada: la tarjeta es de
   * la cuenta. Una tarjeta que abre no se cambia: la nueva nace sin confirmar y puede mostrar
   * menos sellos, y el servidor no dice cuál de las dos muestra más.
   */
  private keepsOldCard(): Observable<boolean> {
    if (this.auth.isAuthenticated()) return of(true);
    const old = rememberedCard();
    return old ? worthKeeping(this.api, old) : of(false);
  }
}

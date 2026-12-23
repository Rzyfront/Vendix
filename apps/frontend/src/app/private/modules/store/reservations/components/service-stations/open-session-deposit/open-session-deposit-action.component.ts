import { ChangeDetectionStrategy, Component, computed, DestroyRef, effect, inject, input, model, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { catchError, of, Subject, switchMap } from 'rxjs';
import { ButtonComponent, IconComponent, StationDepositLegendComponent } from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { DepositPaymentModalComponent, DepositModalCustomer } from '../deposit-payment-modal/deposit-payment-modal.component';
import { DepositPaymentInput, DepositQuote, ServiceStation, ServiceStationsService } from '../service-stations.service';
import { depositMethodLabel } from './deposit-payment-methods.util';
import { openDepositLegend, type OpenSessionDepositValue } from './open-session-deposit.util';

/**
 * Deposit block of the "Nuevo ingreso" dialog (S4). Hidden when the station has no deposit
 * policy. The cashier registers the deposit with the shared payment modal; the registered
 * deposit shows as a summary that can be edited or removed before the session is opened.
 */
@Component({
  selector: 'app-open-session-deposit-action',
  standalone: true,
  imports: [CurrencyPipe, ButtonComponent, IconComponent, DepositPaymentModalComponent, StationDepositLegendComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '[class.block]': 'visible()', '[class.hidden]': '!visible()' },
  template: `
    @if (visible()) {
      <section
        class="p-3.5 rounded-xl bg-[var(--color-background)] border border-[var(--color-border)]/80 space-y-3"
        aria-labelledby="open-deposit-title"
      >
        <h4 id="open-deposit-title" class="text-xs font-bold uppercase tracking-wider text-[var(--color-text-secondary)]">
          Anticipo de la estación
        </h4>
        <app-station-deposit-legend [legend]="legend()" />
        <p class="text-xs text-[var(--color-text-secondary)]">
          @if (isRequired()) {
            El mínimo es {{ minimumAmount() | currency }}; el cliente puede dejar más.
            @if (!customerIdentified()) {
              <span class="text-[var(--color-error)]"> Identifica al cliente para poder abrir.</span>
            }
          } @else {
            Puedes abrir sin anticipo.
          }
        </p>

        @if (value(); as deposit) {
          <div class="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-[var(--color-surface)] border border-[var(--color-border)]">
            <div class="flex items-center gap-2 min-w-0">
              <app-icon name="check-circle" [size]="16" class="text-[var(--color-success)] shrink-0" />
              <div class="min-w-0">
                <p class="font-mono font-bold text-sm text-[var(--color-text-primary)]">{{ deposit.amount | currency }}</p>
                <p class="text-xs text-[var(--color-text-secondary)] truncate">
                  {{ methodLabel(deposit.method) }}@if (deposit.bank_account_id) { · cuenta bancaria elegida }
                </p>
              </div>
            </div>
            <div class="flex items-center gap-2">
              <app-button variant="outline" size="sm" (clicked)="openModal()">
                <app-icon name="edit" [size]="14" slot="icon" /> Editar
              </app-button>
              <app-button variant="ghost" size="sm" (clicked)="remove()">
                <app-icon name="trash-2" [size]="14" slot="icon" /> Quitar
              </app-button>
            </div>
          </div>
        } @else {
          <app-button variant="outline" size="sm" [fullWidth]="true" (clicked)="openModal()">
            <app-icon name="wallet" [size]="14" slot="icon" /> Registrar anticipo
          </app-button>
        }
      </section>

      <app-deposit-payment-modal
        [(open)]="modalOpen"
        title="Registrar anticipo"
        [subtitle]="station()?.name ?? null"
        [amount]="suggestedAmount()"
        [minimum]="minimumAmount() > 0 ? minimumAmount() : null"
        [customer]="customer()"
        submitLabel="Registrar anticipo"
        (confirmed)="onConfirmed($event)"
      />
    }
  `,
})
export class OpenSessionDepositActionComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly stationsApi = inject(ServiceStationsService);

  readonly station = input<ServiceStation | null>(null);
  /** The customer was identified (a stored customer chosen), required by the "required" policy. */
  readonly customerIdentified = input(false);
  readonly customer = input<DepositModalCustomer>(null);
  /** Two-way bound deposit of the open payload. */
  readonly value = model<OpenSessionDepositValue | null>(null);
  /** Service (and variant) chosen to open: the minimum depends on them. */
  readonly productId = input<number | null>(null);
  readonly variantId = input<number | null>(null);
  /** Two-way: minimum of the deposit quote, so the parent validates with the same number. */
  readonly minimum = model<number | null>(null);

  readonly modalOpen = signal(false);

  readonly visible = computed(() => (this.station()?.deposit_policy ?? 'none') !== 'none');
  readonly isRequired = computed(() => this.station()?.deposit_policy === 'required');
  /** Quoted minimum; until the quote arrives (or when it fails) the station's fixed amount. */
  readonly minimumAmount = computed(() => this.minimum() ?? (Number(this.station()?.deposit_amount ?? 0) || 0));
  /** Amount prefilled in the modal: what was registered, else the minimum, else the station default. */
  readonly suggestedAmount = computed(() => this.value()?.amount ?? this.minimumAmount());

  /** Last quote read, only to explain the deposit (QUI-1283). */
  private readonly quote = signal<DepositQuote | null>(null);
  readonly legend = computed(() => openDepositLegend(this.station(), this.quote(), this.suggestedAmount()));

  private readonly quote$ = new Subject<{ stationId: number; productId: number | null; variantId: number | null }>();

  constructor() {
    // Latest quote wins: a slow answer for a previous service never overwrites the current one.
    this.quote$
      .pipe(
        switchMap((q) =>
          this.stationsApi.getDepositQuote(q.stationId, q.productId, q.variantId).pipe(catchError(() => of<DepositQuote | null>(null))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((quote) => {
        this.quote.set(quote);
        const minimum = quote ? Number(quote.minimum_amount) : NaN;
        this.minimum.set(Number.isFinite(minimum) ? minimum : null);
      });

    // A different station is a new attempt: drop what was registered for the previous one.
    effect(() => {
      this.station();
      untracked(() => {
        this.quote.set(null);
        this.minimum.set(null);
        this.value.set(null);
        this.modalOpen.set(false);
      });
    });

    // The minimum is refreshed when the station, the service or the variant change.
    effect(() => {
      const station = this.station();
      const productId = this.productId();
      const variantId = this.variantId();
      if (!station || !station.deposit_policy || station.deposit_policy === 'none') return;
      untracked(() => this.quote$.next({ stationId: station.id, productId, variantId }));
    });
  }

  protected methodLabel(type: string): string {
    return depositMethodLabel(type);
  }

  openModal(): void {
    this.modalOpen.set(true);
  }

  remove(): void {
    this.value.set(null);
  }

  onConfirmed(input: DepositPaymentInput): void {
    this.value.set(input);
    this.modalOpen.set(false);
  }
}

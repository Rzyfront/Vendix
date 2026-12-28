import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { Subject, exhaustMap, takeUntil, timer } from 'rxjs';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { VexPaymentCheck, VexPaymentCheckMatch, VexPaymentCheckSale, VexUiBlock } from '../../models/vex.models';
import { VexApiService } from '../../services/vex-api.service';
import { VEX_COPY } from '../../vex-copy';

const POLL_MS = 5000;

/**
 * Bloque `payment_check` (QUI-1462): si el pago entró al banco. El bloque solo
 * trae el número de la consulta; la respuesta se lee siempre del servidor, y
 * mientras se espera el aviso del banco se vuelve a preguntar cada 5 segundos.
 * «Aplicar» es la misma validación de Pagos.
 */
@Component({
  selector: 'vendix-vex-payment-check-card',
  standalone: true,
  imports: [ButtonComponent, RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      class="rounded-2xl border border-border bg-surface p-3 flex flex-col gap-3 min-w-0"
      role="group"
      [attr.aria-label]="copy.label"
      [attr.aria-busy]="busy()"
    >
      @if (check(); as c) {
        <p class="text-sm text-text-primary m-0 whitespace-pre-line break-words" aria-live="polite">{{ c.message }}</p>

        @if (chosen(); as sale) {
          <p class="text-sm text-text-secondary m-0">{{ copy.confirm(sale.order_label) }}</p>
          <div class="flex flex-col gap-2 sm:flex-row">
            <app-button class="flex-1" variant="outline" [fullWidth]="true" [disabled]="busy()" (clicked)="chosen.set(null)">
              {{ copy.cancel }}
            </app-button>
            <app-button
              class="flex-1"
              variant="primary"
              [fullWidth]="true"
              [loading]="busy()"
              [showTextWhileLoading]="true"
              [disabled]="busy()"
              (clicked)="apply(sale)"
            >
              {{ busy() ? copy.applying : copy.apply }}
            </app-button>
          </div>
        } @else if (sales().length > 0) {
          <div class="flex flex-col gap-2">
            @for (sale of sales(); track sale.payment_ref) {
              <app-button variant="outline" size="sm" [fullWidth]="true" (clicked)="choose(sale)">
                {{ copy.apply_to(sale.order_label, hour(sale.registered_at)) }}
              </app-button>
            }
          </div>
        } @else if (matches().length > 0) {
          <div class="flex flex-col gap-2">
            @for (match of matches(); track match.occurred_at; let i = $index) {
              <app-button variant="outline" size="sm" [fullWidth]="true" [disabled]="busy()" (clicked)="pick(match)">
                {{ copy.pick(i + 1, hour(match.occurred_at), match.payer_name || match.bank) }}
              </app-button>
            }
          </div>
        }

        @if (error(); as message) {
          <p class="text-xs text-error m-0" role="alert">{{ message }}</p>
        }
        @if (link(); as target) {
          <a class="text-sm text-primary underline self-start" [routerLink]="target.route">{{ target.label }}</a>
        }
      } @else if (load_error()) {
        <p class="text-sm text-error m-0" role="alert">{{ copy.load_failed }}</p>
        <div>
          <app-button variant="outline" size="sm" (clicked)="load()">{{ copy.retry }}</app-button>
        </div>
      } @else {
        <p class="text-sm text-text-secondary m-0" role="status">{{ copy.loading }}</p>
      }
    </section>
  `,
})
export class VexPaymentCheckCardComponent {
  private readonly api = inject(VexApiService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly copy = VEX_COPY.blocks.payment_check;

  readonly block = input.required<VexUiBlock>();

  protected readonly check = signal<VexPaymentCheck | null>(null);
  protected readonly load_error = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly chosen = signal<VexPaymentCheckSale | null>(null);
  /** El pago que hay que abrir para resolver una advertencia. */
  private readonly review_ref = signal<string | null>(null);

  private readonly stop_polling = new Subject<void>();
  private readonly block_check_id = computed(() => Number(this.block().data['check_id']) || 0);
  /** Al elegir uno de varios pagos iguales, la tarjeta sigue con esa consulta. */
  private readonly picked_id = signal<number | null>(null);
  private readonly check_id = computed(() => this.picked_id() ?? this.block_check_id());

  protected readonly sales = computed(() => {
    const c = this.check();
    return c?.outcome === 'answered' && c.can_apply ? c.sale_options : [];
  });

  protected readonly matches = computed(() => {
    const c = this.check();
    return c?.outcome === 'needs_input' && c.reason === 'several_matches' && c.asked_amount ? c.matches : [];
  });

  protected readonly link = computed<{ route: string[]; label: string } | null>(() => {
    const c = this.check();
    const ref = this.review_ref() ?? (c?.outcome === 'answered' ? c.applied_to?.payment_ref : null);
    if (ref) return { route: ['/admin/payments/detail', ref], label: this.copy.open_payment };
    if (c?.outcome === 'needs_input' && (c.reason === 'assistant_off' || c.reason === 'reading_off')) {
      return { route: ['/admin/payments/assistant'], label: this.copy.open_assistant };
    }
    return null;
  });

  constructor() {
    effect(() => {
      this.block_check_id();
      untracked(() => {
        this.picked_id.set(null);
        this.load();
      });
    });
  }

  protected load(): void {
    const id = this.check_id();
    this.stop_polling.next();
    if (!id) {
      this.load_error.set(true);
      return;
    }
    this.load_error.set(false);
    this.api
      .getPaymentCheck(id)
      .pipe(takeUntil(this.stop_polling), takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (check) => {
          this.show(check);
          if (this.isWaiting(check)) this.poll(id);
        },
        error: () => this.load_error.set(true),
      });
  }

  protected choose(sale: VexPaymentCheckSale): void {
    this.error.set('');
    this.chosen.set(sale);
  }

  protected pick(match: VexPaymentCheckMatch): void {
    const c = this.check();
    if (this.busy() || c?.outcome !== 'needs_input' || !c.asked_amount) return;
    this.busy.set(true);
    this.error.set('');
    this.api
      .pickPaymentCheck(c.asked_amount, match.occurred_at)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (check) => {
          this.busy.set(false);
          this.show(check);
          if (check.outcome !== 'answered') return;
          this.picked_id.set(check.check_id);
          if (this.isWaiting(check)) this.poll(check.check_id);
        },
        error: (failure: unknown) => {
          this.busy.set(false);
          this.error.set(parseApiError(failure).userMessage);
        },
      });
  }

  protected apply(sale: VexPaymentCheckSale): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.api
      .applyPaymentCheck(this.check_id(), sale.payment_ref)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (check) => {
          this.busy.set(false);
          this.show(check);
          this.toast.success(this.copy.applied(sale.order_label));
        },
        error: (failure: unknown) => {
          const parsed = parseApiError(failure);
          this.busy.set(false);
          this.chosen.set(null);
          this.error.set(parsed.userMessage);
          this.review_ref.set(parsed.errorCode === 'PAYVAL_CHECK_NEEDS_REVIEW' ? sale.payment_ref : null);
          // Otra persona pudo usarlo: se muestra cómo quedó.
          this.load();
        },
      });
  }

  protected hour(iso: string): string {
    return new Intl.DateTimeFormat('es', panelHour({ hour: '2-digit', minute: '2-digit' })).format(new Date(iso));
  }

  /** Un corte de red no detiene la espera: la siguiente vuelta lo intenta otra vez. */
  private poll(id: number): void {
    timer(POLL_MS, POLL_MS)
      .pipe(
        exhaustMap(() => this.api.getPaymentCheckQuietly(id)),
        takeUntil(this.stop_polling),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((check) => {
        if (!check) return;
        this.show(check);
        if (!this.isWaiting(check)) this.stop_polling.next();
      });
  }

  private show(check: VexPaymentCheck): void {
    this.check.set(check);
    const chosen = this.chosen();
    if (chosen && !this.sales().some((sale) => sale.payment_ref === chosen.payment_ref)) this.chosen.set(null);
  }

  private isWaiting(check: VexPaymentCheck): boolean {
    return check.outcome === 'answered' && !!check.follow_up_until;
  }
}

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
import { RouterLink } from '@angular/router';
import { catchError, concatMap, EMPTY, firstValueFrom, from, Subscription, switchMap, timer } from 'rxjs';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import {
  PAYMENT_AI_ANALYSIS_NO_BALANCE_TEXT,
  paymentAiPollDelays,
  PAYMENT_AI_RETRYING_HINT,
  PAYMENT_AI_RETRYING_TEXT,
  PAYMENT_AI_REUSE_REASON_TEXT,
  PAYMENT_AI_STATUS_HINT,
  PAYMENT_AI_STATUS_TEXT,
  PAYMENT_AI_STATUS_VARIANTS,
  PAYMENT_AI_VERDICT_LABELS,
  PAYMENT_AI_VERDICT_VARIANTS,
  PLANS_ROUTE,
  PaymentAi,
  PaymentAiComparisonRow,
  PaymentAiMatch,
  PaymentAiReuseReason,
  engineFootnote,
  isPaymentAiBusy,
  unreadHint,
} from '../../interfaces/payment-ai.interface';
import { PaymentAiService } from '../../services/payment-ai.service';

const LOCAL_MOMENT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/;

/**
 * A moment read from a receipt. The API sends the store-local clock without a
 * zone (`YYYY-MM-DDTHH:mm` or `YYYY-MM-DD`): it is shown as written, never
 * shifted. A value with an explicit zone goes through the store time zone.
 */
export function formatReceiptMoment(value: string, timezone: string): string {
  const local = LOCAL_MOMENT.exec(value);
  if (local) {
    const [, y, m, d, hh, mm] = local;
    return hh ? `${d}/${m}/${y} ${hh}:${mm}` : `${d}/${m}/${y}`;
  }
  return formatPanelDateTime(value, timezone) || value;
}

export const MATCH_TEXT: Record<PaymentAiMatch, string> = {
  match: 'Coincide',
  diff: 'Difiere',
  unknown: 'Sin dato',
};

export const REANALYZE_CONFIRM_MESSAGE =
  'Se descontará otra vez de tu saldo de IA. ¿Volver a analizar este comprobante?';

/**
 * «Lectura del comprobante» (QUI-1197 F4): lo que la IA leyó del comprobante,
 * comparado con el pago registrado y con el aviso del banco, el veredicto del
 * clasificador y las alertas de reutilización. La IA solo ayuda a revisar: no
 * valida nada. Si el asistente tiene la IA apagada, no muestra nada.
 */
@Component({
  selector: 'app-receipt-ai-reading',
  standalone: true,
  imports: [
    RouterLink,
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    IconComponent,
    SpinnerComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [':host { display: block; } :host(:empty) { display: none; }'],
  template: `
    @if (loading() && !data() && everEnabled()) {
      <app-card [responsive]="true">
        <div class="flex items-center gap-2 text-sm text-text-secondary" aria-live="polite">
          <app-spinner size="sm" /> Cargando la lectura del comprobante…
        </div>
      </app-card>
    } @else if (everEnabled() && loadError(); as message) {
      <app-card [responsive]="true">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <p class="flex items-center gap-2 text-sm text-text-secondary">
            <app-icon name="alert-circle" [size]="16" class="text-warning" /> {{ message }}
          </p>
          <app-button variant="ghost" size="sm" (clicked)="reload()">
            <app-icon slot="icon" name="refresh-cw" [size]="14" />
            Reintentar
          </app-button>
        </div>
      </app-card>
    } @else if (data(); as ai) {
      @if (ai.enabled) {
        <app-card [responsive]="true">
          <div class="flex flex-wrap items-center gap-2 mb-3">
            <h3 class="flex items-center gap-2 text-sm font-bold text-text-primary">
              <app-icon name="scan-search" [size]="16" class="text-primary" /> Lectura del comprobante
            </h3>
            <span class="vx-ai-badge vx-ai-badge--soft"><app-icon name="sparkles" [size]="12" /> IA</span>
            <span class="ml-auto flex items-center gap-2">
              <app-badge [variant]="statusVariant()" size="sm">
                @if (ai.status === 'pending') {
                  <app-icon name="loader-2" [size]="12" [spin]="true" class="mr-1" />
                }
                {{ statusText() }}
              </app-badge>
            </span>
          </div>

          @if (statusHint(); as hint) {
            @if (ai.status === 'no_balance') {
              <app-alert-banner variant="warning" icon="alert-triangle">
                {{ hint }}
                <a bannerActions [routerLink]="plansRoute" class="text-xs font-semibold text-primary hover:underline">
                  Mejorar plan
                </a>
              </app-alert-banner>
            } @else {
              <p class="text-sm text-text-secondary" aria-live="polite">{{ hint }}</p>
            }
          }
          @if (ai.status === 'read' && ai.analysis_status === 'pending') {
            <p class="mt-1 flex items-center gap-2 text-sm text-text-secondary" aria-live="polite">
              <app-icon name="loader-2" [size]="14" [spin]="true" /> {{ ai.retrying ? retryingHint : 'Comparando el comprobante con el pago y el aviso del banco…' }}
            </p>
          }
          @if (busy() && pollExhausted()) {
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <p class="text-xs text-text-secondary">La lectura está tardando más de lo normal.</p>
              <app-button variant="ghost" size="sm" (clicked)="reload()">
                <app-icon slot="icon" name="refresh-cw" [size]="14" />
                Actualizar
              </app-button>
            </div>
          }

          @if (ai.reuse.reused) {
            <app-alert-banner class="mt-3" variant="danger" icon="shield-alert" heading="Este comprobante ya se usó en otro pago">
              <ul class="space-y-1">
                @for (match of ai.reuse.matches; track match.ref + match.reason) {
                  <li class="text-sm">
                    <a [routerLink]="['/admin/payments/detail', match.ref]" class="font-semibold underline">Ver el otro pago</a>
                    · {{ reuseReason(match.reason) }}
                  </li>
                }
              </ul>
            </app-alert-banner>
          }

          @if (ai.receipt?.scheduled) {
            <app-alert-banner class="mt-3" variant="warning" icon="clock">
              Transferencia programada: aún no se ha hecho
            </app-alert-banner>
          }

          @if (ai.receipt?.edit_signals?.length) {
            <div class="mt-3 rounded-xl border border-warning/40 bg-warning/5 p-3">
              <p class="flex items-center gap-1 text-xs font-bold text-warning">
                <app-icon name="alert-triangle" [size]="12" /> Posibles señales de edición
              </p>
              <!-- The model's free text stays out of the screen (it could be steered by the receipt). -->
              <p class="mt-1 text-xs text-text-primary">{{ editSignalsText() }}</p>
            </div>
          }

          @if (ai.comparison.length) {
            <!-- Escritorio: tabla de tres columnas -->
            <div class="mt-4 hidden md:block overflow-x-auto">
              <table class="w-full text-sm" aria-label="Comparación del comprobante">
                <thead>
                  <tr class="text-left text-xs text-text-secondary">
                    <th scope="col" class="py-2 pr-3 font-semibold">Dato</th>
                    <th scope="col" class="py-2 pr-3 font-semibold">Comprobante</th>
                    <th scope="col" class="py-2 pr-3 font-semibold">Pago registrado</th>
                    <th scope="col" class="py-2 pr-3 font-semibold">Aviso del banco</th>
                    <th scope="col" class="py-2 font-semibold"><span class="sr-only">Resultado</span></th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of ai.comparison; track row.field) {
                    <tr class="border-t border-border align-top">
                      <th scope="row" class="py-2 pr-3 text-left font-medium text-text-primary">
                        {{ row.label }}
                        @if (row.note) {
                          <span class="block text-xs font-normal text-text-secondary">{{ row.note }}</span>
                        }
                      </th>
                      <td class="py-2 pr-3 break-words text-text-primary">{{ cell(row, row.receipt) }}</td>
                      <td class="py-2 pr-3 break-words text-text-primary">{{ cell(row, row.payment) }}</td>
                      <td class="py-2 pr-3 break-words text-text-primary">{{ cell(row, row.notice) }}</td>
                      <td class="py-2">
                        <span [class]="'inline-flex items-center gap-1 text-xs font-semibold ' + matchClass(row.match)">
                          <app-icon [name]="matchIcon(row.match)" [size]="14" />
                          {{ matchText(row.match) }}
                        </span>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>

            <!-- Celular: una tarjeta por dato -->
            <ul class="mt-4 space-y-2 md:hidden" aria-label="Comparación del comprobante">
              @for (row of ai.comparison; track row.field) {
                <li class="rounded-xl border border-border p-3">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-bold uppercase tracking-wider text-text-secondary">{{ row.label }}</span>
                    <span [class]="'inline-flex items-center gap-1 text-xs font-semibold ' + matchClass(row.match)">
                      <app-icon [name]="matchIcon(row.match)" [size]="14" />
                      {{ matchText(row.match) }}
                    </span>
                  </div>
                  @if (row.note) {
                    <p class="mt-1 text-xs text-text-secondary">{{ row.note }}</p>
                  }
                  <dl class="mt-2 space-y-1 text-sm">
                    <div class="flex justify-between gap-3">
                      <dt class="text-text-secondary">Comprobante</dt>
                      <dd class="min-w-0 break-words text-right font-medium text-text-primary">{{ cell(row, row.receipt) }}</dd>
                    </div>
                    <div class="flex justify-between gap-3">
                      <dt class="text-text-secondary">Pago registrado</dt>
                      <dd class="min-w-0 break-words text-right font-medium text-text-primary">{{ cell(row, row.payment) }}</dd>
                    </div>
                    <div class="flex justify-between gap-3">
                      <dt class="text-text-secondary">Aviso del banco</dt>
                      <dd class="min-w-0 break-words text-right font-medium text-text-primary">{{ cell(row, row.notice) }}</dd>
                    </div>
                  </dl>
                </li>
              }
            </ul>
          }

          @if (!busy() && ai.verdict; as verdict) {
            <div class="mt-4 rounded-xl border border-border p-3">
              <div class="flex flex-wrap items-center gap-2">
                <span class="text-xs font-bold uppercase tracking-wider text-text-secondary">Veredicto</span>
                <app-badge [variant]="verdictVariant()" size="sm">{{ verdictLabel() }}</app-badge>
              </div>
              <p class="mt-2 text-sm text-text-primary break-words">{{ verdict.explanation }}</p>
              @if (footnote(); as note) {
                <p class="mt-1 text-xs text-text-secondary">{{ note }}</p>
              }
            </div>
          }

          @if (ai.status === 'read' && !busy() && !ai.verdict) {
            @if (ai.analysis_status === 'no_balance') {
              <app-alert-banner class="mt-4" variant="warning" icon="alert-triangle">
                {{ analysisNoBalanceText }}
                <a bannerActions [routerLink]="plansRoute" class="text-xs font-semibold text-primary hover:underline">
                  Mejorar plan
                </a>
              </app-alert-banner>
            } @else if (ai.analysis_status === 'failed') {
              <div class="mt-4 rounded-xl border border-border p-3">
                <p class="flex items-center gap-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
                  <app-icon name="info" [size]="12" /> Análisis solo con reglas
                </p>
                <p class="mt-2 text-sm text-text-primary break-words">
                  {{ ai.rules_explanation || 'Los modelos de IA no respondieron: revisa la comparación antes de validar.' }}
                </p>
                @if (footnote(); as note) {
                  <p class="mt-1 text-xs text-text-secondary">{{ note }}</p>
                }
              </div>
            }
          }

          <div class="mt-4 flex flex-wrap items-center justify-between gap-3">
            <p class="flex min-w-0 flex-1 items-start gap-1 text-xs text-text-secondary">
              <app-icon name="info" [size]="12" class="mt-0.5 shrink-0" />
              La IA solo ayuda a revisar: el comprobante por sí solo nunca valida un pago.
            </p>
            @if (showReanalyze()) {
              <app-button variant="outline" size="sm" [loading]="reanalyzing()" [disabled]="reanalyzing() || (busy() && !pollExhausted())" (clicked)="reanalyze()">
                <app-icon slot="icon" name="refresh-cw" [size]="14" />
                Volver a analizar
              </app-button>
            }
          </div>
        </app-card>
      }
    }
  `,
})
export class ReceiptAiReadingComponent {
  private readonly api = inject(PaymentAiService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly destroyRef = inject(DestroyRef);

  /** Payment ref (`order_payment:12`). */
  readonly paymentRef = input.required<string>();
  /** The person has `store:payments:validate`: only then «Volver a analizar» shows. */
  readonly canValidate = input(false);

  readonly data = signal<PaymentAi | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly reanalyzing = signal(false);
  /** Polling ended while still «Pendiente»: offer «Actualizar» (H10 r1). */
  readonly pollExhausted = signal(false);
  /**
   * Some response said the AI switch is on. Until then, loading and errors
   * render nothing: with the switch off the detail must not change (H12 r1).
   */
  readonly everEnabled = signal(false);
  readonly plansRoute = PLANS_ROUTE;
  readonly retryingHint = PAYMENT_AI_RETRYING_HINT;
  readonly analysisNoBalanceText = PAYMENT_AI_ANALYSIS_NO_BALANCE_TEXT;

  private loadSub?: Subscription;
  private pollSub?: Subscription;

  readonly statusText = computed(() => {
    const ai = this.data();
    if (ai?.status === 'pending' && ai.retrying) return PAYMENT_AI_RETRYING_TEXT;
    return PAYMENT_AI_STATUS_TEXT[ai?.status ?? 'disabled'];
  });
  readonly statusVariant = computed(() => PAYMENT_AI_STATUS_VARIANTS[this.data()?.status ?? 'disabled']);
  readonly statusHint = computed(() => {
    const ai = this.data();
    if (ai?.status === 'pending' && ai.retrying) return PAYMENT_AI_RETRYING_HINT;
    if (ai?.status === 'unread') return unreadHint(ai.unread_reason, this.showReanalyze());
    return PAYMENT_AI_STATUS_HINT[ai?.status ?? 'disabled'];
  });
  /** The API label wins: «Consistente con el pago, sin aviso del banco» (H2 r2). */
  readonly verdictLabel = computed(() => {
    const verdict = this.data()?.verdict;
    return verdict ? verdict.label || PAYMENT_AI_VERDICT_LABELS[verdict.value] : '';
  });
  readonly verdictVariant = computed(() => PAYMENT_AI_VERDICT_VARIANTS[this.data()?.verdict?.value ?? 'INSUFFICIENT_DATA']);
  readonly editSignalsText = computed(() => {
    const count = this.data()?.receipt?.edit_signals?.length ?? 0;
    return count === 1
      ? 'La lectura encontró 1 detalle que podría indicar edición. Revisa el comprobante original antes de validar.'
      : `La lectura encontró ${count} detalles que podrían indicar edición. Revisa el comprobante original antes de validar.`;
  });

  readonly footnote = computed(() => {
    const ai = this.data();
    return ai ? engineFootnote(ai.engine) : '';
  });
  /** Reading or verdict still on its way (H1 r2): keep polling, hide the previous verdict. */
  readonly busy = computed(() => isPaymentAiBusy(this.data()));
  readonly showReanalyze = computed(() => !!this.data()?.can_reanalyze && this.canValidate());

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.stopPolling();
      this.loadSub?.unsubscribe();
    });
    effect(() => {
      const ref = this.paymentRef();
      untracked(() => this.load(ref));
    });
  }

  reload(): void {
    this.load(this.paymentRef());
  }

  private load(ref: string): void {
    this.stopPolling();
    this.loadSub?.unsubscribe();
    this.loading.set(true);
    this.loadError.set(null);
    this.data.set(null);
    this.loadSub = this.api.getPaymentAi(ref).subscribe({
      next: (ai) => {
        this.data.set(ai);
        this.loading.set(false);
        if (ai.enabled) this.everEnabled.set(true);
        if (ai.enabled && isPaymentAiBusy(ai)) this.startPolling(ref);
      },
      error: (error: unknown) => {
        this.loading.set(false);
        this.loadError.set(extractApiErrorMessage(error) || 'No pudimos cargar la lectura del comprobante.');
      },
    });
  }

  async reanalyze(): Promise<void> {
    const ref = this.paymentRef();
    if (this.reanalyzing() || !this.canValidate() || !this.data()?.can_reanalyze) return;
    const ok = await this.dialog.confirm({
      title: 'Volver a analizar',
      message: REANALYZE_CONFIRM_MESSAGE,
      confirmText: 'Volver a analizar',
      cancelText: 'Cancelar',
    });
    if (!ok) return;
    this.reanalyzing.set(true);
    try {
      const result = await firstValueFrom(this.api.reanalyzePayment(ref));
      const current = this.data();
      // The previous verdict is not the result of this new analysis (H1 r2).
      if (current) this.data.set({ ...current, status: result.status, analysis_status: null, verdict: null, retrying: false });
      if (result.status === 'pending') this.startPolling(ref);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error) || 'No se pudo volver a analizar el comprobante.');
    } finally {
      this.reanalyzing.set(false);
    }
  }

  /**
   * While the reading or its verdict is on its way: every 5 s for 2 minutes,
   * then every 30 s up to 10 minutes. `switchMap` ties each request to the
   * polling subscription (H11 r2): stopping or destroying cancels it in flight.
   */
  private startPolling(ref: string): void {
    this.stopPolling();
    this.pollExhausted.set(false);
    this.pollSub = from(paymentAiPollDelays())
      .pipe(
        concatMap((delay) => timer(delay)),
        // A blip on the network keeps polling until the schedule ends.
        switchMap(() => this.api.getPaymentAi(ref).pipe(catchError(() => EMPTY))),
      )
      .subscribe({
        next: (ai) => {
          if (this.paymentRef() !== ref) return;
          this.data.set(ai);
          if (!isPaymentAiBusy(ai)) this.stopPolling();
        },
        complete: () => {
          if (this.paymentRef() === ref && this.busy()) this.pollExhausted.set(true);
        },
      });
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = undefined;
  }

  // ------------------------------------------------------------- vista

  reuseReason(reason: PaymentAiReuseReason): string {
    return PAYMENT_AI_REUSE_REASON_TEXT[reason] ?? reason;
  }

  matchText(match: PaymentAiMatch): string {
    return MATCH_TEXT[match];
  }

  matchIcon(match: PaymentAiMatch): string {
    return match === 'match' ? 'check-circle' : match === 'diff' ? 'x-circle' : 'minus';
  }

  matchClass(match: PaymentAiMatch): string {
    return match === 'match' ? 'text-success' : match === 'diff' ? 'text-error' : 'text-text-secondary';
  }

  /** Value of a comparison cell with the format of its field. */
  cell(row: PaymentAiComparisonRow, value: string | number | null): string {
    if (value === null || value === undefined || value === '') return '—';
    switch (row.field) {
      case 'amount':
        return Number.isFinite(Number(value)) ? this.currency.format(Number(value)) : String(value);
      case 'occurred_at':
        return formatReceiptMoment(String(value), this.storeSettings.timezone());
      case 'destination_account_last4':
        return `···${value}`;
      default:
        return String(value);
    }
  }
}

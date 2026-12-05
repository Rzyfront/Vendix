import { Component, DestroyRef, computed, inject, input, model, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonComponent, ModalComponent, ToastService } from '../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { WompiCheckoutService, WompiWidgetConfig } from '../../../../core/services/wompi-checkout.service';
import { OrgSubscriptionsService } from '../../organization/subscriptions/services/org-subscriptions.service';
import { isApiPlan } from '../../../../core/services/plan-intent.util';
import type { PartnerPlan } from '../interfaces/partner.interface';

interface PlanTerms {
  text: string;
  version: number;
}

/** Charge of `organization/subscriptions/checkout/preview` (what the backend bills). */
interface CheckoutPreview {
  invoice?: { total?: string | number | null } | null;
  proration?: { proration_amount?: string | number | null } | null;
  free_plan?: { plan?: { effective_price?: string | number | null } | null } | null;
  terms?: { text?: unknown; version?: unknown } | null;
}

/** `subscription_billing_cycle_enum` → «al año», «al mes»… */
export const CYCLE_LABEL: Record<string, string> = {
  monthly: 'al mes',
  quarterly: 'al trimestre',
  semiannual: 'al semestre',
  annual: 'al año',
  lifetime: 'pago único',
};

/** Shown before the commit sends `no_refund_acknowledged` (same rule as the checkout). */
export const NO_REFUND_NOTICE =
  'Los pagos de la suscripción no son reembolsables: si das de baja el comercio o cambias de plan, no se devuelve el tiempo que quede del periodo.';

/**
 * Amount the backend will charge, from the preview: the invoice total (with
 * tax, coupon and renewal), else the proration amount, else the free plan
 * price. Null when the preview has no charge figure.
 */
export function previewChargeAmount(preview: CheckoutPreview | null | undefined): number | null {
  const raw =
    preview?.invoice?.total ??
    preview?.proration?.proration_amount ??
    preview?.free_plan?.plan?.effective_price ??
    null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pay (or renew) the API plan of one comercio (S6, H7, H9, K9). Reuses the
 * organization checkout (`organization/subscriptions/checkout/*`, which asks
 * for the plan terms) and the Wompi widget. The partner pays; the comercio
 * never does (D11).
 */
@Component({
  selector: 'app-pay-merchant-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent],
  template: `
    <app-modal [(isOpen)]="isOpen" [title]="title()" size="md" (opened)="load()" (cancel)="close()">
      <div class="space-y-4 p-1">
        @if (loading()) {
          <p class="text-sm text-text-secondary">Cargando el plan…</p>
        } @else if (plan(); as p) {
          <div class="rounded-2xl border border-border p-4" data-testid="pay-merchant-plan">
            <p class="font-semibold text-text-primary">{{ p.name }}</p>
            @if (price()) {
              <p class="mt-1 text-2xl font-bold text-primary" data-testid="pay-merchant-amount">
                {{ price() }} <span class="text-sm font-medium text-text-secondary">{{ cycle() }}</span>
              </p>
              <p class="text-xs text-text-secondary">Total a pagar hoy.</p>
            }
            <ul class="mt-2 space-y-1 text-sm text-text-secondary">
              <li>{{ taxLabel() }}</li>
              <li>Emisión ilimitada: sin tope de documentos.</li>
              <li>Lo pagas tú, el aliado; el comercio no recibe cobros de Vendix.</li>
            </ul>
          </div>

          <div class="space-y-2" data-testid="pay-merchant-no-refund">
            <p class="text-sm text-text-secondary">{{ noRefundNotice }}</p>
            <label class="flex items-start gap-2 text-sm text-text-primary">
              <input type="checkbox" [checked]="noRefundAccepted()" (change)="toggleNoRefund($event)" />
              Entiendo que el pago no es reembolsable
            </label>
          </div>

          @if (terms(); as t) {
            <div class="space-y-2" data-testid="pay-merchant-terms">
              <p class="text-sm font-medium text-text-primary">Términos y condiciones del plan</p>
              <div class="max-h-40 overflow-y-auto whitespace-pre-line rounded-xl border border-border p-3 text-xs text-text-secondary">{{ t.text }}</div>
              <label class="flex items-start gap-2 text-sm text-text-primary">
                <input type="checkbox" [checked]="termsAccepted()" (change)="toggleTerms($event)" />
                Acepto los términos y condiciones del plan
              </label>
            </div>
          }
        } @else if (!error()) {
          <p class="text-sm text-text-secondary">No hay un plan de Vendix Factura API disponible.</p>
        }

        @if (error(); as message) {
          <p class="rounded-xl border border-border bg-error/10 px-3 py-2 text-sm text-error" role="alert">
            {{ message }}
          </p>
        }
      </div>

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="close()">Cancelar</app-button>
        <app-button
          variant="primary"
          [loading]="submitting()"
          [disabled]="!canPay()"
          (clicked)="pay()"
        >
          {{ payLabel() }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class PayMerchantModalComponent {
  private readonly orgSubs = inject(OrgSubscriptionsService);
  private readonly wompi = inject(WompiCheckoutService);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly storeId = input.required<number>();
  readonly merchantName = input<string>('');
  readonly renewal = input(false);
  readonly isOpen = model(false);
  /** Emitted after the widget closes or the payment settles: reload the ficha. */
  readonly settled = output<'approved' | 'pending' | 'declined' | 'closed' | 'free'>();

  readonly loading = signal(false);
  readonly submitting = signal(false);
  readonly error = signal<string | null>(null);
  readonly plan = signal<PartnerPlan | null>(null);
  readonly terms = signal<PlanTerms | null>(null);
  readonly termsAccepted = signal(false);
  readonly noRefundAccepted = signal(false);
  /** Charge returned by the checkout preview; the button and card show it. */
  readonly amount = signal<number | null>(null);
  readonly noRefundNotice = NO_REFUND_NOTICE;

  readonly title = computed(() =>
    `${this.renewal() ? 'Renovar' : 'Pagar'} ${this.merchantName() || 'comercio'}`,
  );
  readonly price = computed(() => {
    const amount = this.amount();
    return this.plan() && amount !== null ? this.currency.format(amount) : '';
  });
  readonly payLabel = computed(() => (this.price() ? `Pagar ${this.price()}` : 'Pagar'));
  readonly cycle = computed(() => CYCLE_LABEL[this.plan()?.billing_cycle ?? ''] ?? '');
  readonly taxLabel = computed(() => {
    const rate = Number(this.plan()?.tax_rate_pct ?? 0) || 0;
    return rate > 0 ? `Incluye IVA del ${rate} %.` : 'Sin IVA.';
  });
  readonly canPay = computed(
    () =>
      !!this.plan() &&
      !this.loading() &&
      !this.submitting() &&
      this.amount() !== null &&
      this.noRefundAccepted() &&
      (!this.terms() || this.termsAccepted()),
  );

  load(): void {
    this.currency.loadCurrency();
    this.loading.set(true);
    this.error.set(null);
    this.plan.set(null);
    this.terms.set(null);
    this.termsAccepted.set(false);
    this.noRefundAccepted.set(false);
    this.amount.set(null);
    this.orgSubs
      .getPlans(this.storeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          // Explicit filter of the partner app: only the API plan is paid here.
          const plans = ((res?.data ?? []) as PartnerPlan[]).filter((p) => isApiPlan(p));
          const plan = plans.find((p) => p.is_current) ?? plans[0] ?? null;
          this.plan.set(plan);
          if (plan) this.loadTerms(plan.id);
          else this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.error.set(err?.error?.message || 'No se pudo cargar el plan');
        },
      });
  }

  private loadTerms(planId: number): void {
    this.orgSubs
      .previewPlanChange(this.storeId(), planId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const preview = (res?.data ?? null) as CheckoutPreview | null;
          const t = preview?.terms;
          const text = typeof t?.text === 'string' ? t.text.trim() : '';
          this.terms.set(text ? { text, version: Number(t?.version) || 0 } : null);
          this.amount.set(previewChargeAmount(preview));
          if (this.amount() === null) this.error.set('No se pudo calcular el valor a pagar');
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.error.set(err?.error?.message || 'No se pudo preparar el pago');
        },
      });
  }

  toggleTerms(event: Event): void {
    this.termsAccepted.set(!!(event.target as HTMLInputElement | null)?.checked);
  }

  toggleNoRefund(event: Event): void {
    this.noRefundAccepted.set(!!(event.target as HTMLInputElement | null)?.checked);
  }

  close(): void {
    this.isOpen.set(false);
  }

  pay(): void {
    const plan = this.plan();
    if (!plan || !this.canPay()) return;
    const terms = this.terms();
    this.submitting.set(true);
    this.error.set(null);
    this.orgSubs
      .commitPlanChange(this.storeId(), plan.id, {
        returnUrl: typeof window !== 'undefined' ? window.location.href : undefined,
        // Sent only after the partner read and checked the no-refund policy.
        no_refund_acknowledged: true,
        no_refund_acknowledged_at: new Date().toISOString(),
        ...(terms ? { terms_accepted: true, terms_version: terms.version } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const widget = res?.data?.widget as WompiWidgetConfig | null | undefined;
          if (!widget) {
            this.submitting.set(false);
            this.close();
            this.settled.emit('free');
            return;
          }
          void this.openWidget(widget);
        },
        error: (err) => {
          this.submitting.set(false);
          this.error.set(err?.error?.message || 'No se pudo iniciar el pago');
        },
      });
  }

  /** Each widget callback is terminal and exclusive (WompiCheckoutService). */
  private async openWidget(widget: WompiWidgetConfig): Promise<void> {
    const finish = (outcome: 'approved' | 'pending' | 'declined' | 'closed') => {
      this.submitting.set(false);
      this.close();
      this.settled.emit(outcome);
    };
    await this.wompi.openWidget(widget, {
      onApproved: () => {
        this.toast.info('Pago recibido. Verificando la confirmación…');
        finish('approved');
      },
      onPending: () => {
        this.toast.info('Pago pendiente de confirmación.');
        finish('pending');
      },
      onDeclined: () => {
        this.toast.error('El pago fue rechazado. Intenta con otro método de pago.');
        finish('declined');
      },
      onClosed: () => finish('closed'),
      onError: () => {
        this.submitting.set(false);
        this.error.set('No se pudo abrir el pago. Intenta de nuevo.');
      },
    });
  }
}

import { Component, DestroyRef, computed, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  StickyHeaderComponent,
  ToastService,
} from '../../../../shared/components/index';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import type { MerchantDetail } from '../interfaces/partner.interface';
import { PayMerchantModalComponent } from './pay-merchant-modal.component';
import {
  expiryNotice,
  formatCutoff,
  merchantStatus,
  PAY_TO_EMIT_NOTICE,
} from './merchant-status.util';

const TAX_REGIME_LABEL: Record<string, string> = {
  COMUN: 'Responsable de IVA (régimen común)',
  SIMPLIFICADO: 'No responsable de IVA (simplificado)',
  GRAN_CONTRIBUYENTE: 'Gran contribuyente',
};

/**
 * Ficha of one comercio (S4, S6, H5, H11): everything of the comercio in one
 * place, the holistic view of the organization panel (I4). Fiscal data and
 * the API plan subscription here; DIAN, keys and documents join in their PRs.
 */
@Component({
  selector: 'app-partner-merchant-detail-page',
  standalone: true,
  imports: [
    StickyHeaderComponent,
    CardComponent,
    BadgeComponent,
    ButtonComponent,
    AlertBannerComponent,
    PayMerchantModalComponent,
    RouterLink,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        [title]="merchant()?.name || 'Comercio'"
        [subtitle]="nitLabel()"
        icon="store"
        [showBackButton]="true"
        backRoute="/admin/merchants"
      />

      @if (loading() && !merchant()) {
        <p class="p-4 text-sm text-text-secondary">Cargando comercio…</p>
      }

      @if (loadError(); as message) {
        @if (!merchant()) {
          <div class="p-2 md:p-4" data-testid="merchant-load-error">
            <app-card>
              <div class="space-y-3 text-sm">
                <p class="font-medium text-text-primary" role="alert">{{ message }}</p>
                <a
                  routerLink="/admin/merchants"
                  class="inline-block font-medium text-primary underline"
                  data-testid="merchant-back-link"
                >
                  Volver a Comercios
                </a>
              </div>
            </app-card>
          </div>
        }
      }

      @if (merchant(); as m) {
        <div class="space-y-4 p-2 md:p-4">
          @if (payNotice()) {
            <app-alert-banner variant="warning" icon="alert-triangle" data-testid="merchant-pay-notice">
              {{ payNotice() }}
            </app-alert-banner>
          }
          @if (expiry(); as notice) {
            <app-alert-banner variant="danger" icon="calendar-clock" data-testid="merchant-expiry-notice">
              {{ notice }}
            </app-alert-banner>
          }

          <div class="grid gap-4 md:grid-cols-2">
            <app-card title="Datos fiscales">
              <dl class="grid grid-cols-1 gap-3 text-sm" data-testid="merchant-fiscal">
                <div><dt class="text-text-secondary">Razón social</dt><dd class="font-medium text-text-primary">{{ m.fiscal.legal_name || m.name }}</dd></div>
                <div><dt class="text-text-secondary">NIT</dt><dd class="font-medium text-text-primary">{{ nitLabel() }}</dd></div>
                <div><dt class="text-text-secondary">Régimen</dt><dd class="font-medium text-text-primary">{{ regimeLabel() }}</dd></div>
                <div><dt class="text-text-secondary">Correo</dt><dd class="font-medium text-text-primary">{{ m.fiscal.email || '—' }}</dd></div>
                <div><dt class="text-text-secondary">Celular</dt><dd class="font-medium text-text-primary">{{ m.fiscal.phone || '—' }}</dd></div>
              </dl>
            </app-card>

            <app-card title="Suscripción">
              <div class="space-y-3 text-sm" data-testid="merchant-subscription">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-medium text-text-primary">
                    {{ m.subscription?.plan_name || 'Vendix Factura API' }}
                  </span>
                  <app-badge [variant]="status().variant" size="sm">{{ status().label }}</app-badge>
                </div>
                <div>
                  <p class="text-text-secondary">Corte (fecha y hora)</p>
                  <p class="font-medium text-text-primary" data-testid="merchant-cutoff">{{ cutoff() }}</p>
                </div>
                <p class="text-text-secondary">Emisión ilimitada: sin tope de documentos.</p>
                @if (status().tone === 'warning') {
                  <p class="text-text-secondary">
                    Estamos esperando la confirmación del pago. Actualiza en unos minutos; si no lo terminaste, reintenta el pago.
                  </p>
                  <div class="flex flex-wrap gap-2">
                    <app-button
                      variant="primary"
                      size="sm"
                      data-testid="merchant-retry-pay-button"
                      (clicked)="payOpen.set(true)"
                    >
                      Reintentar el pago
                    </app-button>
                    <app-button variant="outline" size="sm" (clicked)="load()">Actualizar</app-button>
                  </div>
                } @else if (canPay()) {
                  <app-button
                    variant="primary"
                    size="sm"
                    data-testid="merchant-pay-button"
                    (clicked)="payOpen.set(true)"
                  >
                    {{ isRenewal() ? 'Renovar suscripción' : 'Pagar suscripción' }}
                  </app-button>
                } @else if (status().tone === 'active') {
                  <p class="text-text-secondary" data-testid="merchant-renew-later">
                    La renovación se habilita aquí al llegar el corte. Mientras tanto el comercio sigue pagado y emitiendo.
                  </p>
                }
              </div>
            </app-card>

            <app-card title="Llaves">
              <div class="space-y-3 text-sm" data-testid="merchant-keys">
                <p class="text-text-secondary">
                  Las llaves con las que el sistema del comercio emite por la API. Las de prueba
                  solo devuelven documentos simulados, sin validez fiscal.
                </p>
                <app-button
                  variant="outline"
                  size="sm"
                  data-testid="merchant-keys-link"
                  (clicked)="openKeys()"
                >
                  Ver llaves
                </app-button>
              </div>
            </app-card>
          </div>
        </div>

        <app-pay-merchant-modal
          [(isOpen)]="payOpen"
          [storeId]="m.id"
          [merchantName]="m.name"
          [renewal]="isRenewal()"
          (settled)="onSettled()"
        />
      }
    </div>
  `,
})
export class PartnerMerchantDetailPageComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly merchants = inject(PartnerMerchantsService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly merchant = signal<MerchantDetail | null>(null);
  readonly loading = signal(false);
  readonly payOpen = signal(false);
  /** Shown instead of the ficha when it cannot be loaded (404: not this partner's). */
  readonly loadError = signal<string | null>(null);

  readonly status = computed(() => {
    const m = this.merchant();
    return merchantStatus(
      m?.subscription?.state ?? m?.status_label,
      m?.subscription?.current_period_end,
    );
  });
  readonly cutoff = computed(() => formatCutoff(this.merchant()?.subscription?.current_period_end));
  readonly nitLabel = computed(() => {
    const f = this.merchant()?.fiscal;
    if (!f?.nit) return '';
    return `NIT ${f.dv ? `${f.nit}-${f.dv}` : f.nit}`;
  });
  readonly regimeLabel = computed(() => {
    const r = this.merchant()?.fiscal.tax_regime;
    return r ? (TAX_REGIME_LABEL[r] ?? r) : '—';
  });
  /** K9: not paid → it cannot emit yet. */
  readonly payNotice = computed(() => {
    const m = this.merchant();
    if (!m || !m.requires_payment) return null;
    const tone = this.status().tone;
    return tone === 'pending' || tone === 'warning' ? PAY_TO_EMIT_NOTICE : null;
  });
  /** K6: 7 days or less to the cut-off (or already past it). */
  readonly expiry = computed(() => {
    const sub = this.merchant()?.subscription;
    return expiryNotice(sub?.state, sub?.current_period_end);
  });
  /**
   * Pay or renew only when the comercio is not inside a paid period: without
   * a plan or lapsed (grace, `expired`, `suspended`, or `active` past its
   * cut-off). `organization/subscriptions` has no early renewal: its commit
   * on an `active` subscription is a plan change that moves it to
   * `pending_payment`, which stops a paid comercio from emitting (A5). So a
   * paid comercio gets no pay action until its cut-off (DECISIONES.md).
   */
  readonly canPay = computed(() => {
    const tone = this.status().tone;
    return tone === 'pending' || tone === 'error';
  });
  /** A paid period existed and lapsed → «Renovar». */
  readonly isRenewal = computed(() => this.status().tone === 'error');

  private get id(): number {
    return Number(this.route.snapshot.paramMap.get('id'));
  }

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.merchants
      .get(this.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.merchant.set(res.data ?? null);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          const message =
            err?.status === 404
              ? 'No encontramos este comercio en tu cuenta.'
              : err?.error?.message || 'No se pudo cargar el comercio';
          this.loadError.set(message);
          this.toast.error(message);
        },
      });
  }

  onSettled(): void {
    this.load();
  }

  openKeys(): void {
    void this.router.navigate(['/admin/keys'], { queryParams: { store: this.id } });
  }
}

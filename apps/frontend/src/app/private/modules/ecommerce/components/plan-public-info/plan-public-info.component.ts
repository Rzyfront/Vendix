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
import { catchError, of } from 'rxjs';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { CurrencyFormatService, CurrencyPipe } from '../../../../../shared/pipes/currency';
import { planPaxRangeText } from '../../../../../shared/utils/plan-quote.util';
import { formatDurationUnitShort } from '../../../../../shared/utils/duration-unit.util';
import { TenantFacade } from '../../../../../core/store/tenant/tenant.facade';
import {
  formatItineraryDate,
  formatPlanDuration,
} from '../../../../../shared/utils/plan-itinerary.util';
import { CatalogService, PublicServicePlan } from '../../services/catalog.service';
import { formatArrivalTime } from '../../../store/reservations/utils/service-duration.util';

/**
 * Ficha pública de un plan de varios días (QUI-1060 F2) dentro del detalle del
 * servicio: duración, hora de llegada, próximas fechas de inicio (sin conteo de cupos,
 * QUI-1090 P4), cómo se cobra (por persona o por paquete),
 * incluye / no incluye / recomendaciones e itinerario por día. El plan se agenda con
 * el botón «Agendar» del detalle; aquí el contacto es solo secundario («¿Dudas?»).
 */
@Component({
  selector: 'app-plan-public-info',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent, CurrencyPipe],
  template: `
    @if (plan(); as plan) {
      <section class="plan-info flex flex-col gap-4 my-3" data-testid="plan-public-info">
        <div class="flex flex-wrap gap-x-4 gap-y-1 text-sm text-text-primary">
          <span class="inline-flex items-center gap-1">
            <app-icon name="calendar" [size]="14" />
            {{ duration() }}
          </span>
          @if (arrival(); as time) {
            <span class="inline-flex items-center gap-1" data-testid="plan-arrival-time">
              <app-icon name="clock" [size]="14" />
              Hora de llegada: {{ time }}
            </span>
          }
          @if (groupLabel()) {
            <span class="inline-flex items-center gap-1">
              <app-icon name="users" [size]="14" />
              {{ groupLabel() }}
            </span>
          }
        </div>

        @if (priceText(); as price) {
          <div class="info-section">
            <h4 class="info-label">Precio</h4>
            <p class="text-sm font-semibold text-text-primary" data-testid="plan-price-mode">{{ price }}</p>
          </div>
        }

        @if (plan.departure_mode !== 'on_demand') {
          <div class="info-section">
            <h4 class="info-label">Próximas fechas de inicio</h4>
            @if (plan.departures.length === 0) {
              <p class="text-sm text-text-secondary">No hay fechas programadas por ahora.</p>
            } @else {
              <ul class="flex flex-col gap-1 text-sm">
                @for (dep of plan.departures; track dep.departure_date) {
                  <li class="flex flex-wrap justify-between gap-x-3 border-b border-border py-1 last:border-b-0">
                    <span class="text-text-primary" data-testid="plan-departure">
                      {{ formatDate(dep.departure_date) }}@if (dep.departure_time) { · {{ dep.departure_time }}}
                    </span>
                    @if (dep.price != null) {
                      <span class="text-text-secondary" data-testid="plan-departure-price">{{ dep.final_price ?? dep.price | currency }}@if (plan.price_mode === 'per_person') { por persona}</span>
                    }
                  </li>
                }
              </ul>
            }
          </div>
        }
        @if (plan.departure_mode !== 'fixed') {
          <p class="text-sm text-text-secondary">También puedes elegir tu propia fecha de inicio.</p>
        }

        @if (plan.includes) {
          <div class="info-section">
            <h4 class="info-label">Incluye</h4>
            <p class="text-sm text-text-primary whitespace-pre-line">{{ plan.includes }}</p>
          </div>
        }
        @if (plan.excludes) {
          <div class="info-section">
            <h4 class="info-label">No incluye</h4>
            <p class="text-sm text-text-primary whitespace-pre-line">{{ plan.excludes }}</p>
          </div>
        }
        @if (plan.recommendations) {
          <div class="info-section">
            <h4 class="info-label">Recomendaciones</h4>
            <p class="text-sm text-text-primary whitespace-pre-line">{{ plan.recommendations }}</p>
          </div>
        }

        @if (plan.itinerary.length > 0) {
          <div class="info-section">
            <h4 class="info-label">Itinerario</h4>
            <ol class="flex flex-col gap-3">
              @for (day of plan.itinerary; track day.day_number) {
                <li>
                  <p class="text-sm font-semibold text-text-primary">Día {{ day.day_number }}</p>
                  <ul class="mt-1 flex flex-col gap-1 border-l-2 border-border pl-3">
                    @for (act of day.activities; track $index) {
                      <li class="text-sm">
                        @if (act.start_time) {
                          <span class="text-text-secondary">{{ act.start_time }} · </span>
                        }
                        <span class="text-text-primary">{{ act.title }}</span>
                        @if (act.description) {
                          <p class="text-xs text-text-secondary whitespace-pre-line">{{ act.description }}</p>
                        }
                      </li>
                    }
                  </ul>
                </li>
              }
            </ol>
          </div>
        }

        @if (whatsappUrl() || supportEmail()) {
          <p class="text-sm text-text-secondary" data-testid="plan-contact">
            ¿Dudas?
            @if (whatsappUrl(); as url) {
              <a [href]="url" target="_blank" rel="noopener" class="font-semibold text-primary underline">
                Escríbenos por WhatsApp
              </a>
            } @else if (supportEmail(); as email) {
              <a
                [href]="'mailto:' + email + '?subject=' + mailSubject()"
                class="font-semibold text-primary underline"
              >
                Escríbenos a {{ email }}
              </a>
            }
          </p>
        }
      </section>
    }
  `,
})
export class PlanPublicInfoComponent {
  private readonly catalog = inject(CatalogService);
  private readonly tenant = inject(TenantFacade);
  private readonly destroyRef = inject(DestroyRef);
  private readonly currencyFormat = inject(CurrencyFormatService);

  readonly productId = input.required<number>();
  readonly productName = input('');
  /** `service_arrival_time` (HH:mm) of the service; shown as «Hora de llegada: 6:00 a. m.». */
  readonly arrivalTime = input<string | null | undefined>(null);
  readonly arrival = computed(() => formatArrivalTime({ service_arrival_time: this.arrivalTime() }));

  readonly plan = signal<PublicServicePlan | null>(null);
  readonly supportEmail = signal<string | null>(null);

  readonly storeName = computed(() => this.tenant.domainConfig()?.store_name ?? '');
  readonly duration = computed(() => {
    const p = this.plan();
    if (!p) return '';
    if (!p.is_multi_day && p.duration_minutes && p.duration_unit && p.duration_unit !== 'day') {
      return p.duration_unit === 'hour'
        ? formatDurationUnitShort(p.duration_minutes, 'hour')
        : `${p.duration_minutes} min`;
    }
    return formatPlanDuration(p.duration_days, p.duration_nights);
  });
  /** «$850.000 por persona» / «$850.000 el paquete, de 2 a 10 personas». */
  readonly priceText = computed(() => {
    const p = this.plan();
    if (!p || p.base_price == null) return '';
    // What checkout charges: the plan price with its taxes (same as the quote's `final_price`).
    const money = this.currencyFormat.format(p.final_price ?? p.base_price);
    if (p.price_mode === 'per_person') return `${money} por persona`;
    const range = planPaxRangeText(p.min_pax, p.max_pax);
    return range ? `${money} el paquete, ${range}` : `${money} el paquete`;
  });
  readonly groupLabel = computed(() => {
    const p = this.plan();
    if (!p || (p.min_pax == null && p.max_pax == null)) return '';
    if (p.min_pax != null && p.max_pax != null) return `Grupos de ${p.min_pax} a ${p.max_pax} personas`;
    return p.min_pax != null ? `Grupos desde ${p.min_pax} personas` : `Grupos hasta ${p.max_pax} personas`;
  });

  private readonly message = computed(
    () => `Hola, quiero información del plan «${this.productName()}».`,
  );
  readonly mailSubject = computed(() => encodeURIComponent(`Plan ${this.productName()}`));
  readonly whatsappUrl = computed(() => {
    const phone = (
      this.tenant.domainConfig()?.customConfig?.ecommerce?.checkout?.whatsapp_number || ''
    ).replace(/\D/g, '');
    return phone ? `https://wa.me/${phone}?text=${encodeURIComponent(this.message())}` : null;
  });

  constructor() {
    effect(() => {
      const id = this.productId();
      untracked(() => this.load(id));
    });
  }

  formatDate(date: string): string {
    return formatItineraryDate(date);
  }

  private load(id: number): void {
    this.catalog
      .getServicePlan(id)
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((plan) => {
        this.plan.set(plan);
        if (plan && !this.whatsappUrl()) this.loadSupportEmail();
      });
  }

  /** Sin WhatsApp: el correo de soporte que la tienda publica en su pie de página. */
  private loadSupportEmail(): void {
    this.catalog
      .getPublicConfig()
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        const email = res?.data?.ecommerce?.footer?.store_info?.support_email;
        this.supportEmail.set(typeof email === 'string' && email.trim() ? email.trim() : null);
      });
  }
}

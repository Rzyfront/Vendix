import { Component, computed, inject, signal } from '@angular/core';

import {
  BadgeComponent,
  ButtonComponent,
  CardComponent,
  IconComponent,
} from '../../../../../../shared/components';
import { formatPanelDateTime } from '../../../../../../shared/utils/date.util';
import { ActivatePlanModalComponent } from '../../../subscriptions/components/activate-plan-modal/activate-plan-modal.component';
import { GiveRewardModalComponent } from '../../../subscriptions/components/give-reward-modal/give-reward-modal.component';
import { StoreCouponModalComponent } from '../../../subscriptions/components/store-coupon-modal/store-coupon-modal.component';
import { TenantContextStore } from '../../state/tenant-context.store';
import { TenantAiAgentsCardComponent } from '../agents/tenant-ai-agents-card.component';

const STATE_LABELS: Record<string, string> = {
  trial: 'Prueba',
  active: 'Activa',
  grace_soft: 'En gracia',
  grace_hard: 'En gracia',
  suspended: 'Suspendida',
  blocked: 'Bloqueada',
  cancelled: 'Cancelada',
  expired: 'Expirada',
  pending_payment: 'Pendiente de pago',
  draft: 'Borrador',
  no_plan: 'Sin plan',
};

/**
 * Pestaña Suscripción de la ficha: estado de la suscripción de la tienda y lo
 * que se puede hacer con ella (QUI-1531): vender, renovar o cambiar el plan,
 * agregar un cupón y dar una recompensa. La suscripción se factura por tienda,
 * así que en una organización solo explica dónde verla.
 */
@Component({
  selector: 'app-tenant-subscription',
  standalone: true,
  imports: [
    ActivatePlanModalComponent,
    BadgeComponent,
    ButtonComponent,
    CardComponent,
    GiveRewardModalComponent,
    IconComponent,
    StoreCouponModalComponent,
    TenantAiAgentsCardComponent,
  ],
  template: `
    <app-card [responsive]="true">
      <div class="space-y-4">
        @if (subscription(); as sub) {
          <header class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
              <h2 class="text-base font-semibold text-text-primary">
                {{ sub.plan?.name ?? 'Sin plan asignado' }}
              </h2>
              @if (sub.plan?.code) {
                <p class="mt-0.5 text-xs text-text-secondary">{{ sub.plan?.code }}</p>
              }
            </div>
            <app-badge [variant]="isActive() ? 'success' : 'neutral'" size="sm">
              {{ stateLabel() }}
            </app-badge>
          </header>
        } @else {
          <div class="flex flex-col items-center gap-3 py-6 text-center">
            <app-icon name="credit-card" [size]="22" class="text-text-secondary"></app-icon>
            <h2 class="text-base font-semibold text-text-primary">Sin suscripción</h2>
            <p class="max-w-md text-sm text-text-secondary">{{ emptyReason() }}</p>
          </div>
        }

        @if (store(); as current) {
          <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <app-button variant="primary" (clicked)="open.set('plan')">
              <app-icon slot="icon" name="credit-card" [size]="16"></app-icon>
              Vender, renovar o cambiar plan
            </app-button>
            @if (subscription()) {
              <app-button variant="outline" (clicked)="open.set('coupon')">
                <app-icon slot="icon" name="tag" [size]="16"></app-icon>
                Agregar cupón
              </app-button>
              <app-button
                variant="outline"
                [disabled]="!canReward()"
                (clicked)="open.set('reward')"
              >
                <app-icon slot="icon" name="gift" [size]="16"></app-icon>
                Dar recompensa
              </app-button>
            }
          </div>
          @if (subscription() && !canReward()) {
            <p class="text-xs text-text-secondary">
              {{
                isDisabledStore()
                  ? 'Esta tienda está desactivada: no se le pueden dar recompensas.'
                  : 'Las recompensas son solo para tiendas con suscripción activa.'
              }}
            </p>
          }

          <app-activate-plan-modal
            [isOpen]="open() === 'plan'"
            (isOpenChange)="onPlanModal($event)"
            [storeId]="current.id"
            [storeName]="current.name"
            (activated)="hasNewPlan.set(true)"
          />
          @if (open() === 'coupon') {
            <app-store-coupon-modal
              [store]="current"
              (closed)="open.set(null)"
              (applied)="refresh()"
            />
          }
          @if (open() === 'reward') {
            <app-give-reward-modal
              [store]="current"
              (closed)="open.set(null)"
              (granted)="refresh()"
            />
          }
        }

        @if (subscription(); as sub) {
          @if (gift(); as text) {
            <p class="flex items-center gap-2 text-sm text-text-primary">
              <app-icon name="gift" [size]="16"></app-icon>
              {{ text }}
            </p>
          }
          <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            @for (row of facts(); track row.label) {
              <div class="rounded-lg border border-border bg-background p-3">
                <p class="text-xs font-medium text-text-secondary">{{ row.label }}</p>
                <p class="mt-1 text-sm font-semibold text-text-primary">{{ row.value }}</p>
              </div>
            }
          </div>

          @if (sub.lock_reason) {
            <div class="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3">
              <app-icon
                name="alert-triangle"
                [size]="16"
                class="mt-0.5 flex-shrink-0 text-red-600"
              ></app-icon>
              <p class="text-xs text-red-900">Bloqueo activo: {{ sub.lock_reason }}</p>
            </div>
          }
        }
      </div>
    </app-card>
    @if (!isOrganization()) {
      <app-tenant-ai-agents-card class="mt-3 block md:mt-4" />
    }
  `,
})
export class TenantSubscriptionComponent {
  private readonly context = inject(TenantContextStore);
  protected readonly isOrganization = this.context.isOrganization;
  protected readonly subscription = this.context.subscription;

  /** Ventana abierta. */
  protected readonly open = signal<'plan' | 'coupon' | 'reward' | null>(null);
  protected readonly hasNewPlan = signal(false);

  protected readonly store = computed(() => {
    const id = this.context.tenantId();
    if (id === null || this.isOrganization()) return null;
    return { id, name: this.context.tenantName() ?? '' };
  });
  protected readonly isActive = computed(() => {
    const sub = this.subscription();
    return sub?.state === 'active' && sub.plan !== null;
  });
  protected readonly isDisabledStore = computed(
    () => this.context.profile()?.header.is_active === false,
  );
  /** El servidor exige lo mismo: tienda encendida, activa y con un plan ya pagado. */
  protected readonly canReward = computed(
    () =>
      this.isActive() && !!this.subscription()?.paid_plan_id && !this.isDisabledStore(),
  );
  protected readonly stateLabel = computed(() => {
    const state = this.subscription()?.state ?? '';
    return STATE_LABELS[state] ?? state;
  });

  protected readonly emptyReason = computed(() =>
    this.isOrganization()
      ? 'La suscripción se factura por tienda: abre la ficha de una de sus tiendas para verla.'
      : 'Esta tienda no tiene una suscripción registrada.',
  );

  protected readonly gift = computed(() => {
    const sub = this.subscription();
    if (!sub?.reward_plan || !sub.reward_plan_until) return null;
    if (new Date(sub.reward_plan_until) <= new Date()) return null;
    return `Recompensa: usa el plan ${sub.reward_plan.name} hasta el ${formatPanelDateTime(
      sub.reward_plan_until,
      'America/Bogota',
    )}.`;
  });

  protected readonly facts = computed(() => {
    const sub = this.subscription();
    if (!sub) return [];

    return [
      { label: 'Inicio', value: this.date(sub.started_at) },
      { label: 'Fin de prueba', value: this.date(sub.trial_ends_at) },
      { label: 'Fin del periodo', value: this.date(sub.current_period_end) },
      { label: 'Próximo cobro', value: this.date(sub.next_billing_at) },
      { label: 'Gracia blanda', value: this.date(sub.grace_soft_until) },
      { label: 'Gracia dura', value: this.date(sub.grace_hard_until) },
      {
        label: 'Precio efectivo',
        value:
          sub.effective_price === null || sub.effective_price === undefined
            ? '—'
            : `${sub.effective_price} ${sub.currency ?? ''}`.trim(),
      },
      {
        label: 'Renovación automática',
        value: sub.auto_renew === null ? '—' : sub.auto_renew ? 'Sí' : 'No',
      },
    ];
  });

  /** Al vender, la ventana muestra su resultado: la ficha se relee al cerrarla. */
  protected onPlanModal(isOpen: boolean): void {
    if (isOpen) return;
    this.open.set(null);
    if (!this.hasNewPlan()) return;
    this.hasNewPlan.set(false);
    this.context.reload();
  }

  protected refresh(): void {
    this.open.set(null);
    this.context.reload();
  }

  private date(value: string | null): string {
    if (!value) return '—';
    return new Date(value).toLocaleDateString('es-CO');
  }
}

import { Component, input, model, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { ActivatePlanModalComponent } from '../../../subscriptions/components/activate-plan-modal/activate-plan-modal.component';
import { GiveRewardModalComponent } from '../../../subscriptions/components/give-reward-modal/give-reward-modal.component';
import { StoreCouponModalComponent } from '../../../subscriptions/components/store-coupon-modal/store-coupon-modal.component';
import type { TenantSubscription } from '../../interfaces/tenant-profile.interface';
import { TenantContextStore } from '../../state/tenant-context.store';
import { TenantAiAgentsCardComponent } from '../agents/tenant-ai-agents-card.component';
import { TenantSubscriptionComponent } from './tenant-subscription.component';

@Component({ selector: 'app-activate-plan-modal', template: '' })
class PlanModalStub {
  readonly isOpen = model(false);
  readonly storeId = input<number>();
  readonly storeName = input<string>();
  readonly activated = output<void>();
}
@Component({ selector: 'app-give-reward-modal', template: '' })
class RewardModalStub {
  readonly store = input<unknown>();
  readonly closed = output<void>();
  readonly granted = output<void>();
}
@Component({ selector: 'app-store-coupon-modal', template: '' })
class CouponModalStub {
  readonly store = input<unknown>();
  readonly closed = output<void>();
  readonly applied = output<void>();
}
@Component({ selector: 'app-tenant-ai-agents-card', template: '' })
class AgentsCardStub {}

describe('TenantSubscriptionComponent (QUI-1531)', () => {
  const active = {
    state: 'active',
    plan: { id: 2, code: 'basic', name: 'Básico' },
    paid_plan_id: 2,
    started_at: null,
    trial_ends_at: null,
    current_period_end: null,
    next_billing_at: null,
    grace_soft_until: null,
    grace_hard_until: null,
    effective_price: null,
    currency: null,
    auto_renew: true,
    lock_reason: null,
  } as unknown as TenantSubscription;

  let fixture: ComponentFixture<TenantSubscriptionComponent>;
  let reload: jasmine.Spy;

  function create(
    subscription: TenantSubscription | null,
    isOrganization = false,
    isStoreOn = true,
  ) {
    reload = jasmine.createSpy('reload');
    TestBed.configureTestingModule({
      imports: [TenantSubscriptionComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: TenantContextStore,
          useValue: {
            tenantId: signal(5),
            tenantName: signal('Tienda Prueba'),
            isOrganization: signal(isOrganization),
            subscription: signal(subscription),
            profile: signal({ header: { is_active: isStoreOn } }),
            reload,
          },
        },
      ],
    }).overrideComponent(TenantSubscriptionComponent, {
      remove: {
        imports: [
          ActivatePlanModalComponent,
          GiveRewardModalComponent,
          StoreCouponModalComponent,
          TenantAiAgentsCardComponent,
        ],
      },
      add: { imports: [PlanModalStub, RewardModalStub, CouponModalStub, AgentsCardStub] },
    });
    fixture = TestBed.createComponent(TenantSubscriptionComponent);
    fixture.detectChanges();
  }

  const buttons = () =>
    Array.from<HTMLButtonElement>(fixture.nativeElement.querySelectorAll('button'));
  const button = (label: string) =>
    buttons().find((candidate) => candidate.textContent?.includes(label));
  const text = () => fixture.nativeElement.textContent as string;

  it('shows plan and state, and offers to sell, add a coupon and give a reward', () => {
    create(active);
    expect(text()).toContain('Básico');
    expect(text()).toContain('Activa');
    expect(button('Vender, renovar o cambiar plan')).toBeDefined();
    expect(button('Agregar cupón')).toBeDefined();
    expect(button('Dar recompensa')?.disabled).toBeFalse();
  });

  it('does not let a store without an active subscription be rewarded', () => {
    create({ ...active, state: 'suspended' });
    expect(text()).toContain('Suspendida');
    expect(button('Dar recompensa')?.disabled).toBeTrue();
    expect(text()).toContain('solo para tiendas con suscripción activa');

    TestBed.resetTestingModule();
    create({ ...active, paid_plan_id: null });
    expect(button('Dar recompensa')?.disabled).toBeTrue();
  });

  it('does not let a disabled store be rewarded, and says why', () => {
    create(active, false, false);
    expect(button('Dar recompensa')?.disabled).toBeTrue();
    expect(text()).toContain('Esta tienda está desactivada');
  });

  it('sells to a store that has none, and offers nothing in an organization', () => {
    create(null);
    expect(button('Vender, renovar o cambiar plan')).toBeDefined();
    expect(button('Dar recompensa')).toBeUndefined();

    TestBed.resetTestingModule();
    create(null, true);
    expect(buttons().length).toBe(0);
    expect(text()).toContain('se factura por tienda');
  });

  it('reads the store again only when the sale window is closed after selling', () => {
    create(active);
    const page = fixture.componentInstance as unknown as {
      hasNewPlan: { set(v: boolean): void };
      onPlanModal(isOpen: boolean): void;
    };
    page.onPlanModal(false);
    expect(reload).not.toHaveBeenCalled();

    page.hasNewPlan.set(true);
    expect(reload).not.toHaveBeenCalled();
    page.onPlanModal(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows the plan it uses as a reward only while it lasts', () => {
    const gift = { id: 7, name: 'Pro' };
    create({ ...active, reward_plan: gift, reward_plan_until: '2999-01-01T12:00:00Z' });
    expect(text()).toContain('Recompensa: usa el plan Pro hasta el');

    TestBed.resetTestingModule();
    create({ ...active, reward_plan: gift, reward_plan_until: '2020-01-01T12:00:00Z' });
    expect(text()).not.toContain('Recompensa: usa');
  });
});

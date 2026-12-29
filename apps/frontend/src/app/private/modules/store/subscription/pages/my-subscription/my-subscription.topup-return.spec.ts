import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  forwardRef,
  input,
  output,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { CurrencyPipe, DatePipe } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';

import { MySubscriptionComponent } from './my-subscription.component';
import { AiUsageDetailComponent } from '../../components/ai-usage-detail/ai-usage-detail.component';
import { StoreSubscriptionService } from '../../services/store-subscription.service';
import { SubscriptionFacade } from '../../../../../../core/store/subscription/subscription.facade';
import { SubscriptionAccessService } from '../../../../../../core/services/subscription-access.service';
import { WompiCheckoutService } from '../../../../../../core/services/wompi-checkout.service';
import { ToastService } from '../../../../../../shared/components/index';

const load = jasmine.createSpy('load');

@Component({
  selector: 'app-ai-usage-detail',
  template: '',
  providers: [{ provide: AiUsageDetailComponent, useExisting: forwardRef(() => UsageDetailStub) }],
})
class UsageDetailStub {
  readonly embedded = input(false);
  readonly load = load;
}

@Component({ selector: 'app-ai-topup-modal', template: '' })
class TopupModalStub {
  readonly isOpen = input(false);
  readonly topupId = input<number | null>(null);
  readonly initialView = input('offer');
  readonly isOpenChange = output<boolean>();
  readonly purchased = output<void>();
}

/** QUI-1475 — back from PSE, the top-up may be credited with the page open. */
describe('MySubscriptionComponent · volver de pagar una recarga', () => {
  async function show(status: string) {
    load.calls.reset();
    TestBed.configureTestingModule({
      imports: [MySubscriptionComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({ recarga: '7' }) } },
        },
        {
          provide: SubscriptionFacade,
          useValue: {
            current: signal({ plan: { name: 'Pro', state: 'active', archived_at: null } }),
            loading: signal(false),
            status: signal(status),
            featureMatrix: signal({}),
            isActive: signal(status === 'active'),
            isTrial: signal(false),
            subscriptionUiState: signal({ kind: status }),
            loadCurrent: () => undefined,
            loadAccess: () => undefined,
          },
        },
        {
          provide: SubscriptionAccessService,
          useValue: { openPaywallForState: () => undefined },
        },
        { provide: ToastService, useValue: {} },
        { provide: StoreSubscriptionService, useValue: {} },
        { provide: WompiCheckoutService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(MySubscriptionComponent, {
      set: {
        imports: [DatePipe, CurrencyPipe, UsageDetailStub, TopupModalStub],
        schemas: [CUSTOM_ELEMENTS_SCHEMA],
      },
    });
    const fixture = TestBed.createComponent(MySubscriptionComponent);
    await fixture.whenStable();
    return fixture.debugElement.query(By.directive(TopupModalStub))
      .componentInstance as TopupModalStub;
  }

  it('al acreditarse la recarga vuelve a cargar «Uso de IA»', async () => {
    const modal = await show('active');
    expect(modal.topupId()).toBe(7);
    expect(modal.isOpen()).toBeTrue();
    expect(load).not.toHaveBeenCalled();

    modal.purchased.emit();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('sin plan no hay «Uso de IA» que cargar y no falla', async () => {
    const modal = await show('no_plan');
    expect(() => modal.purchased.emit()).not.toThrow();
    expect(load).not.toHaveBeenCalled();
  });
});

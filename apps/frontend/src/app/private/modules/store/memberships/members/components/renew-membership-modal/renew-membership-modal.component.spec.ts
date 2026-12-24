import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../../../shared/components/index';
import { MembershipsService } from '../../services';
import { RenewMembershipModalComponent } from './renew-membership-modal.component';

describe('RenewMembershipModalComponent · monto sugerido', () => {
  function create(plan: object) {
    const renew = jasmine.createSpy('renew').and.returnValue(of({ renewed: true }));
    TestBed.configureTestingModule({
      imports: [RenewMembershipModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: MembershipsService, useValue: { renew } },
        { provide: ToastService, useValue: jasmine.createSpyObj('toast', ['success']) },
      ],
    });
    TestBed.overrideComponent(RenewMembershipModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(RenewMembershipModalComponent);
    fixture.componentRef.setInput('membership', { id: 7, plan });
    return { modal: fixture.componentInstance, renew };
  }

  it('sin impuesto sugiere el precio del plan', () => {
    const { modal } = create({ name: 'Mensual', price: '100000.00' });
    expect(modal.planPrice()).toBe(100000);
    expect(modal.planTax()).toBeNull();
  });

  it('con impuesto sugiere el total', () => {
    const { modal } = create({
      name: 'Mensual',
      price: '100000.00',
      tax_breakdown: { name: 'IVA 19%', base: 100000, tax: 19000, total: 119000 },
    });
    expect(modal.planPrice()).toBe(119000);
  });

  it('cobra el monto que quedó en la ventana, también el escrito a mano', () => {
    const { modal, renew } = create({ price: '100000.00' });
    modal.onCollectorSubmit({ storePaymentMethodId: 1, amount: 80000 } as never);
    expect(renew).toHaveBeenCalledWith(7, { store_payment_method_id: 1, amount: 80000 });
  });
});

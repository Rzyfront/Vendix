import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import type { PurchaseOrder } from '../../../../inventory/interfaces';
import { PurchaseDueRuleService } from '../../../../inventory/services/purchase-due-rule.service';
import { PurchaseOrderDueRuleComponent } from './purchase-order-due-rule.component';

/**
 * Como dueño en el detalle de una compra a cuotas, quiero ver cuándo vence y
 * cambiarlo solo para ella.
 */
describe('PurchaseOrderDueRuleComponent (QUI-1453)', () => {
  const setPurchaseRule = jasmine.createSpy('setPurchaseRule');

  const render = async (order: Partial<PurchaseOrder>, allowed = true) => {
    setPurchaseRule.calls.reset();
    setPurchaseRule.and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PurchaseDueRuleService, useValue: { setPurchaseRule } },
        { provide: AuthFacade, useValue: { isOwner: () => false, hasAnyPermission: () => allowed } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
      ],
    });
    const fixture = TestBed.createComponent(PurchaseOrderDueRuleComponent);
    fixture.componentRef.setInput('purchaseOrder', { id: 9, status: 'received', payment_status: 'unpaid', ...order });
    await fixture.whenStable();
    return { fixture, text: (fixture.nativeElement as HTMLElement).textContent ?? '' };
  };

  it('una compra sin regla guardada vence a los 30 días de siempre', async () => {
    const { text } = await render({});
    expect(text).toContain('A los 30 días');
    expect(text).toContain('El plazo de siempre');
    expect(text).toContain('Cambiar');
  });

  it('dice que la regla viene de la configuración', async () => {
    const { text } = await render({ payment_due_rule: 'next_installment' });
    expect(text).toContain('Tomada de la configuración de la tienda');
  });

  it('dice la regla propia de la compra', async () => {
    const { text } = await render({ payment_due_rule: 'last_installment', payment_due_rule_custom: true });
    expect(text).toContain('Con la última cuota');
    expect(text).toContain('Solo para esta compra');
  });

  it('una fecha escogida a mano manda y no se cambia aquí', async () => {
    const { text } = await render({ payment_due_date: '2026-12-26T00:00:00.000Z', payment_due_rule: 'days' });
    expect(text).toContain('Fecha escogida a mano');
    expect(text).not.toContain('Cambiar');
  });

  it('pagada, cancelada o sin permiso: se ve, no se cambia', async () => {
    expect((await render({ payment_status: 'paid' })).text).not.toContain('Cambiar');
    TestBed.resetTestingModule();
    expect((await render({ status: 'cancelled' })).text).not.toContain('Cambiar');
    TestBed.resetTestingModule();
    expect((await render({}, false)).text).not.toContain('Cambiar');
  });

  it('guarda la regla solo para esta compra y pide releerla', async () => {
    const { fixture } = await render({});
    const changed = jasmine.createSpy('changed');
    fixture.componentInstance.changed.subscribe(changed);
    fixture.componentInstance.choice.set('next_installment');
    fixture.componentInstance.save();
    expect(setPurchaseRule).toHaveBeenCalledOnceWith(9, { rule: 'next_installment' });
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

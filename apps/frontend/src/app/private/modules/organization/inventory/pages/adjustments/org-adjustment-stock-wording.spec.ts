import { TestBed } from '@angular/core/testing';
import { HttpClient } from '@angular/common/http';
import { Type } from '@angular/core';
import { EMPTY, of } from 'rxjs';

import { OrgAdjustmentsComponent } from './adjustments.component';
import { OrgAdjustmentDetailModalComponent } from './components/adjustment-detail-modal.component';
import { OrgAdjustmentFormModalComponent } from './components/adjustment-form-modal.component';
import { OrgAdjustmentListComponent } from './components/adjustment-list.component';
import { CreateOrgAdjustmentBulkRequest, OrgAdjustment } from '../../interfaces/org-adjustment.interface';
import { OrgAdjustmentsService } from '../../services/org-adjustments.service';
import { OrgInventoryService } from '../../services/org-inventory.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';

/** I8 — también en organización: guardar cambia las existencias, aprobar no. */
describe('Ajustes de organización — los textos dicen cuándo cambian las existencias (I8)', () => {
  const FALSE_PROMISE = /borrador|aplicar|guardar pendiente|no podrán revertirse/i;
  const items = [
    { product_id: 1, type: 'count_variance' as const, quantity_after: 100, reason_code: 'INV_COUNT' },
  ];
  const pending = {
    id: 5,
    product_id: 1,
    location_id: 2,
    adjustment_type: 'count_variance',
    quantity_before: 68,
    quantity_after: 100,
    quantity_change: 32,
    products: { id: 1, name: 'Arroz' },
  } as unknown as OrgAdjustment;

  let api: jasmine.SpyObj<OrgAdjustmentsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(() => {
    api = jasmine.createSpyObj<OrgAdjustmentsService>('OrgAdjustmentsService', [
      'createBulk',
      'approve',
      'list',
      'invalidateCache',
    ]);
    api.createBulk.and.returnValue(of({}) as never);
    api.approve.and.returnValue(of({}) as never);
    api.list.and.returnValue(EMPTY);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']);
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm']);
    dialog.confirm.and.resolveTo(true);
    TestBed.configureTestingModule({
      providers: [
        { provide: OrgAdjustmentsService, useValue: api },
        { provide: OrgInventoryService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: HttpClient, useValue: { get: () => EMPTY } },
        {
          provide: AuthFacade,
          useValue: { operatingScope: () => 'ORGANIZATION', hasPermission: () => true },
        },
      ],
    });
  });

  function render<T>(type: Type<T>, inputs: Record<string, unknown>) {
    const fixture = TestBed.createComponent(type);
    Object.entries(inputs).forEach(([k, v]) => fixture.componentRef.setInput(k, v));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    return {
      component: fixture.componentInstance,
      refresh: () => {
        fixture.changeDetectorRef.markForCheck();
        fixture.detectChanges();
      },
      text: () => (host.textContent ?? '').replace(/\s+/g, ' '),
      button: (label: string) =>
        Array.from(host.querySelectorAll('button')).find(
          (b) => b.textContent?.replace(/\s+/g, ' ').trim() === label,
        ),
    };
  }

  it('Nuevo ajuste: casilla y botones son claros y el envío es el mismo', () => {
    const view = render(OrgAdjustmentFormModalComponent, { isOpen: true });
    const sent: CreateOrgAdjustmentBulkRequest[] = [];
    view.component.save.subscribe((v) => sent.push(v));
    view.component.selectedLocationId.set(2);
    view.component.items.set([
      { ...items[0], product_name: 'Arroz', stock_on_hand: 68, description: '' } as unknown as ReturnType<
        typeof view.component.items
      >[number],
    ]);
    view.component.currentStep.set(3);
    view.refresh();

    expect(view.text()).toContain('Las existencias cambian de inmediato, marques o no esta casilla.');
    expect(view.text()).not.toMatch(FALSE_PROMISE);
    view.button('Cambiar existencias')!.click();

    view.component.confirmCreate = true;
    view.refresh();
    expect(view.text()).not.toMatch(FALSE_PROMISE);
    view.button('Cambiar existencias y aprobar')!.click();

    expect(sent).toEqual([
      { location_id: 2, auto_approve: false, items },
      { location_id: 2, auto_approve: true, items },
    ]);
  });

  it('Detalle y lista: «Por aprobar», y las existencias ya cambiaron', () => {
    const open = render(OrgAdjustmentDetailModalComponent, { isOpen: true, adjustment: pending });
    expect(open.text()).toContain('Por aprobar');
    expect(open.text()).toContain('Las existencias ya cambiaron. Solo falta la aprobación.');

    const approved = render(OrgAdjustmentDetailModalComponent, {
      isOpen: true,
      adjustment: { ...pending, approved_by_user_id: 9 },
    });
    expect(approved.text()).not.toContain('Solo falta la aprobación');

    const list = TestBed.runInInjectionContext(() => new OrgAdjustmentListComponent());
    const status = list.filterConfigs.find((f) => f.key === 'status')!;
    expect(status.options).toContain(jasmine.objectContaining({ value: 'pending', label: 'Por aprobar' }));
  });

  it('Avisos finales y confirmación de aprobar', async () => {
    TestBed.overrideComponent(OrgAdjustmentsComponent, { set: { template: '', imports: [] } });
    const page = TestBed.createComponent(OrgAdjustmentsComponent).componentInstance;

    page.onCreate({ location_id: 2, auto_approve: false, items });
    expect(toast.success.calls.mostRecent().args[0]).toBe(
      'Existencias actualizadas. Solo falta la aprobación.',
    );
    page.onCreate({ location_id: 2, auto_approve: true, items });
    expect(toast.success.calls.mostRecent().args[0]).toBe('Existencias actualizadas y ajuste aprobado.');

    await page.onApprove(pending);
    const message = dialog.confirm.calls.mostRecent().args[0].message;
    expect(message).toContain('Las existencias ya cambiaron; aprobar no las mueve.');
    expect(message).not.toContain('Se aplicará el movimiento');
    expect(api.approve).toHaveBeenCalledOnceWith(5);
  });
});

import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { FleetService } from '../../../fleet/services/fleet.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import { PlanillasRutasService } from '../../../planillas-rutas/services/planillas-rutas.service';
import type { Order } from '../../interfaces/order.interface';
import { GenerateDispatchWizardComponent } from './generate-dispatch-wizard.component';

describe('GenerateDispatchWizardComponent — la orden se relee con la ventana abierta (QUI-1368)', () => {
  const chair = { id: 7, product_name: 'Silla', quantity: 4, unit_price: 100 };
  const table = { id: 8, product_name: 'Mesa', quantity: 1, unit_price: 500 };

  function open() {
    const createFromOrder = jasmine.createSpy().and.returnValue(of({ id: 1, dispatch_number: 'R-1' }));
    const toast = jasmine.createSpyObj('ToastService', ['warning', 'success', 'error']);
    TestBed.configureTestingModule({
      imports: [GenerateDispatchWizardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: { createFromOrder } },
        { provide: PlanillasRutasService, useValue: {} },
        { provide: FleetService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
      ],
    }).overrideComponent(GenerateDispatchWizardComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(GenerateDispatchWizardComponent);
    const show = (id: number, items: object[] = [chair]) => {
      fixture.componentRef.setInput('order', {
        id,
        delivery_type: 'pickup',
        order_items: items,
      } as unknown as Order);
      fixture.detectChanges();
    };
    fixture.componentRef.setInput('isOpen', true);
    return { wizard: fixture.componentInstance, show, toast, createFromOrder };
  }

  it('conserva paso, cantidades y notas; otra orden empieza de nuevo', () => {
    const { wizard, show, toast } = open();
    show(1);
    expect(wizard.quantities()).toEqual({ 7: 4 });

    wizard.step.set(2);
    wizard.quantities.set({ 7: 1 });
    wizard.dataForm.controls.notes.setValue('Dejar en portería');
    show(1);
    expect(wizard.step()).toBe(2);
    expect(wizard.quantities()).toEqual({ 7: 1 });
    expect(wizard.dataForm.controls.notes.value).toBe('Dejar en portería');
    expect(toast.warning).not.toHaveBeenCalled();

    show(2);
    expect(wizard.step()).toBe(1);
    expect(wizard.quantities()).toEqual({ 7: 4 });
    expect(wizard.dataForm.controls.notes.value).toBe('');
  });

  it('si la orden baja a 2, la remisión sale por 2 y conserva lo demás', () => {
    const { wizard, show, toast, createFromOrder } = open();
    show(1);
    wizard.onQuantityChange(wizard.itemRows()[0], 3);
    wizard.step.set(3);
    wizard.dataForm.controls.notes.setValue('Dejar en portería');
    show(1, [{ ...chair, quantity: 2 }]);

    expect(wizard.step()).toBe(3);
    expect(wizard.quantities()).toEqual({ 7: 2 });
    expect(wizard.onQuantityChange(wizard.itemRows()[0], 4)).toBe(2);
    expect(toast.warning).toHaveBeenCalledTimes(1);
    wizard.submit();
    expect(createFromOrder).toHaveBeenCalledOnceWith(
      1,
      jasmine.objectContaining({
        items: [{ order_item_id: 7, dispatched_quantity: 2 }],
        notes: 'Dejar en portería',
      }),
    );
  });

  it('sin tocar cantidades sigue el total de la orden; lo escrito que cabe no cambia', () => {
    const { wizard, show } = open();
    show(1, [chair, table]);
    show(1, [{ ...chair, quantity: 2 }, table]);
    expect(wizard.quantities()).toEqual({ 7: 2, 8: 1 });

    wizard.onQuantityChange(wizard.itemRows()[0], 1);
    show(1, [{ ...chair, quantity: 3 }, table]);
    expect(wizard.quantities()).toEqual({ 7: 1, 8: 1 });
  });

  it('I17: queso por kilo y huevos por docena valen lo mismo que en la orden', () => {
    const { wizard, show } = open();
    show(1, [
      { id: 21, product_name: 'Queso', quantity: 500, unit_price: 20000, total_price: 10000, price_unit_quantity: 1000, price_unit_code_snapshot: 'kg' },
      { id: 22, product_name: 'Huevo', quantity: 24, unit_price: 6000, total_price: 12000, price_unit_quantity: 12 },
      chair,
    ]);
    expect(wizard.totalToDispatch()).toBe(22400);
    wizard.onQuantityChange(wizard.itemRows()[1], 20);
    expect(wizard.totalToDispatch()).toBe(20400);
    expect(wizard.itemRows().map((row) => row.price_unit)).toEqual(['kg', null, null]);
  });

  it('una línea cancelada o quitada sale de la remisión', () => {
    const { wizard, show } = open();
    show(1, [chair, table]);
    show(1, [{ ...chair, cancelled_at: '2026-12-23T10:00:00Z' }, table]);
    expect(wizard.quantities()).toEqual({ 8: 1 });
    show(1, []);
    expect(wizard.itemRows()).toEqual([]);
    expect(wizard.hasDispatchableItems()).toBeFalse();
  });
});

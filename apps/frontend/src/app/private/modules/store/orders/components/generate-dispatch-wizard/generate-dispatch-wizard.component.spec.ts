import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import type { DispatchNote } from '../../../dispatch-notes/interfaces/dispatch-note.interface';
import { DispatchNotesService } from '../../../dispatch-notes/services/dispatch-notes.service';
import { FleetService } from '../../../fleet/services/fleet.service';
import { LocationsService } from '../../../inventory/services/locations.service';
import { PlanillasRutasService } from '../../../planillas-rutas/services/planillas-rutas.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import type { Order } from '../../interfaces/order.interface';
import { GenerateDispatchWizardComponent } from './generate-dispatch-wizard.component';

describe('GenerateDispatchWizardComponent — la orden se relee con la ventana abierta (QUI-1368)', () => {
  const chair = { id: 7, product_name: 'Silla', quantity: 4, unit_price: 100 };
  const table = { id: 8, product_name: 'Mesa', quantity: 1, unit_price: 500 };

  const note = (...lines: Array<[id: number, units: number]>) =>
    ({
      dispatch_note_items: lines.map(([sales_order_item_id, dispatched_quantity]) => ({
        sales_order_item_id, dispatched_quantity,
      })),
    }) as DispatchNote;

  function open(sent: Observable<DispatchNote[]> = of([])) {
    const getByOrder = jasmine.createSpy('getByOrder').and.returnValue(sent);
    const createFromOrder = jasmine.createSpy().and.returnValue(of({ id: 1, dispatch_number: 'R-1' }));
    const toast = jasmine.createSpyObj('ToastService', ['warning', 'success', 'error']);
    const printOnDispatch = jasmine.createSpy('printOnDispatch').and.resolveTo(undefined);
    TestBed.configureTestingModule({
      imports: [GenerateDispatchWizardComponent],
      providers: [
        { provide: DispatchTicketPrintService, useValue: { printOnDispatch } },
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: { createFromOrder, getByOrder } },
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
    return {
      wizard: fixture.componentInstance,
      fixture,
      show,
      toast,
      createFromOrder,
      getByOrder,
      printOnDispatch,
    };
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

  it('QUI-1460: propone solo lo que falta por remitir y no lo da por un cambio de la orden', () => {
    const { wizard, show, toast, createFromOrder } = open(of([note([7, 2], [8, 1]), note([7, 1])]));
    show(1, [chair, table]);
    expect(wizard.quantities()).toEqual({ 7: 1 });
    expect(wizard.onQuantityChange(wizard.itemRows()[0], 4)).toBe(1);
    expect(toast.warning).not.toHaveBeenCalled();
    wizard.submit();
    expect(createFromOrder.calls.mostRecent().args[1].items)
      .toEqual([{ order_item_id: 7, dispatched_quantity: 1 }]);
  });

  it('de 10, con 4 remitidas y 2 reembolsadas, propone 4; la reembolsada completa no sale', () => {
    const { wizard, show } = open(of([note([7, 4])]));
    show(1, [{ ...chair, quantity: 10, refunded_qty: 2 }, { ...table, refunded_qty: 1 }]);
    expect(wizard.quantities()).toEqual({ 7: 4 });
  });

  it('lo entregado que ya volvió no cuenta como remitido', () => {
    const sent = {
      dispatch_note_items: [{ sales_order_item_id: 7, dispatched_quantity: 6, returned_quantity: 2 }],
    } as DispatchNote;
    const { wizard, show } = open(of([sent]));
    show(1, [{ ...chair, quantity: 10, refunded_qty: 2 }]);
    expect(wizard.quantities()).toEqual({ 7: 4 });
  });

  it('salir mientras genera no deja la confirmada sin tiquete, y lo pide una sola vez', () => {
    for (const status of ['confirmed', 'draft']) {
      TestBed.resetTestingModule();
      const { wizard, fixture, show, createFromOrder, printOnDispatch } = open();
      const answer = new Subject<object>();
      createFromOrder.and.returnValue(answer);
      const generated = jasmine.createSpy('generated');
      wizard.generated.subscribe(generated);
      show(1);
      wizard.submit();
      fixture.destroy();
      answer.next({ id: 9, dispatch_number: 'R-9', status });
      expect(generated).not.toHaveBeenCalled();
      expect(printOnDispatch.calls.count()).toBe(status === 'confirmed' ? 1 : 0);
    }
  });

  it('avisa si la remisión quedó en borrador o confirmada, para que solo la confirmada despache', () => {
    for (const status of ['draft', 'confirmed']) {
      TestBed.resetTestingModule();
      const { wizard, show, toast, createFromOrder } = open();
      createFromOrder.and.returnValue(of({ id: 1, dispatch_number: 'R-1', status }));
      const generated = jasmine.createSpy('generated');
      wizard.generated.subscribe(generated);
      show(1);
      wizard.submit();
      expect(generated).toHaveBeenCalledOnceWith({ id: 1, status });
      expect(toast.success).toHaveBeenCalledOnceWith(
        status === 'draft' ? 'Remisión R-1 guardada en borrador' : 'Remisión R-1 generada exitosamente',
      );
    }
  });

  it('QUI-1460: mientras lee lo remitido no deja enviar; si no se puede leer, usa la orden', () => {
    const sent = new Subject<DispatchNote[]>();
    const { wizard, show } = open(sent);
    show(1);
    expect(wizard.loadingItems()).toBeTrue();
    expect(wizard.hasDispatchableItems()).toBeFalse();
    sent.error(new Error('sin permiso'));
    expect(wizard.loadingItems()).toBeFalse();
    expect(wizard.quantities()).toEqual({ 7: 4 });
  });

  it('QUI-1460: si otra persona despachó con la ventana abierta, muestra lo que queda', () => {
    const { wizard, show, toast, createFromOrder, getByOrder } = open();
    show(1);
    getByOrder.and.returnValue(of([note([7, 4])]));
    createFromOrder.and.returnValue(
      throwError(() => ({ error: { error_code: 'DSP_VALIDATE_005', message: '«Silla» ya está completo' } })),
    );
    wizard.submit();
    expect(toast.error).toHaveBeenCalledOnceWith('«Silla» ya está completo');
    expect(wizard.itemRows()).toEqual([]);
    expect(wizard.hasDispatchableItems()).toBeFalse();
  });

  it('un ítem libre no se propone: no cabe en una remisión', () => {
    const { wizard, show } = open();
    show(1, [chair, { ...table, product_id: null }]);
    expect(Object.keys(wizard.quantities())).toEqual(['7']);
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

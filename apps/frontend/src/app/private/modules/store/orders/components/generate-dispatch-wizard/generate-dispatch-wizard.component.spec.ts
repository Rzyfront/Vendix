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
  it('conserva paso, cantidades y notas; otra orden empieza de nuevo', () => {
    TestBed.configureTestingModule({
      imports: [GenerateDispatchWizardComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: {} },
        { provide: PlanillasRutasService, useValue: {} },
        { provide: FleetService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: LocationsService, useValue: { getLocations: () => of({ data: [] }) } },
      ],
    }).overrideComponent(GenerateDispatchWizardComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(GenerateDispatchWizardComponent);
    const wizard = fixture.componentInstance;
    const show = (id: number) => {
      fixture.componentRef.setInput('order', {
        id,
        order_items: [{ id: 7, product_name: 'Silla', quantity: 4, unit_price: 100 }],
      } as unknown as Order);
      fixture.detectChanges();
    };
    fixture.componentRef.setInput('isOpen', true);
    show(1);
    expect(wizard.quantities()).toEqual({ 7: 4 });

    wizard.step.set(2);
    wizard.quantities.set({ 7: 1 });
    wizard.dataForm.controls.notes.setValue('Dejar en portería');
    show(1);
    expect(wizard.step()).toBe(2);
    expect(wizard.quantities()).toEqual({ 7: 1 });
    expect(wizard.dataForm.controls.notes.value).toBe('Dejar en portería');

    show(2);
    expect(wizard.step()).toBe(1);
    expect(wizard.quantities()).toEqual({ 7: 4 });
    expect(wizard.dataForm.controls.notes.value).toBe('');
  });
});

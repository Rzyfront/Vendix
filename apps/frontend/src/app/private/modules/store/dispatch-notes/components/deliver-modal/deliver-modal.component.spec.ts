import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import {
  DeliverDispatchNotePayload,
  DeliverModalComponent,
} from './deliver-modal.component';

/** QUI-1023 — el modal de entrega del detalle envía el domiciliario opcional. */
describe('DeliverModalComponent (QUI-1023 domiciliario)', () => {
  function setup(note: Partial<DispatchNote> = {}) {
    TestBed.configureTestingModule({
      imports: [DeliverModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
      ],
    });
    TestBed.overrideComponent(DeliverModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(DeliverModalComponent);
    fixture.componentRef.setInput('dispatchNote', {
      id: 5,
      dispatch_number: 'REM-5',
      subtype: 'customer_delivery',
      order: { id: 7, delivery_type: 'home_delivery' },
      ...note,
    } as DispatchNote);
    const emitted: DeliverDispatchNotePayload[] = [];
    fixture.componentInstance.delivered.subscribe((p) => emitted.push(p));
    return { cmp: fixture.componentInstance, emitted };
  }

  it('envía courier_name recortado cuando se escribe', () => {
    const { cmp, emitted } = setup();
    cmp.form.patchValue({ actual_delivery_date: '2026-12-03', courier_name: '  Juan Pérez ' });

    cmp.onConfirm();

    expect(emitted).toEqual([
      { actual_delivery_date: '2026-12-03', courier_name: 'Juan Pérez' },
    ]);
  });

  it('no envía courier_name si está vacío o en blanco', () => {
    const { cmp, emitted } = setup();
    cmp.form.patchValue({ actual_delivery_date: '2026-12-03', courier_name: '   ' });

    cmp.onConfirm();

    expect(emitted.length).toBe(1);
    expect(emitted[0]).toEqual({ actual_delivery_date: '2026-12-03' });
    expect('courier_name' in emitted[0]).toBeFalse();
  });

  it('remisión de envío: muestra el campo domiciliario', () => {
    const { cmp } = setup();
    expect(cmp.isShipping()).toBeTrue();
  });

  it('recoger en tienda: sin campo domiciliario y la entrega queda como hoy', () => {
    const { cmp, emitted } = setup({
      order: { id: 7, delivery_type: 'pickup' },
      customer_address: null,
    });
    expect(cmp.isShipping()).toBeFalse();
    cmp.form.patchValue({ actual_delivery_date: '2026-12-03', courier_name: 'Juan' });

    cmp.onConfirm();

    expect(emitted).toEqual([{ actual_delivery_date: '2026-12-03' }]);
  });

  it('con ruta activa avisa que el tiquete y los reportes muestran al conductor de la ruta', () => {
    const { cmp } = setup({
      dispatch_route_stops: [
        { status: 'pending', route: { id: 1, route_number: 'PLN1' } },
      ] as any,
    });
    expect(cmp.courierHint()).toContain('el tiquete y los reportes muestran al conductor de la ruta');
  });

  it('sin ruta no muestra la pista del conductor', () => {
    const { cmp } = setup();
    expect(cmp.courierHint()).not.toContain('conductor');
  });
});

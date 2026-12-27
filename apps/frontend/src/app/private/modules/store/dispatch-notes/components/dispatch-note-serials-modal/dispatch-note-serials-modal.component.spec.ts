import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { SerialNumbersService } from '../../../serial-numbers/services/serial-numbers.service';
import {
  DispatchNoteSerialLine,
  DispatchNoteSerialsModalComponent,
} from './dispatch-note-serials-modal.component';

/** QUI-1424 — al recibir una compra los seriales se escriben; los de bodega son de otras unidades. */
describe('DispatchNoteSerialsModalComponent — compra y salida', () => {
  const listAvailable = jasmine.createSpy('listAvailable');
  const line: DispatchNoteSerialLine = {
    dispatch_note_item_id: 1,
    product_id: 7,
    location_id: 3,
    dispatched_quantity: 2,
    product_name: 'Taladro',
  };

  function create(incoming: boolean) {
    listAvailable.calls.reset();
    listAvailable.and.returnValue(of([{ id: 9, serial_number: 'EN-BODEGA' }]));
    TestBed.configureTestingModule({
      imports: [DispatchNoteSerialsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SerialNumbersService, useValue: { listAvailable } },
      ],
    });
    TestBed.overrideComponent(DispatchNoteSerialsModalComponent, {
      set: { template: '', templateUrl: undefined, imports: [] },
    });
    const fixture = TestBed.createComponent(DispatchNoteSerialsModalComponent);
    fixture.componentRef.setInput('items', [{ ...line, incoming }]);
    TestBed.tick();
    const modal = fixture.componentInstance;
    const type = (value: string) =>
      modal.onFreeTextChange(modal.lineStates()[0], { target: { value } } as unknown as Event);
    return { modal, type };
  }

  it('compra: no ofrece los de bodega y dice cuál está repetido', () => {
    const { modal, type } = create(true);
    expect(listAvailable).not.toHaveBeenCalled();

    type('A\nB\nA');
    expect(modal.lineStates()[0].repeated()).toEqual(['A']);
    expect(modal.canConfirm()).toBeFalse();
    type('A\nB');
    expect(modal.canConfirm()).toBeTrue();
  });

  it('salida: ofrece los de bodega, igual que siempre', () => {
    const { modal, type } = create(false);
    expect(modal.lineStates()[0].options().map((o) => o.label)).toEqual(['EN-BODEGA']);
    type('A\nB\nA');
    expect(modal.canConfirm()).toBeTrue();
  });
});

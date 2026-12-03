import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteDetailComponent } from '../../components/dispatch-note-detail/dispatch-note-detail.component';
import { DispatchNoteDetailPageComponent } from './dispatch-note-detail-page.component';

/** QUI-1023 — registrar y corregir el domiciliario desde el detalle de la remisión. */
describe('DispatchNoteDetailPageComponent (QUI-1023 domiciliario)', () => {
  const note = { id: 5, dispatch_number: 'REM-5', status: 'confirmed' } as DispatchNote;
  let service: jasmine.SpyObj<DispatchNotesService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'deliver',
      'updateCourier',
      'getDispatchNote',
    ]);
    service.deliver.and.returnValue(of(note));
    service.updateCourier.and.returnValue(of(note));
    service.getDispatchNote.and.returnValue(of(note));

    TestBed.configureTestingModule({
      imports: [DispatchNoteDetailPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => null } } } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: DialogService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(DispatchNoteDetailPageComponent, {
      set: { template: '', imports: [] },
    });
  });

  function create() {
    const fixture = TestBed.createComponent(DispatchNoteDetailPageComponent);
    fixture.componentInstance.dispatch_note.set(note);
    return fixture.componentInstance;
  }

  it('al entregar reenvía courier_name al endpoint deliver', () => {
    const page = create();
    page.handleDeliver({ actual_delivery_date: '2026-12-03', courier_name: 'Juan' });
    expect(service.deliver).toHaveBeenCalledWith(5, {
      actual_delivery_date: '2026-12-03',
      courier_name: 'Juan',
    });
  });

  it('la corrección llama al endpoint nuevo con el nombre recortado', () => {
    const page = create();
    page.handleCourierUpdate('  Ana Gómez ');
    expect(service.updateCourier).toHaveBeenCalledWith(5, 'Ana Gómez');
    expect(service.getDispatchNote).toHaveBeenCalledWith(5);
  });

  it('la corrección vacía borra el domiciliario (null)', () => {
    const page = create();
    page.handleCourierUpdate('   ');
    expect(service.updateCourier).toHaveBeenCalledWith(5, null);
  });
});

describe('DispatchNoteDetailComponent.canEditCourier (QUI-1023)', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [DispatchNoteDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
      ],
    });
    TestBed.overrideComponent(DispatchNoteDetailComponent, {
      set: { template: '', templateUrl: undefined, imports: [] },
    });
  });

  const SHIPPING = {
    subtype: 'customer_delivery',
    order: { id: 7, delivery_type: 'home_delivery' },
  } as Partial<DispatchNote>;

  function editable(
    status: DispatchNote['status'],
    extra: Partial<DispatchNote> = SHIPPING,
  ): boolean {
    const fixture = TestBed.createComponent(DispatchNoteDetailComponent);
    fixture.componentRef.setInput('dispatch_note', { id: 5, status, ...extra } as DispatchNote);
    return fixture.componentInstance.canEditCourier();
  }

  it('permite editar en entregada y facturada', () => {
    expect(editable('delivered')).toBeTrue();
    expect(editable('invoiced')).toBeTrue();
  });

  it('no permite editar en borrador, confirmada ni anulada', () => {
    expect(editable('draft')).toBeFalse();
    expect(editable('confirmed')).toBeFalse();
    expect(editable('voided')).toBeFalse();
  });

  it('recoger en tienda o sin envío: no ofrece la corrección del domiciliario', () => {
    const pickup = {
      subtype: 'customer_delivery',
      customer_address: null,
      order: { id: 7, delivery_type: 'pickup' },
    } as Partial<DispatchNote>;
    expect(editable('delivered', pickup)).toBeFalse();
    expect(editable('invoiced', pickup)).toBeFalse();
    expect(editable('delivered', { subtype: 'customer_delivery', customer_address: null })).toBeFalse();
    expect(editable('delivered', { subtype: 'transfer_out' })).toBeFalse();
  });

  it('pista de ruta: el tiquete y los reportes muestran al conductor de la ruta', () => {
    const fixture = TestBed.createComponent(DispatchNoteDetailComponent);
    expect(fixture.componentInstance.routeDriverHint).toContain(
      'el tiquete y los reportes muestran al conductor de la ruta',
    );
  });

  it('editar emite la remisión al padre', () => {
    const fixture = TestBed.createComponent(DispatchNoteDetailComponent);
    const dn = { id: 5, status: 'delivered' } as DispatchNote;
    fixture.componentRef.setInput('dispatch_note', dn);
    const emitted: DispatchNote[] = [];
    fixture.componentInstance.editCourierAction.subscribe((n) => emitted.push(n));
    fixture.componentInstance.onEditCourier();
    expect(emitted).toEqual([dn]);
  });
});

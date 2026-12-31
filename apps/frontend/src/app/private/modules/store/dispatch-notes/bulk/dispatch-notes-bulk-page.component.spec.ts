import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { DispatchTicketPrintService } from '../../dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotesService } from '../services/dispatch-notes.service';
import { DispatchNotePrintService } from '../services/dispatch-note-print.service';
import { DispatchNote } from '../interfaces/dispatch-note.interface';
import { DispatchNotesBulkPageComponent } from './dispatch-notes-bulk-page.component';

/** QUI-1023 — entrega en lote con domiciliario opcional aplicado a todas. */
describe('DispatchNotesBulkPageComponent entrega (QUI-1023)', () => {
  const notes = [
    {
      id: 1,
      dispatch_number: 'REM-1',
      status: 'confirmed',
      direction: 'outbound',
      subtype: 'customer_delivery',
      order: { id: 11, delivery_type: 'home_delivery' },
    },
    {
      id: 2,
      dispatch_number: 'REM-2',
      status: 'confirmed',
      direction: 'outbound',
      subtype: 'customer_delivery',
      customer_address: { address_line1: 'Cra 1 # 2-3', city: 'Bogotá' },
    },
    {
      id: 3,
      dispatch_number: 'REM-3',
      status: 'confirmed',
      direction: 'outbound',
      subtype: 'customer_delivery',
      customer_address: null,
      order: { id: 13, delivery_type: 'pickup' },
    },
  ] as DispatchNote[];
  let service: jasmine.SpyObj<DispatchNotesService>;
  let ticketPrint: jasmine.SpyObj<DispatchTicketPrintService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'confirm',
      'deliver',
      'getDispatchNotes',
      'invalidateCache',
    ]);
    service.deliver.and.callFake((id: number) => of(notes.find((n) => n.id === id)!));
    service.getDispatchNotes.and.returnValue(
      of({ data: notes, pagination: { total: 3 } } as any),
    );

    ticketPrint = jasmine.createSpyObj('DispatchTicketPrintService', ['printOnConfirm']);
    TestBed.configureTestingModule({
      imports: [DispatchNotesBulkPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: DispatchTicketPrintService, useValue: ticketPrint },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        { provide: AuthFacade, useValue: { hasPermission: () => true } },
      ],
    });
    TestBed.overrideComponent(DispatchNotesBulkPageComponent, {
      set: { template: '', templateUrl: undefined, imports: [] },
    });
  });

  function pageWithSelection(ids: number[] = [1, 2]) {
    const page = TestBed.createComponent(DispatchNotesBulkPageComponent).componentInstance;
    page.selectedIds.set(new Set(ids));
    page.openAction('deliver');
    return page;
  }

  it('aplica el domiciliario recortado a todas las remisiones', async () => {
    const page = pageWithSelection();
    page.courierName.set('  Juan Pérez ');

    await page.runAction();

    expect(service.deliver.calls.allArgs()).toEqual([
      [1, { courier_name: 'Juan Pérez' }],
      [2, { courier_name: 'Juan Pérez' }],
    ]);
  });

  it('confirmar en lote imprime el tiquete de cada remisión confirmada', async () => {
    const drafts = notes.slice(0, 2).map((n) => ({ ...n, status: 'draft' }) as DispatchNote);
    service.getDispatchNotes.and.returnValue(of({ data: drafts, pagination: { total: 2 } } as any));
    service.confirm.and.callFake((id: number) => of(notes.find((n) => n.id === id)!));
    const page = pageWithSelection();
    page.openAction('confirm');

    await page.runAction();

    expect(ticketPrint.printOnConfirm.calls.allArgs()).toEqual([[notes[0]], [notes[1]]]);
  });

  it('sin nombre entrega igual que antes (sin cuerpo)', async () => {
    const page = pageWithSelection();

    await page.runAction();

    expect(service.deliver.calls.allArgs()).toEqual([
      [1, undefined],
      [2, undefined],
    ]);
  });

  it('selección mixta: el domiciliario solo va a las de envío, la de recoger en tienda se entrega sin él', async () => {
    const page = pageWithSelection([1, 3]);
    expect(page.hasShippingEligible()).toBeTrue();
    page.courierName.set('Juan');

    await page.runAction();

    expect(service.deliver.calls.allArgs()).toEqual([
      [1, { courier_name: 'Juan' }],
      [3, undefined],
    ]);
  });

  it('solo remisiones de recoger en tienda: no muestra el campo domiciliario', () => {
    const page = pageWithSelection([3]);
    expect(page.hasShippingEligible()).toBeFalse();
  });

  it('abrir la acción limpia el nombre anterior', () => {
    const page = pageWithSelection();
    page.courierName.set('Juan');
    page.closeModal();
    page.openAction('deliver');
    expect(page.courierName()).toBe('');
  });
});

import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteListComponent } from './dispatch-note-list.component';

/**
 * QUI-1023 (34B) — entregar desde la lista: una remisión de envío pide el
 * domiciliario opcional en la MISMA ventana de confirmación; una de recoger
 * en tienda conserva la confirmación de siempre, sin campo ni ventana extra.
 */
describe('DispatchNoteListComponent.deliverDispatchNote (QUI-1023)', () => {
  const note = {
    id: 9,
    dispatch_number: 'REM-9',
    status: 'confirmed',
    subtype: 'customer_delivery',
    order: { id: 3, delivery_type: 'home_delivery' },
  } as DispatchNote;
  const pickupNote = {
    id: 10,
    dispatch_number: 'REM-10',
    status: 'confirmed',
    subtype: 'customer_delivery',
    customer_address: null,
    order: { id: 4, delivery_type: 'pickup' },
  } as DispatchNote;
  let service: jasmine.SpyObj<DispatchNotesService>;
  let dialog: jasmine.SpyObj<DialogService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'deliver',
      'getDispatchNotes',
    ]);
    service.deliver.and.returnValue(of(note));
    service.getDispatchNotes.and.returnValue(of({ data: [] } as any));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);

    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, hasAnyPermission: () => true },
        },
      ],
    });
    TestBed.overrideComponent(DispatchNoteListComponent, {
      set: { template: '', templateUrl: undefined, styleUrls: [], imports: [] },
    });
  });

  const list = () => TestBed.createComponent(DispatchNoteListComponent).componentInstance;

  it('envío: una sola ventana con «Domiciliario (opcional)» y envía el nombre recortado', async () => {
    dialog.prompt.and.resolveTo('  Juan Pérez ');
    await list().deliverDispatchNote(note);
    expect(dialog.prompt).toHaveBeenCalledTimes(1);
    expect(dialog.confirm).not.toHaveBeenCalled();
    const data = dialog.prompt.calls.mostRecent().args[0];
    expect(data.label).toBe('Domiciliario (opcional)');
    expect(data.title).toBe('Entregar sin ruta');
    expect(data.message).toContain('REM-9');
    expect(data.confirmText).toBe('Entregar');
    expect(data.confirmVariant).toBe('danger');
    expect(service.deliver).toHaveBeenCalledWith(9, { courier_name: 'Juan Pérez' });
  });

  it('envío sin nombre entrega igual que antes (sin cuerpo)', async () => {
    dialog.prompt.and.resolveTo('   ');
    await list().deliverDispatchNote(note);
    expect(service.deliver).toHaveBeenCalledWith(9, undefined);
  });

  it('envío: cancelar la ventana no entrega', async () => {
    dialog.prompt.and.resolveTo(undefined);
    await list().deliverDispatchNote(note);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(service.deliver).not.toHaveBeenCalled();
  });

  it('envío en ruta: la pista dice que el tiquete muestra al conductor de la ruta', async () => {
    dialog.prompt.and.resolveTo('');
    const routed = {
      ...note,
      dispatch_route_stops: [{ id: 1, status: 'pending', route: { id: 2, route_number: 'R-2' } }],
    } as unknown as DispatchNote;
    await list().deliverDispatchNote(routed);
    const data = dialog.prompt.calls.mostRecent().args[0];
    expect(data.title).toBe('Marcar como Entregada');
    expect(data.helperText).toContain('el tiquete y los reportes muestran al conductor de la ruta');
  });

  it('recoger en tienda: solo la confirmación de siempre, sin campo ni ventana extra', async () => {
    await list().deliverDispatchNote(pickupNote);
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(dialog.prompt).not.toHaveBeenCalled();
    expect(service.deliver).toHaveBeenCalledWith(10, undefined);
  });

  it('recoger en tienda: cancelar la confirmación no entrega', async () => {
    dialog.confirm.and.resolveTo(false);
    await list().deliverDispatchNote(pickupNote);
    expect(dialog.prompt).not.toHaveBeenCalled();
    expect(service.deliver).not.toHaveBeenCalled();
  });
});

/** «Cobrar y cerrar»: solo con saldo contra entrega pendiente y sin prometer factura. */
describe('DispatchNoteListComponent «Cobrar y cerrar»', () => {
  const withBalance = {
    id: 21,
    dispatch_number: 'REM-21',
    status: 'delivered',
    order_id: 5,
    order: { id: 5, order_number: 'ORD-5' },
    pending_collection_amount: 30000,
  } as DispatchNote;
  let service: jasmine.SpyObj<DispatchNotesService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'invoice',
      'getDispatchNotes',
    ]);
    service.invoice.and.returnValue(of(withBalance));
    service.getDispatchNotes.and.returnValue(of({ data: [] } as any));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);

    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, hasAnyPermission: () => true },
        },
      ],
    });
    TestBed.overrideComponent(DispatchNoteListComponent, {
      set: { template: '', templateUrl: undefined, styleUrls: [], imports: [] },
    });
  });

  const list = () => TestBed.createComponent(DispatchNoteListComponent).componentInstance;
  const collectAction = () =>
    list().table_actions.find((a) => a.label === 'Cobrar y cerrar');

  it('la acción se llama «Cobrar y cerrar» (ya no «Facturar»)', () => {
    expect(collectAction()).toBeDefined();
    expect(list().table_actions.some((a) => a.label === 'Facturar')).toBeFalse();
  });

  it('visible con saldo; oculta sin saldo y ya cobrada', () => {
    const show = collectAction()?.show as (dn: DispatchNote) => boolean;
    expect(show(withBalance)).toBeTrue();
    expect(show({ ...withBalance, pending_collection_amount: 0 } as DispatchNote)).toBeFalse();
    expect(
      show({ ...withBalance, status: 'invoiced', pending_collection_amount: 0 } as DispatchNote),
    ).toBeFalse();
  });

  it('confirma con el saldo y la orden, y avisa «Saldo cobrado y remisión cerrada»', async () => {
    await list().invoiceDispatchNote(withBalance);
    const data = dialog.confirm.calls.mostRecent().args[0];
    expect(data.confirmText).toBe('Cobrar y cerrar');
    expect(data.message).toBe(
      'Se cobrará el saldo pendiente de $30000 en tu caja y la remisión quedará cerrada. ' +
        'La factura electrónica se emite desde la orden #ORD-5.',
    );
    expect(service.invoice).toHaveBeenCalledWith(21);
    expect(toast.success).toHaveBeenCalledWith('Saldo cobrado y remisión cerrada');
  });

  it('orden de venta entregada: solo «Cerrar remisión», sin cobro, avisa «Remisión cerrada»', async () => {
    const salesOrderNote = {
      ...withBalance,
      sales_order_id: 9,
      pending_collection_amount: 0,
    } as DispatchNote;
    const closeShow = list().table_actions.find((a) => a.label === 'Cerrar remisión')
      ?.show as (dn: DispatchNote) => boolean;
    expect(closeShow(salesOrderNote)).toBeTrue();
    expect(closeShow(withBalance)).toBeFalse();
    expect((collectAction()?.show as (dn: DispatchNote) => boolean)(salesOrderNote)).toBeFalse();

    await list().invoiceDispatchNote(salesOrderNote);
    const data = dialog.confirm.calls.mostRecent().args[0];
    expect(data.confirmText).toBe('Cerrar remisión');
    expect(data.message).toBe('La remisión quedará cerrada. No se registra ningún cobro en tu caja.');
    expect(service.invoice).toHaveBeenCalledWith(21);
    expect(toast.success).toHaveBeenCalledWith('Remisión cerrada');
  });
});

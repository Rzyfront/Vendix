import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteListComponent } from './dispatch-note-list.component';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';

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
  let ticketPrint: jasmine.SpyObj<DispatchTicketPrintService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'confirm',
      'deliver',
      'receive',
      'void',
      'getDispatchNotes',
    ]);
    service.deliver.and.returnValue(of(note));
    service.getDispatchNotes.and.returnValue(of({ data: [] } as any));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);

    ticketPrint = jasmine.createSpyObj('DispatchTicketPrintService', ['printOnConfirm']);

    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: CurrencyFormatService, useValue: { format: () => '$0' } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: DispatchTicketPrintService, useValue: ticketPrint },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, hasAnyPermission: () => true, userPermissions: signal<string[]>([]) },
        },
      ],
    });
    TestBed.overrideComponent(DispatchNoteListComponent, {
      set: { template: '', templateUrl: undefined, styleUrls: [], imports: [] },
    });
  });

  const list = () => TestBed.createComponent(DispatchNoteListComponent).componentInstance;

  it('confirmar un borrador imprime su tiquete; si falta un plato, muestra cuál y no imprime', async () => {
    const draft = { ...note, status: 'draft' } as DispatchNote;
    service.confirm.and.returnValue(of(note));
    await list().confirmDispatchNote(draft);
    expect(ticketPrint.printOnConfirm).toHaveBeenCalledOnceWith(note);

    ticketPrint.printOnConfirm.calls.reset();
    service.confirm.and.returnValue(throwError(() => new Error('Falta en cocina: 1 × Sopa')));
    await list().confirmDispatchNote(draft);
    expect(ticketPrint.printOnConfirm).not.toHaveBeenCalled();
    expect(TestBed.inject(ToastService).error).toHaveBeenCalledOnceWith('Falta en cocina: 1 × Sopa');
  });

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

  it('un borrador que ya está en una ruta no ofrece «Eliminar»', () => {
    const remove = list().table_actions.find((a) => a.label === 'Eliminar')!;
    const draft = { ...note, status: 'draft' } as DispatchNote;
    const shows = (dn: DispatchNote) => (remove.show as (dn: DispatchNote) => boolean)(dn);
    expect(shows(draft)).toBeTrue();
    expect(
      shows({
        ...draft,
        dispatch_route_stops: [{ id: 1, status: 'pending', route: { id: 2, route_number: 'R-2' } }],
      } as unknown as DispatchNote),
    ).toBeFalse();
  });

  /** QUI-1396 — el segundo toque no puede decir que la mercancía no entró. */
  describe('mientras otra petición la recibe', () => {
    const message =
      'Esta remisión ya se está recibiendo. Espera unos segundos y actualiza la pantalla.';
    const busy = () =>
      throwError(() => ({
        status: 409,
        error: { error_code: 'DSP_RECEIVE_IN_PROGRESS_001', message },
      }));
    const toastError = () =>
      (TestBed.inject(ToastService) as jasmine.SpyObj<ToastService>).error;

    it('Recibir y Anular dicen que se está recibiendo', async () => {
      service.receive.and.returnValue(busy());
      service.void.and.returnValue(busy());
      const component = list();
      await component.receiveDispatchNote(note);
      await component.voidDispatchNote(note);
      expect(toastError().calls.allArgs()).toEqual([[message], [message]]);
    });

    it('Anular una devolución con nota crédito dice por qué no se puede', async () => {
      const reason = 'Estos productos están en la nota crédito NC-5. Anula primero la nota para anular la devolución.';
      service.void.and.returnValue(
        throwError(() => ({
          status: 409,
          error: { error_code: 'DISPATCH_NOTE_VOID_RETURN_CREDITED', message: reason },
        })),
      );
      await list().voidDispatchNote(note);
      expect(toastError()).toHaveBeenCalledOnceWith(reason);
    });

    it('otro error conserva el aviso de siempre', async () => {
      service.receive.and.returnValue(throwError(() => ({ status: 500 })));
      await list().receiveDispatchNote(note);
      expect(toastError()).toHaveBeenCalledOnceWith('Error al recibir la remisión');
    });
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
  let tickets: jasmine.SpyObj<SaleTicketAutoPrintService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'invoice',
      'getDispatchNotes',
      'getDispatchNote',
    ]);
    service.invoice.and.returnValue(of({ ...withBalance, collects_balance: true }));
    service.getDispatchNote.and.returnValue(of(withBalance));
    service.getDispatchNotes.and.returnValue(of({ data: [] } as any));
    dialog = jasmine.createSpyObj<DialogService>('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error', 'warning']);

    tickets = jasmine.createSpyObj<SaleTicketAutoPrintService>('SaleTicketAutoPrintService', ['afterCharge', 'recoverCharge']);

    TestBed.configureTestingModule({
      imports: [DispatchNoteListComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: DispatchNotesService, useValue: service },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        { provide: SaleTicketAutoPrintService, useValue: tickets },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: DispatchNotePrintService, useValue: {} },
        { provide: DispatchTicketPrintService, useValue: {} },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, hasAnyPermission: () => true, userPermissions: signal<string[]>([]) },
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

  it('abre el mismo modal del detalle (con enlace a la orden) y avisa «Saldo cobrado y remisión cerrada»', async () => {
    const cmp = list();
    await cmp.invoiceDispatchNote(withBalance);
    expect(service.getDispatchNote).toHaveBeenCalledWith(21);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(cmp.showCollectModal()).toBeTrue();
    expect(cmp.collectTargetNote()?.id).toBe(21);
    expect(service.invoice).not.toHaveBeenCalled();

    cmp.onCollectConfirmed();
    expect(service.invoice).toHaveBeenCalledWith(21);
    expect(cmp.showCollectModal()).toBeFalse();
    expect(toast.success).toHaveBeenCalledWith('Saldo cobrado y remisión cerrada');
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(5, { dispatch: false, awaitPayment: true });

    // Otro equipo la cobró mientras el modal estaba abierto: su ticket ya salió.
    tickets.afterCharge.calls.reset();
    service.invoice.and.returnValue(of({ ...withBalance, collects_balance: false }));
    await cmp.invoiceDispatchNote(withBalance);
    cmp.onCollectConfirmed();
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('si al abrir ya no hay saldo (cobrada o cuenta dividida), no abre el modal ni cobra', async () => {
    service.getDispatchNote.and.returnValue(
      of({ ...withBalance, pending_collection_amount: 0 } as DispatchNote),
    );
    const cmp = list();
    await cmp.invoiceDispatchNote(withBalance);
    expect(cmp.showCollectModal()).toBeFalse();
    expect(service.invoice).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith('La remisión ya no tiene saldo por cobrar.');
  });

  it('si se pierde la respuesta del cobro, revisa si la orden quedó pagada', async () => {
    const lost = { status: 504 };
    service.invoice.and.returnValue(throwError(() => lost));
    const cmp = list();
    await cmp.invoiceDispatchNote(withBalance);
    cmp.onCollectConfirmed();
    expect(tickets.recoverCharge).toHaveBeenCalledOnceWith(lost, 5, {
      dispatch: false,
      awaitPayment: true,
      since: jasmine.any(Number),
    });
  });

  it('si el cobro falla, muestra el error del servidor en español y no avisa éxito', async () => {
    service.invoice.and.returnValue(
      throwError(() => ({
        status: 409,
        error: {
          error_code: 'SPLIT_ACCOUNT_LOCKED',
          message:
            'No se puede cobrar y cerrar la remisión: la orden tiene cuentas divididas. Cobra cada cuenta desde la orden o cancela el reparto.',
        },
      })),
    );
    const cmp = list();
    await cmp.invoiceDispatchNote(withBalance);
    cmp.onCollectConfirmed();
    expect(tickets.afterCharge).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      jasmine.stringContaining('cuentas divididas'),
    );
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
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });
});

import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { DispatchNote, ReturnReplacementView } from '../../interfaces/dispatch-note.interface';
import { DispatchNoteDetailComponent } from '../../components/dispatch-note-detail/dispatch-note-detail.component';
import { DispatchNoteDetailPageComponent } from './dispatch-note-detail-page.component';
import { DispatchTicketPrintService } from '../../../dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotePrintService } from '../../services/dispatch-note-print.service';
import { SaleTicketAutoPrintService } from '../../../pos/services/sale-ticket-auto-print.service';

const ticketPrint = { printOnConfirm: jasmine.createSpy('printOnConfirm') };
const notePrint = { printDirect: jasmine.createSpy('printDirect') };

/** QUI-1023 — registrar y corregir el domiciliario desde el detalle de la remisión. */
describe('DispatchNoteDetailPageComponent (QUI-1023 domiciliario)', () => {
  const note = { id: 5, dispatch_number: 'REM-5', status: 'confirmed' } as DispatchNote;
  let service: jasmine.SpyObj<DispatchNotesService>;

  beforeEach(() => {
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
      'confirm',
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
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: DialogService, useValue: {} },
        { provide: DispatchNotePrintService, useValue: notePrint },
        { provide: DispatchTicketPrintService, useValue: ticketPrint },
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

  it('al confirmar sale el tiquete de esa remisión', () => {
    ticketPrint.printOnConfirm.calls.reset();
    service.confirm.and.returnValue(of(note));
    create().onSerialsConfirmed([]);
    expect(service.confirm).toHaveBeenCalledOnceWith(5, { item_serials: [] });
    expect(ticketPrint.printOnConfirm).toHaveBeenCalledOnceWith(note);
  });

  it('la corrección llama al endpoint nuevo con el nombre recortado', () => {
    const page = create();
    page.handleCourierUpdate('  Ana Gómez ');
    expect(service.updateCourier).toHaveBeenCalledWith(5, 'Ana Gómez');
    expect(service.getDispatchNote).toHaveBeenCalledWith(5);
  });

  it('«Imprimir» sale directo; si la hoja no salió (sin impresora o en A4), abre el PDF', async () => {
    notePrint.printDirect.calls.reset();
    notePrint.printDirect.and.resolveTo(true);
    const page = create();
    await page.handlePrint(note);
    expect(notePrint.printDirect).toHaveBeenCalledOnceWith(note);
    expect(page.showPdfViewer()).toBeFalse();

    notePrint.printDirect.and.resolveTo(false);
    await page.handlePrint(note);
    expect(page.pdfNoteId()).toBe(note.id);
    expect(page.showPdfViewer()).toBeTrue();
  });

  it('la corrección vacía borra el domiciliario (null)', () => {
    const page = create();
    page.handleCourierUpdate('   ');
    expect(service.updateCourier).toHaveBeenCalledWith(5, null);
  });
});

describe('DispatchNoteDetailPageComponent ticket al cobrar y cerrar', () => {
  let tickets: jasmine.SpyObj<SaleTicketAutoPrintService>;
  let service: jasmine.SpyObj<DispatchNotesService>;

  beforeEach(() => {
    tickets = jasmine.createSpyObj<SaleTicketAutoPrintService>('SaleTicketAutoPrintService', ['afterCharge', 'recoverCharge']);
    service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', ['invoice', 'getDispatchNote']);
    service.invoice.and.returnValue(of({ collects_balance: true } as DispatchNote & { collects_balance: boolean }));
    service.getDispatchNote.and.returnValue(of({} as DispatchNote));
    TestBed.configureTestingModule({
      imports: [DispatchNoteDetailPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SaleTicketAutoPrintService, useValue: tickets },
        { provide: DispatchNotesService, useValue: service },
        { provide: ActivatedRoute, useValue: { paramMap: of(convertToParamMap({})) } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: DialogService, useValue: {} },
        { provide: DispatchNotePrintService, useValue: notePrint },
        { provide: DispatchTicketPrintService, useValue: {} },
      ],
    });
    TestBed.overrideComponent(DispatchNoteDetailPageComponent, { set: { template: '', imports: [] } });
  });

  function invoice(extra: Partial<DispatchNote>) {
    const page = TestBed.createComponent(DispatchNoteDetailPageComponent).componentInstance;
    page.dispatch_note.set({
      id: 21,
      status: 'delivered',
      order_id: 5,
      pending_collection_amount: 30000,
      ...extra,
    } as DispatchNote);
    page.handleInvoice();
  }

  it('«Cobrar y cerrar» pide el ticket de la orden, esperando el pago', () => {
    invoice({});
    expect(tickets.afterCharge).toHaveBeenCalledOnceWith(5, { dispatch: false, awaitPayment: true });
  });

  it('si otro equipo ya la había cobrado, no pide ticket', () => {
    service.invoice.and.returnValue(of({ collects_balance: false } as DispatchNote & { collects_balance: boolean }));
    invoice({});
    expect(tickets.afterCharge).not.toHaveBeenCalled();
  });

  it('si se pierde la respuesta del cobro, revisa si la orden quedó pagada', () => {
    const lost = { status: 504 };
    service.invoice.and.returnValue(throwError(() => lost));
    invoice({});
    expect(tickets.recoverCharge).toHaveBeenCalledOnceWith(lost, 5, {
      dispatch: false,
      awaitPayment: true,
      since: jasmine.any(Number),
    });
  });

  it('«Cerrar» (sin cobro) no pide ticket', () => {
    invoice({ sales_order_id: 9, pending_collection_amount: 0 });
    expect(service.invoice).toHaveBeenCalledWith(21);
    expect(tickets.afterCharge).not.toHaveBeenCalled();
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

/**
 * QUI-1127 fase 2 — reusar la devolución de una entrega parcial para enviar la
 * reposición sin cobrar: solo si el cliente pagó el total.
 */
describe('Reposición desde la devolución (QUI-1127 fase 2, destino elegido)', () => {
  const chain = {
    original: { id: 10, dispatch_number: 'REM-10', status: 'delivered' },
    return_note: { id: 20, dispatch_number: 'REM-20', status: 'received' },
  };
  const free = { available: true, free_of_charge: true, blocked_reason: null, message: null };
  const deliveredOnlyMessage =
    'El cliente pagó solo lo entregado: la reposición no se puede enviar sin cobrar. Anéxela a una orden de venta nueva para cobrarla como una venta normal.';
  const blocked = {
    available: false,
    free_of_charge: true,
    blocked_reason: 'collected_delivered_only' as const,
    message: deliveredOnlyMessage,
  };
  const eligible: ReturnReplacementView = {
    role: 'return',
    ...chain,
    replacement: null,
    replacement_order: null,
    original_order: { id: 500, order_number: 'ORD-500', state: 'finished' },
    can_create: true,
    destinations: { original_order: free, new_order: free, standalone: free },
    blocked_reason: null,
    message: null,
  };
  const deliveredOnly: ReturnReplacementView = {
    ...eligible,
    can_create: true,
    destinations: {
      original_order: blocked,
      standalone: blocked,
      new_order: { available: true, free_of_charge: false, blocked_reason: null, message: null },
    },
    blocked_reason: 'collected_delivered_only',
    message: deliveredOnlyMessage,
  };

  describe('detalle (botón, mensaje y cadena)', () => {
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

    function detail(extra: Partial<DispatchNote>) {
      const fixture = TestBed.createComponent(DispatchNoteDetailComponent);
      fixture.componentRef.setInput('dispatch_note', {
        id: 20,
        dispatch_number: 'REM-20',
        status: 'received',
        subtype: 'customer_return',
        ...extra,
      } as DispatchNote);
      return fixture.componentInstance;
    }

    const action = (c: DispatchNoteDetailComponent) =>
      c.headerActions().find((a) => a.id === 'replacement');

    it('recaudo total: «Enviar reposición» habilitado y emite al padre para elegir el destino', () => {
      const c = detail({ return_replacement: eligible });
      expect(action(c)).toEqual(
        jasmine.objectContaining({ visible: true, disabled: false, icon: 'repeat' }),
      );
      expect(c.replacementBlockedMessage()).toBeNull();
      const emitted: DispatchNote[] = [];
      c.createReplacementAction.subscribe((n) => emitted.push(n));
      c.onHeaderAction('replacement');
      expect(emitted.length).toBe(1);
    });

    it('recaudo de solo lo entregado: el botón sigue (orden de venta nueva, cobrada) y el motivo se ve', () => {
      const c = detail({ return_replacement: deliveredOnly });
      expect(action(c)).toEqual(jasmine.objectContaining({ visible: true, disabled: false }));
      expect(c.replacementBlockedMessage()).toBe(deliveredOnlyMessage);
    });

    it('sin ningún destino disponible: botón deshabilitado con el motivo y sin emitir', () => {
      const voided = {
        available: false,
        free_of_charge: true,
        blocked_reason: 'return_not_active' as const,
        message: 'La devolución está anulada o en borrador: no se puede reusar para la reposición.',
      };
      const c = detail({
        return_replacement: {
          ...eligible,
          can_create: false,
          destinations: { original_order: voided, new_order: voided, standalone: voided },
          blocked_reason: 'return_not_active',
          message: voided.message,
        },
      });
      expect(action(c)).toEqual(
        jasmine.objectContaining({ visible: true, disabled: true, title: voided.message }),
      );
      const emitted: DispatchNote[] = [];
      c.createReplacementAction.subscribe((n) => emitted.push(n));
      c.onHeaderAction('replacement');
      expect(emitted).toEqual([]);
    });

    it('la remisión original también ofrece la reposición', () => {
      const c = detail({
        id: 10,
        subtype: 'customer_delivery',
        status: 'delivered',
        return_replacement: { ...eligible, role: 'original' },
      });
      expect(action(c)?.visible).toBeTrue();
    });

    it('con reposición anexada: no ofrece otra y la cadena muestra la reposición y la orden', () => {
      const c = detail({
        return_replacement: {
          ...eligible,
          replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
          replacement_order: { id: 500, order_number: 'ORD-500', state: 'finished' },
          can_create: false,
          blocked_reason: 'already_replaced',
          message: 'Esta devolución ya tiene un envío de reposición.',
        },
      });
      expect(action(c)?.visible).toBeFalse();
      expect(c.replacementBlockedMessage()).toBeNull();
      expect(c.replacementLinks().map((l) => l.note?.dispatch_number)).toEqual([
        'REM-10',
        'REM-20',
        'REM-30',
      ]);
      expect(c.replacementOrder()?.order_number).toBe('ORD-500');
    });

    it('con orden de venta nueva de reposición: no ofrece otra y enlaza la orden', () => {
      const c = detail({
        return_replacement: {
          ...eligible,
          replacement_order: { id: 600, order_number: 'ORD-600', state: 'created' },
          can_create: false,
          blocked_reason: 'already_replaced',
          message: 'Esta devolución ya tiene un envío de reposición.',
        },
      });
      expect(action(c)?.visible).toBeFalse();
      expect(c.replacementOrder()?.id).toBe(600);
    });

    it('remisión sin devolución parcial: sin botón ni tarjeta', () => {
      const c = detail({ subtype: 'customer_delivery', return_replacement: null });
      expect(action(c)?.visible).toBeFalse();
      expect(c.replacementLinks()).toEqual([]);
    });
  });

  describe('página (elegir el destino, crear y abrir)', () => {
    let service: jasmine.SpyObj<DispatchNotesService>;
    let toast: jasmine.SpyObj<ToastService>;
    let router: { navigate: jasmine.Spy };
    let params: BehaviorSubject<ReturnType<typeof convertToParamMap>>;

    const noteResult = {
      destination: 'original_order' as const,
      replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
      order: { id: 500, order_number: 'ORD-500', state: 'finished' },
      return_note: { id: 20, dispatch_number: 'REM-20' },
      original: { id: 10, dispatch_number: 'REM-10' },
    };

    beforeEach(() => {
      service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
        'createReplacement',
        'getDispatchNote',
      ]);
      service.createReplacement.and.returnValue(of(noteResult));
      service.getDispatchNote.and.callFake((id: number) => of({ id } as DispatchNote));
      toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
      router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };
      params = new BehaviorSubject(convertToParamMap({}));

      TestBed.configureTestingModule({
        imports: [DispatchNoteDetailPageComponent],
        providers: [
          provideZonelessChangeDetection(),
          { provide: DispatchNotesService, useValue: service },
          { provide: ActivatedRoute, useValue: { paramMap: params.asObservable() } },
          { provide: Router, useValue: router },
          { provide: ToastService, useValue: toast },
          { provide: DialogService, useValue: {} },
          { provide: DispatchNotePrintService, useValue: notePrint },
          { provide: DispatchTicketPrintService, useValue: ticketPrint },
        ],
      });
      TestBed.overrideComponent(DispatchNoteDetailPageComponent, {
        set: { template: '', imports: [] },
      });
    });

    const returnNote = {
      id: 20,
      dispatch_number: 'REM-20',
      status: 'received',
      return_replacement: eligible,
    } as DispatchNote;

    function page(note: DispatchNote = returnNote) {
      const p = TestBed.createComponent(DispatchNoteDetailPageComponent).componentInstance;
      p.dispatch_note.set(note);
      return p;
    }

    it('«Enviar reposición» abre el selector de destino sin llamar a la API', () => {
      const p = page();
      p.handleCreateReplacement(returnNote);
      expect(p.showReplacementModal()).toBeTrue();
      expect(service.createReplacement).not.toHaveBeenCalled();
    });

    it('anexar a la orden original: crea la reposición, avisa la orden y abre la remisión nueva', () => {
      const p = page();
      p.onReplacementDestination('original_order');

      expect(service.createReplacement).toHaveBeenCalledWith(20, 'original_order');
      expect(toast.success).toHaveBeenCalledWith(jasmine.stringMatching('REM-30'));
      expect(toast.success).toHaveBeenCalledWith(jasmine.stringMatching('ORD-500'));
      expect(router.navigate).toHaveBeenCalledWith(['/admin/orders/dispatch-notes', 30]);
      expect(p.showReplacementModal()).toBeFalse();
    });

    it('orden de venta nueva: abre la orden creada', () => {
      service.createReplacement.and.returnValue(
        of({
          ...noteResult,
          destination: 'new_order' as const,
          replacement: null,
          order: { id: 600, order_number: 'ORD-600', state: 'created' },
          free_of_charge: false,
        }),
      );
      const p = page();
      p.onReplacementDestination('new_order');

      expect(service.createReplacement).toHaveBeenCalledWith(20, 'new_order');
      expect(toast.success).toHaveBeenCalledWith(jasmine.stringMatching('venta normal'));
      expect(router.navigate).toHaveBeenCalledWith(['/admin/orders', 600]);
    });

    it('sin destino disponible no llama a la API', () => {
      const p = page({ ...returnNote, return_replacement: { ...eligible, can_create: false } });
      p.handleCreateReplacement(p.dispatch_note()!);
      p.onReplacementDestination('standalone');
      expect(p.showReplacementModal()).toBeFalse();
      expect(service.createReplacement).not.toHaveBeenCalled();
    });

    it('cambiar de remisión por URL (o «Atrás») recarga el detalle (P3-2)', () => {
      const p = page();
      params.next(convertToParamMap({ id: '30' }));
      expect(service.getDispatchNote).toHaveBeenCalledWith(30);
      expect(p.dispatch_note()?.id).toBe(30);
      params.next(convertToParamMap({ id: '20' }));
      expect(service.getDispatchNote).toHaveBeenCalledWith(20);
    });
  });
});

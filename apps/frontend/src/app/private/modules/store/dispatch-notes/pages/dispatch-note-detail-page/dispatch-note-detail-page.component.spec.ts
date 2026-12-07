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

/**
 * QUI-1127 fase 2 — reusar la devolución de una entrega parcial para enviar la
 * reposición sin cobrar: solo si el cliente pagó el total.
 */
describe('Reposición sin cobro desde la devolución (QUI-1127 fase 2)', () => {
  const chain = {
    original: { id: 10, dispatch_number: 'REM-10', status: 'delivered' },
    return_note: { id: 20, dispatch_number: 'REM-20', status: 'received' },
  };
  const eligible = {
    role: 'return' as const,
    ...chain,
    replacement: null,
    can_create: true,
    blocked_reason: null,
    message: null,
  };
  const deliveredOnly = {
    ...eligible,
    can_create: false,
    blocked_reason: 'collected_delivered_only' as const,
    message:
      'El cliente pagó solo lo entregado: esta devolución no se puede reusar para enviar la reposición sin cobrar. Si va a enviar esos productos, cree una venta nueva.',
  };

  describe('detalle (botón y mensaje)', () => {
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

    it('recaudo total: «Enviar reposición» habilitado y emite al padre', () => {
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

    it('recaudo de solo lo entregado: botón deshabilitado con el motivo visible y sin emitir', () => {
      const c = detail({ return_replacement: deliveredOnly });
      expect(action(c)).toEqual(
        jasmine.objectContaining({ visible: true, disabled: true, title: deliveredOnly.message }),
      );
      expect(c.replacementBlockedMessage()).toBe(deliveredOnly.message);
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

    it('con reposición ya creada: no ofrece otra y muestra el enlace a la reposición', () => {
      const c = detail({
        return_replacement: {
          ...eligible,
          replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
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
    });

    it('remisión sin devolución parcial: sin botón ni tarjeta', () => {
      const c = detail({ subtype: 'customer_delivery', return_replacement: null });
      expect(action(c)?.visible).toBeFalse();
      expect(c.replacementLinks()).toEqual([]);
    });
  });

  describe('página (crear y abrir la reposición)', () => {
    let service: jasmine.SpyObj<DispatchNotesService>;
    let dialog: { confirm: jasmine.Spy };
    let toast: jasmine.SpyObj<ToastService>;
    let router: { navigate: jasmine.Spy };

    beforeEach(() => {
      service = jasmine.createSpyObj<DispatchNotesService>('DispatchNotesService', [
        'createReplacement',
        'getDispatchNote',
      ]);
      service.createReplacement.and.returnValue(
        of({
          replacement: { id: 30, dispatch_number: 'REM-30', status: 'draft' },
          return_note: { id: 20, dispatch_number: 'REM-20' },
          original: { id: 10, dispatch_number: 'REM-10' },
        }),
      );
      service.getDispatchNote.and.returnValue(of({ id: 30 } as DispatchNote));
      dialog = { confirm: jasmine.createSpy('confirm').and.resolveTo(true) };
      toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
      router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true) };

      TestBed.configureTestingModule({
        imports: [DispatchNoteDetailPageComponent],
        providers: [
          provideZonelessChangeDetection(),
          { provide: DispatchNotesService, useValue: service },
          { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => null } } } },
          { provide: Router, useValue: router },
          { provide: ToastService, useValue: toast },
          { provide: DialogService, useValue: dialog },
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

    it('confirma, crea la reposición y abre la remisión nueva', async () => {
      const page = TestBed.createComponent(DispatchNoteDetailPageComponent).componentInstance;
      await page.handleCreateReplacement(returnNote);

      expect(dialog.confirm).toHaveBeenCalled();
      expect(service.createReplacement).toHaveBeenCalledWith(20);
      expect(toast.success).toHaveBeenCalledWith(jasmine.stringMatching('REM-30'));
      expect(router.navigate).toHaveBeenCalledWith(['/admin/orders/dispatch-notes', 30]);
      expect(service.getDispatchNote).toHaveBeenCalledWith(30);
    });

    it('si cancela el diálogo no crea nada', async () => {
      dialog.confirm.and.resolveTo(false);
      const page = TestBed.createComponent(DispatchNoteDetailPageComponent).componentInstance;
      await page.handleCreateReplacement(returnNote);
      expect(service.createReplacement).not.toHaveBeenCalled();
    });

    it('recaudo de solo lo entregado: no llama a la API', async () => {
      const page = TestBed.createComponent(DispatchNoteDetailPageComponent).componentInstance;
      await page.handleCreateReplacement({ ...returnNote, return_replacement: deliveredOnly });
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(service.createReplacement).not.toHaveBeenCalled();
    });
  });
});

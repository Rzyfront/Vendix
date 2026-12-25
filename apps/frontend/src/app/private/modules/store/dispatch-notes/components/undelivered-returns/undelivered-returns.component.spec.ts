import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import type { NoteRefundOption } from '../../../invoicing/interfaces/invoice.interface';
import { InvoicingService } from '../../../invoicing/services/invoicing.service';
import type { UndeliveredReturn } from '../../interfaces/undelivered-return.interface';
import { DispatchNotesService } from '../../services/dispatch-notes.service';
import { UndeliveredReturnsService } from '../../services/undelivered-returns.service';
import { UndeliveredReturnsComponent } from './undelivered-returns.component';

/** QUI-1383 — qué hacer con lo que no se entregó de una orden facturada. */
describe('UndeliveredReturnsComponent', () => {
  const pending = (over: Partial<UndeliveredReturn> = {}): UndeliveredReturn => ({
    id: 50,
    dispatch_number: 'DV-50',
    status: 'pending',
    order: { id: 1, order_number: 'OV-1' },
    route: { id: 7, route_number: 'PLN-7' },
    dispatch_note: { id: 40, dispatch_number: 'RM-40' },
    invoice: { id: 9, invoice_number: 'FE-9' },
    credit_note: null,
    replacement: null,
    items: [{ product_name: 'Café', quantity: 2 }],
    tax_amount: 38,
    total_amount: 238,
    debt_reduction: 0,
    refund_due: 238,
    can_credit: true,
    credit_blocked_reason: null,
    can_replace: true,
    ...over,
  });
  const noteOpen = pending({
    status: 'note_open',
    invoice: null,
    can_credit: false,
    can_replace: false,
    credit_note: { id: 5, invoice_number: 'NC-5', status: 'draft' },
  });

  let fixture: ComponentFixture<UndeliveredReturnsComponent>;
  let api: jasmine.SpyObj<UndeliveredReturnsService>;
  let invoicing: jasmine.SpyObj<InvoicingService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let permissions: string[];

  /** Respuesta del servidor; a la pantalla solo le importa `data`. */
  const reply = (data: unknown) => of<any>({ data });
  const host = () => fixture.nativeElement as HTMLElement;
  const el = (id: string) => host().querySelector<HTMLElement>('[data-testid="' + id + '"]');
  const press = async (id: string) => {
    el(id)!.querySelector('button')!.click();
    await fixture.whenStable();
  };
  const pick = async (id: string) => {
    el(id)!.click();
    await fixture.whenStable();
  };

  async function show(
    row: UndeliveredReturn | null,
    options: { at?: 'route' | 'order'; refunds?: NoteRefundOption[] } = {},
  ): Promise<void> {
    api.list.and.returnValue(of(row ? [row] : []));
    invoicing.getRefundOptions.and.returnValue(reply(options.refunds ?? []));
    fixture = TestBed.createComponent(UndeliveredReturnsComponent);
    fixture.componentRef.setInput(options.at === 'order' ? 'orderId' : 'routeId', 7);
    await fixture.whenStable();
  }

  beforeEach(() => {
    permissions = ['invoicing:read', 'invoicing:write', 'store:dispatch_notes:create'];
    api = jasmine.createSpyObj('UndeliveredReturnsService', ['list', 'decide']);
    api.decide.and.returnValue(of(null));
    invoicing = jasmine.createSpyObj('InvoicingService', [
      'createCreditNote',
      'issueNote',
      'sendInvoice',
      'getRefundOptions',
    ]);
    invoicing.createCreditNote.and.returnValue(reply({}));
    invoicing.issueNote.and.returnValue(reply({}));
    invoicing.sendInvoice.and.returnValue(reply({}));
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    TestBed.configureTestingModule({
      imports: [UndeliveredReturnsComponent],
      providers: [
        provideRouter([]),
        { provide: UndeliveredReturnsService, useValue: api },
        { provide: InvoicingService, useValue: invoicing },
        { provide: DispatchNotesService, useValue: {} },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: toast },
        {
          provide: AuthFacade,
          useValue: { hasPermission: (name: string) => permissions.includes(name) },
        },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            loadCurrency: () => undefined,
            format: (value: number) => '$' + value,
          },
        },
      ],
    });
  });

  it('sin nada pendiente no ocupa espacio', async () => {
    await show(null);
    expect(el('undelivered-returns')).toBeNull();
    expect(host().classList).toContain('hidden');
  });

  it('al cerrar la ruta sale abierta, con la nota crédito elegida y las tres opciones', async () => {
    await show(pending());
    expect((el('choice-credit-note') as HTMLInputElement).checked).toBeTrue();
    expect(el('choice-replacement')).not.toBeNull();
    expect(el('choice-later')).not.toBeNull();
    expect(host().textContent).toContain('2 × Café');
    expect(host().textContent).toContain('Por devolver al cliente: $238');
  });

  it('con una ya reembolsada dice cuántas se reponen', async () => {
    await show(pending({ replace_items: [{ product_name: 'Café', quantity: 1 }] }));
    expect(el('replace-items')?.textContent).toContain('Solo 1 × Café');
    await show(pending({ replace_items: null }));
    expect(el('replace-items')).toBeNull();
  });

  it('crea la nota en borrador y no la envía a la DIAN', async () => {
    await show(pending());
    await press('undelivered-save');
    expect(invoicing.createCreditNote).toHaveBeenCalledOnceWith({
      related_invoice_id: 9,
      return_dispatch_note_id: 50,
      refund_answers: [],
    });
    expect(invoicing.issueNote).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('dos toques seguidos crean una sola nota', async () => {
    await show(pending());
    invoicing.createCreditNote.and.returnValue(new Subject<never>());
    const row = fixture.componentInstance.rows()[0];
    fixture.componentInstance.save(row);
    fixture.componentInstance.save(row);
    expect(invoicing.createCreditNote).toHaveBeenCalledTimes(1);
  });

  it('si la venta ya tiene reembolsos, primero pregunta', async () => {
    const refund: NoteRefundOption = {
      id: 3,
      created_at: null,
      amount: '100',
      items: [],
      included_in: null,
    };
    await show(pending(), { refunds: [refund] });
    expect(el('undelivered-save')!.querySelector('button')!.disabled).toBeTrue();
    await pick('note-refund-other');
    await press('undelivered-save');
    expect(invoicing.createCreditNote.calls.mostRecent().args[0].refund_answers).toEqual([
      { refund_id: 3, is_included: false },
    ]);
  });

  it('guarda la orden de devolución', async () => {
    await show(pending());
    await pick('choice-replacement');
    await press('undelivered-save');
    expect(api.decide).toHaveBeenCalledOnceWith(50, 'replacement');
    expect(invoicing.createCreditNote).not.toHaveBeenCalled();
  });

  it('«Decidir después» lo deja pendiente y a la vista', async () => {
    await show(pending());
    await pick('choice-later');
    await press('undelivered-save');
    expect(api.decide).not.toHaveBeenCalled();
    expect(el('choice-later')).toBeNull();
    expect(el('undelivered-return-50')!.textContent).toContain('Por decidir');
    await press('undelivered-resolve');
    expect(el('choice-credit-note')).not.toBeNull();
  });

  it('una orden de devolución se puede convertir en nota crédito', async () => {
    await show(pending({ status: 'replacement_pending' }), { at: 'order' });
    await press('undelivered-convert');
    expect((el('choice-credit-note') as HTMLInputElement).checked).toBeTrue();
    await press('undelivered-save');
    expect(invoicing.createCreditNote).toHaveBeenCalledTimes(1);
  });

  it('envía a la DIAN solo después de confirmar', async () => {
    await show(noteOpen);
    dialog.confirm.and.resolveTo(false);
    await press('undelivered-issue');
    expect(invoicing.issueNote).not.toHaveBeenCalled();
    dialog.confirm.and.resolveTo(true);
    await press('undelivered-issue');
    expect(invoicing.issueNote).toHaveBeenCalledOnceWith(5);
  });

  it('validada pero sin salir: el botón solo la envía', async () => {
    await show({ ...noteOpen, credit_note: { ...noteOpen.credit_note!, status: 'validated' } });
    dialog.confirm.and.resolveTo(true);
    await press('undelivered-issue');
    expect(invoicing.sendInvoice).toHaveBeenCalledOnceWith(5);
    expect(invoicing.issueNote).not.toHaveBeenCalled();
  });

  it('si todavía no se puede hacer nada, «Resolver» dice por qué', async () => {
    const reason = 'La nota crédito se puede hacer cuando la DIAN acepte la factura.';
    await show(pending({ can_credit: false, can_replace: false, credit_blocked_reason: reason }));
    expect(el('choice-credit-note')).toBeNull();
    await press('undelivered-resolve');
    expect(host().textContent).toContain(reason);
    await press('undelivered-save');
    expect(el('choice-credit-note')).toBeNull();
  });

  it('quien solo factura convierte la devolución en nota, pero no la deja por decidir', async () => {
    permissions = ['invoicing:read', 'invoicing:write'];
    await show(pending({ status: 'replacement_pending' }), { at: 'order' });
    await press('undelivered-convert');
    expect((el('choice-later') as HTMLInputElement).disabled).toBeTrue();
    await press('undelivered-save');
    expect(invoicing.createCreditNote).toHaveBeenCalledTimes(1);
  });

  it('muestra cuánto devolver cuando la nota ya quedó aceptada', async () => {
    await show(pending({ status: 'refund_due', invoice: null }));
    expect(el('undelivered-refund-due')!.textContent).toContain('$238');
  });

  it('sin permiso de facturar no ofrece la nota', async () => {
    permissions = ['invoicing:read', 'store:dispatch_notes:create'];
    await show(pending());
    expect((el('choice-credit-note') as HTMLInputElement).disabled).toBeTrue();
    expect((el('choice-later') as HTMLInputElement).checked).toBeTrue();
    expect(host().textContent).toContain('permiso de facturación');
  });

  it('si falla, avisa y vuelve a leer cómo quedó', async () => {
    await show(pending());
    invoicing.createCreditNote.and.returnValue(throwError(() => new Error('x')));
    await press('undelivered-save');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('si no carga lo dice, y al reintentar muestra lo pendiente', async () => {
    api.list.and.returnValue(throwError(() => new Error('sin red')));
    invoicing.getRefundOptions.and.returnValue(reply([]));
    fixture = TestBed.createComponent(UndeliveredReturnsComponent);
    fixture.componentRef.setInput('orderId', 7);
    await fixture.whenStable();
    expect(host().classList).not.toContain('hidden');
    expect(el('undelivered-failed')).not.toBeNull();

    api.list.and.returnValue(of([pending()]));
    await press('undelivered-failed');
    expect(el('undelivered-failed')).toBeNull();
    expect(el('undelivered-return-50')).not.toBeNull();
  });
});

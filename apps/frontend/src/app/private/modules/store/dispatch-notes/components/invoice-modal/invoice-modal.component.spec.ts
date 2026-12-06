import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import { InvoiceModalComponent } from './invoice-modal.component';

/** «Cobrar y cerrar»: el modal ya no promete una factura. */
describe('InvoiceModalComponent («Cobrar y cerrar»)', () => {
  const dn = {
    id: 4,
    dispatch_number: 'REM-4',
    status: 'delivered',
    order_id: 12,
    order: { id: 12, order_number: 'ORD-12' },
    pending_collection_amount: 50000,
    dispatch_note_items: [],
    subtotal_amount: 50000,
    discount_amount: 0,
    tax_amount: 0,
    grand_total: 50000,
    customer_name: 'Cliente',
  } as unknown as DispatchNote;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [InvoiceModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
  });

  it('explica el cobro del saldo, enlaza la orden y no habla de generar factura', async () => {
    const fixture = TestBed.createComponent(InvoiceModalComponent);
    fixture.componentRef.setInput('dispatchNote', dn);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    await fixture.whenStable();
    const cmp = fixture.componentInstance;
    expect(cmp.title).toBe('Cobrar y cerrar');
    expect(cmp.pendingAmount()).toBe(50000);
    expect(cmp.message()).toBe(
      'Se cobrará el saldo pendiente de $50000 en tu caja y la remisión quedará cerrada. ' +
        'La factura electrónica se emite desde la orden.',
    );
    const html = document.body.innerHTML;
    expect(html).not.toContain('Generar Factura');
    fixture.destroy();
  });
});

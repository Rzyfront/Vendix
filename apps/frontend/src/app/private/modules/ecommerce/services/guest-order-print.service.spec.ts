import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { DocumentPrintService } from '../../../../shared/services/print';
import { GuestOrderPrintService, VoucherSummary } from './guest-order-print.service';

describe('GuestOrderPrintService — QUI-1152 booking marker stripping', () => {
  let service: GuestOrderPrintService;
  let documentPrint: jasmine.SpyObj<Pick<DocumentPrintService, 'print'>>;

  beforeEach(() => {
    documentPrint = jasmine.createSpyObj('DocumentPrintService', ['print']);
    documentPrint.print.and.resolveTo();

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: DocumentPrintService, useValue: documentPrint },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
      ],
    });
    service = TestBed.inject(GuestOrderPrintService);
  });

  it('prints only the human note and never exposes [BOOKING:{...}] JSON in the voucher', async () => {
    const summary: VoucherSummary = {
      token: 'tok-1',
      order: {
        order_number: 'ORD-1152',
        state: 'finished',
        discount_amount: 0,
        subtotal_amount: 200,
        tax_amount: 0,
        shipping_cost: 0,
        grand_total: 200,
        items: [
          {
            product_name: 'Tour Islas',
            quantity: 1,
            unit_price: 100,
            total_price: 100,
            notes: 'Llevar bloqueador [BOOKING:{"booking_id":7,"notes":"a}]b"}]',
          },
          {
            product_name: 'Tour Playa',
            quantity: 1,
            unit_price: 100,
            total_price: 100,
            notes: '[BOOKING:{"booking_id":8}]',
          },
        ],
      },
    };

    await service.printVoucher(summary);

    expect(documentPrint.print).toHaveBeenCalledTimes(1);
    const payload = documentPrint.print.calls.mostRecent().args[0];
    const body = Array.isArray(payload.body) ? payload.body.join('\n') : String(payload.body);
    expect(body).toContain('Nota: Llevar bloqueador');
    expect(body).not.toContain('[BOOKING:');
    expect(body).not.toContain('booking_id');
    // The second item had only the booking marker, so no empty "Nota:" line is printed for it.
    expect(body.match(/Nota:/g)?.length).toBe(1);
  });
});

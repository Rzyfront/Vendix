import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { TableBill, TableContextService } from './table-context.service';

/** QUI-1351 — el celular del comensal deja de esperar un pago que caja ya no va a confirmar. */
describe('TableContextService — espera del pago del comensal (QUI-1351)', () => {
  let service: TableContextService;
  let http: HttpTestingController;
  const WAITING = { payment_id: 8, amount: 20000, method: 'bank_transfer', state: 'pending' as const };
  const PENDING = { payment_id: 8, amount: 20000, method_type: 'bank_transfer', has_receipt: false };
  const bill = (balance_due: number, pending_payments: TableBill['pending_payments'] = []) =>
    ({ items: [], grand_total: 20000, total_paid: 20000 - balance_due, balance_due, pending_payments }) as unknown as TableBill;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TenantFacade, useValue: { getCurrentDomainConfig: () => ({ store_id: 1 }) } },
      ],
    });
    service = TestBed.inject(TableContextService);
    service.tableToken.set('mesa-prueba');
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => {
    http.verify();
    service.clear();
  });

  it('el personal usó «Cobrar»: deja de esperar y la cuenta queda pagada', () => {
    service.bill.set(bill(20000, [PENDING]));
    service.paymentPending.set(WAITING);
    service.applySessionPaid();
    expect(service.paymentPending()).toBeNull();
    expect(service.billSettled()).toBeTrue();
  });

  it('si después pide algo más, la cuenta vuelve a deber y puede pagar', () => {
    service.applyBill(bill(0));
    expect(service.billSettled()).toBeTrue();
    service.applyBill(bill(8000));
    expect(service.billSettled()).toBeFalse();
    expect(service.paymentPending()).toBeNull();
  });

  it('al recargar retoma el pago que sigue pendiente', () => {
    service.applyBill(bill(20000, [PENDING]));
    expect(service.paymentPending()).toEqual(WAITING);
  });

  it('QUI-1488: sabe cuándo caja ya confirmó y solo falta el banco', () => {
    service.applyBill(bill(20000, [PENDING]));
    expect(service.pendingAwaitsBank()).toBeFalse();
    service.applyBill(bill(20000, [{ ...PENDING, awaiting_bank: true }]));
    expect(service.pendingAwaitsBank()).toBeTrue();
  });

  it('QUI-1488: con otro comprobante, lo rechazado vuelve a esperar y ya no se puede pagar otra vez', () => {
    service.applyBill({ ...bill(25000, [{ ...PENDING, bank_rejected: true }]), payable_amount: 25000 });
    service.uploadPaymentReceipt(8, new File(['x'], 'recibo.png')).subscribe();
    http.expectOne((r) => r.url.endsWith('/payments/8/receipt')).flush({ success: true });
    expect(service.pendingAwaitsBank()).toBeTrue();
    expect(service.bill()?.payable_amount).toBe(5000);
  });

  it('se perdió el aviso: al releer la cuenta, el pago que ya no está pendiente se suelta', () => {
    service.paymentPending.set(WAITING);
    service.getMyBill().subscribe();
    http.expectOne((r) => r.url.endsWith('/mesa-prueba/bill')).flush({ success: true, data: bill(0) });
    expect(service.paymentPending()).toBeNull();
  });

  it('un pago pedido mientras la cuenta venía en camino no se pierde', () => {
    service.getMyBill().subscribe();
    service.paymentPending.set(WAITING);
    http.expectOne((r) => r.url.endsWith('/mesa-prueba/bill')).flush({ success: true, data: bill(20000) });
    expect(service.paymentPending()).toEqual(WAITING);
  });

  it('un pago en línea en curso no lo suelta la cuenta: lo cierra la pasarela', () => {
    service.paymentPending.set({ ...WAITING, method: 'wompi' });
    service.applyBill(bill(20000));
    service.applySessionPaid();
    expect(service.paymentPending()?.payment_id).toBe(8);
  });

  it('QUI-1519: avisar con comprobante lo envía junto con el pago', () => {
    service.payTable('mesa-prueba', { store_payment_method_id: 3, amount: 20000 }, new File(['x'], 'recibo.png')).subscribe();
    const request = http.expectOne((r) => r.url.endsWith('/mesa-prueba/pay')).request;
    const body = request.body as FormData;
    expect(body.get('store_payment_method_id')).toBe('3');
    expect(body.get('amount')).toBe('20000');
    expect((body.get('file') as File).name).toBe('recibo.png');
  });

  it('QUI-1519: corregir y retirar un aviso', () => {
    service.applyBill(bill(20000, [{ ...PENDING, has_receipt: true, editable: true }]));
    service.correctPayment(8, { store_payment_method_id: 4, amount: 15000 }, null).subscribe();
    const patch = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/payments/8'));
    expect((patch.request.body as FormData).get('file')).toBeNull();
    patch.flush({ success: true });
    expect(service.paymentPending()).toEqual(jasmine.objectContaining({ payment_id: 8, amount: 15000 }));

    service.withdrawPayment(8).subscribe();
    http.expectOne((r) => r.method === 'DELETE' && r.url.endsWith('/payments/8')).flush({ success: true });
    expect(service.paymentPending()).toBeNull();
    expect(service.bill()?.pending_payments).toEqual([]);
  });
});

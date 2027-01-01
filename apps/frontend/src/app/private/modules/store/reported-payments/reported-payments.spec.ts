import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { DialogService } from '../../../../shared/components/dialog/dialog.service';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import type { Payment } from '../orders/interfaces/order.interface';
import { ReportPaymentLauncherComponent } from './components/report-payment-launcher.component';
import { ReportPaymentModalComponent } from './components/report-payment-modal.component';
import { type OrderReportedPayments, type ReportedPayment, presetsOf, reportsOfOrder, tableLabel } from './reported-payments.model';

const report = (extra: Partial<ReportedPayment> = {}): ReportedPayment => ({
  payment_id: 50,
  amount: 30000,
  store_payment_method_id: 3,
  method_type: 'bank_transfer',
  method_name: 'Nequi',
  reference: 'REF-1',
  has_receipt: true,
  source: 'staff',
  reported_by: 'Ana',
  reported_at: '2026-12-29T10:00:00.000Z',
  rejected: false,
  ...extra,
});
const view = (extra: Partial<OrderReportedPayments> = {}): OrderReportedPayments => ({
  order_id: 9,
  can_report: true,
  can_register: false,
  balance_due: 80000,
  available: 80000,
  methods: [
    { id: 3, type: 'bank_transfer', name: 'Nequi' },
    { id: 1, type: 'cash', name: 'Efectivo' },
  ],
  reports: [],
  ...extra,
});

function configure(enabled: boolean): void {
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideHttpClient(),
      provideHttpClientTesting(),
      { provide: StoreSettingsFacade, useValue: { settings: signal({ reported_payments: { enabled } }) } },
      { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']) },
      { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
      {
        provide: CurrencyFormatService,
        useValue: {
          currencySymbol: signal('$'),
          currencyDecimals: signal(0),
          currencyFormatStyle: signal('dot_comma'),
          currencyCode: signal('COP'),
          loadCurrency: () => Promise.resolve(),
          format: (value: number) => `$${Number(value ?? 0)}`,
        },
      },
    ],
  });
}

describe('Pagos avisados (QUI-1519)', () => {
  describe('lo que caja recibe puesto', () => {
    const payment = (extra: Record<string, unknown>) =>
      ({
        id: 50,
        state: 'pending',
        amount: '30000.00',
        store_payment_method_id: 3,
        store_payment_method: { id: 3, display_name: 'Nequi', system_payment_method: { type: 'bank_transfer', display_name: 'Transferencia' } },
        gateway_reference: 'REF-1',
        receipt_s3_key: 'x',
        gateway_response: { reported_payment: { source: 'staff', by_name: 'Ana', at: '2026-12-29T10:00:00.000Z' } },
        ...extra,
      }) as unknown as Payment;

    it('método, monto y referencia de cada aviso vigente', () => {
      expect(presetsOf(reportsOfOrder([payment({})]))).toEqual([{ storePaymentMethodId: 3, amount: 30000, reference: 'REF-1' }]);
    });

    it('no los pagos normales, los ya cerrados ni los que esperan al banco', () => {
      const mark = { source: 'diner', at: 'x' };
      expect(
        reportsOfOrder([
          payment({ gateway_response: {} }),
          payment({ state: 'cancelled' }),
          payment({ gateway_response: { reported_payment: mark, metadata: { awaiting_bank: true } } }),
        ]),
      ).toEqual([]);
    });

    it('el que no llegó al banco se ve, pero no se pone en el cobro; con otro comprobante vuelve', () => {
      const gateway_response = {
        reported_payment: { source: 'staff', by_name: 'Ana', at: 'x' },
        metadata: { bank_rejected_at: '2026-12-29T10:00:00.000Z' },
      };
      const rejected = reportsOfOrder([payment({ gateway_response, receipt_uploaded_at: '2026-12-29T09:00:00.000Z' })]);
      expect(rejected.map((row) => row.rejected)).toEqual([true]);
      expect(presetsOf(rejected)).toEqual([]);
      const resent = reportsOfOrder([payment({ gateway_response, receipt_uploaded_at: '2026-12-29T11:00:00.000Z' })]);
      expect(presetsOf(resent).length).toBe(1);
    });

    it('nombra la mesa sin repetir «Mesa»', () => {
      expect([tableLabel('5'), tableLabel('Mesa 5')]).toEqual(['Mesa 5', 'Mesa 5']);
    });
  });

  describe('botón «Avisar pago»', () => {
    async function mount(enabled: boolean, answer: OrderReportedPayments | null) {
      configure(enabled);
      const fixture = TestBed.createComponent(ReportPaymentLauncherComponent);
      fixture.componentRef.setInput('orderId', 9);
      await fixture.whenStable();
      const http = TestBed.inject(HttpTestingController);
      const url = (r: { url: string }) => r.url.endsWith('/store/orders/9/reported-payments');
      if (answer) http.expectOne(url).flush({ data: answer });
      else http.expectNone(url);
      await fixture.whenStable();
      http.verify();
      return (fixture.nativeElement as HTMLElement).textContent ?? '';
    }

    it('con el ajuste apagado ni consulta ni aparece', async () => {
      expect(await mount(false, null)).not.toContain('Avisar pago');
    });

    it('aparece para el rol elegido y dice cuánto se avisó', async () => {
      expect(await mount(true, view())).toContain('Avisar pago');
    });

    it('con un aviso dice cuánto espera a caja', async () => {
      expect(await mount(true, view({ reports: [report()], available: 50000 }))).toContain('Pago avisado · $30000');
    });

    it('dice que un pago avisado no llegó al banco y no lo suma', async () => {
      const text = await mount(true, view({ reports: [report({ rejected: true })] }));
      expect(text).toContain('no llegó al banco');
      expect(text).not.toContain('Pago avisado · $30000');
    });

    it('no aparece para los demás roles', async () => {
      expect(await mount(true, view({ can_report: false }))).not.toContain('Avisar pago');
    });
  });

  describe('ventana «Avisar pago»', () => {
    let fixture: ComponentFixture<ReportPaymentModalComponent>;
    let modal: ReportPaymentModalComponent;
    let http: HttpTestingController;

    async function open(account: OrderReportedPayments): Promise<void> {
      configure(true);
      fixture = TestBed.createComponent(ReportPaymentModalComponent);
      modal = fixture.componentInstance;
      http = TestBed.inject(HttpTestingController);
      fixture.componentRef.setInput('view', account);
      fixture.componentRef.setInput('open', true);
      modal.changed.subscribe((next) => fixture.componentRef.setInput('view', next));
      await fixture.whenStable();
    }
    afterEach(() => {
      http.verify();
      fixture.destroy();
    });

    it('propone lo que falta y no avisa sin método ni comprobante', async () => {
      await open(view());
      expect(modal.amountControl.value).toBe(80000);
      expect(modal.missing()).toBe('Elige cómo pagó');
      modal.methodId.set(3);
      expect(modal.missing()).toBe('Sube el comprobante para avisar');
      modal.send();
      http.expectNone(() => true);
    });

    it('un pago mixto: avisa uno y la ventana sigue con lo que falta', async () => {
      await open(view());
      modal.methodId.set(3);
      modal.amountControl.setValue(30000);
      modal.file.set(new File(['x'], 'recibo.png', { type: 'image/png' }));
      modal.send();
      const request = http.expectOne((r) => r.method === 'POST');
      const body = request.request.body as FormData;
      expect([body.get('store_payment_method_id'), body.get('amount')]).toEqual(['3', '30000']);
      expect(body.get('file')).not.toBeNull();
      request.flush({ data: view({ available: 50000, reports: [report()] }) });
      await fixture.whenStable();
      expect(modal.open()).toBeTrue();
      expect(modal.amountControl.value).toBe(50000);
      expect(modal.file()).toBeNull();
    });

    it('no deja avisar más de lo que falta', async () => {
      await open(view({ available: 50000, reports: [report()] }));
      modal.methodId.set(3);
      modal.amountControl.setValue(50001);
      expect(modal.missing()).toBe('Es más de lo que falta por avisar.');
    });

    it('corregir uno que no llegó al banco pide otro comprobante', async () => {
      await open(view({ reports: [report({ amount: 80000, rejected: true })] }));
      modal.edit(modal.view().reports[0]);
      expect(modal.missing()).toBe('Sube el comprobante para avisar');
      modal.file.set(new File(['x'], 'otro.png', { type: 'image/png' }));
      expect(modal.missing()).toBeNull();
    });

    it('reintentar el mismo aviso manda la misma clave', async () => {
      await open(view());
      modal.methodId.set(3);
      modal.file.set(new File(['x'], 'recibo.png', { type: 'image/png' }));
      const keys = [1, 2].map(() => {
        modal.send();
        const request = http.expectOne((r) => r.method === 'POST');
        request.flush(null, { status: 503, statusText: 'x' });
        return (request.request.body as FormData).get('idempotency_key');
      });
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
    });

    it('corrige un aviso sin volver a subir el comprobante', async () => {
      await open(view({ available: 0, reports: [report({ amount: 80000 })] }));
      modal.edit(modal.view().reports[0]);
      modal.methodId.set(1);
      expect(modal.missing()).toBeNull();
      modal.send();
      const request = http.expectOne((r) => r.method === 'PATCH' && r.url.endsWith('/reported-payments/50'));
      expect((request.request.body as FormData).get('file')).toBeNull();
      request.flush({ data: view({ available: 0, reports: [report({ amount: 80000 })] }) });
    });
  });
});

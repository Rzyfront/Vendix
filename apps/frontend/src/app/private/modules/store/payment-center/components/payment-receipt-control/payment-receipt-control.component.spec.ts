import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  canConfirmTablePayments,
  canUploadPaymentReceipts,
} from '../../../../../../core/utils/payment-confirm-permission.util';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PaymentReceiptService } from '../../services/payment-receipt.service';
import { PaymentReceiptControlComponent } from './payment-receipt-control.component';

const user = (permissions: string[], roles: string[] = ['x']) => ({
  userRoles: () => roles,
  userPermissions: () => permissions,
});

describe('regla de confirmar pagos de mesa (QUI-1351)', () => {
  it('el mesero sube comprobantes pero no confirma', () => {
    const waiter = user(['store:table_sessions:update', 'store:pos:access', 'store:orders:update'], ['waiter']);
    expect(canConfirmTablePayments(waiter)).toBeFalse();
    expect(canUploadPaymentReceipts(waiter)).toBeTrue();
  });

  it('confirman quien valida pagos, quien maneja caja, el dueño y el administrador', () => {
    for (const permission of [
      'store:payments:validate',
      'store:cash_registers:open_session',
      'store:cash_registers:movements',
    ]) {
      expect(canConfirmTablePayments(user([permission]))).withContext(permission).toBeTrue();
    }
    for (const role of ['owner', 'admin', 'OWNER', 'super_admin']) {
      expect(canConfirmTablePayments(user([], [role]))).withContext(role).toBeTrue();
    }
  });
});

describe('PaymentReceiptControlComponent (QUI-1351)', () => {
  let service: jasmine.SpyObj<PaymentReceiptService>;

  function setup(inputs: Record<string, unknown>, permissions = ['store:orders:update']) {
    service = jasmine.createSpyObj<PaymentReceiptService>('PaymentReceiptService', ['upload', 'getLink']);
    TestBed.configureTestingModule({
      imports: [PaymentReceiptControlComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PaymentReceiptService, useValue: service },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'warning', 'error']) },
        { provide: AuthFacade, useValue: user(permissions) },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
      ],
    });
    const fixture = TestBed.createComponent(PaymentReceiptControlComponent);
    for (const [key, value] of Object.entries({ orderId: 9, paymentId: 55, ...inputs })) {
      fixture.componentRef.setInput(key, value);
    }
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, control: fixture.componentInstance };
  }

  it('dice quién lo subió y cuándo, en la hora de la tienda', () => {
    const { el } = setup({ receiptAvailable: true, uploadedBy: 'Ana Mesera', uploadedAt: '2026-12-22T20:05:00Z' });
    expect(el.textContent).toContain('Subido por Ana Mesera · 22/12/2026 15:05');
    expect(el.textContent).toContain('Reemplazar comprobante');
  });

  it('«Ver» abre el archivo con un enlace temporal y «Ocultar» lo cierra', () => {
    const { control } = setup({ receiptAvailable: true });
    service.getLink.and.returnValue(of({ url: 'https://s3/a.pdf?sig=1', content_type: 'application/pdf' }));
    control.toggleView();
    expect(service.getLink).toHaveBeenCalledOnceWith(9, 55);
    expect(control.link()?.url).toContain('sig=1');
    control.toggleView();
    expect(control.link()).toBeNull();
  });

  it('recién subido se muestra sin esperar la recarga, y avisa a quien lo contiene', () => {
    const { fixture, el, control } = setup({});
    let changed = 0;
    control.changed.subscribe(() => changed++);
    expect(el.textContent).toContain('Subir comprobante');
    control.onUploaded({ payment_id: 55, receipt_uploaded_at: '2026-12-22T20:05:00Z' } as never);
    fixture.detectChanges();
    expect(el.textContent).toContain('Subido por ti');
    expect(changed).toBe(1);
  });

  it('sin permiso solo se consulta', () => {
    const { el } = setup({}, ['store:orders:read']);
    expect(el.textContent).toContain('Sin comprobante');
    expect(el.querySelector('app-payment-receipt-upload')).toBeNull();
  });
});

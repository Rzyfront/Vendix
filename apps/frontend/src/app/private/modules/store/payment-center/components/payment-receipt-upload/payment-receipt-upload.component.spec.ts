import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PaymentReceiptService, ReceiptUploadTarget, StoreReceiptUploadResult } from '../../services/payment-receipt.service';
import { RECEIPT_TYPE_ERROR } from '../../utils/receipt-file.util';
import { PaymentReceiptUploadComponent } from './payment-receipt-upload.component';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const png = (name = 'foto.png') => new File([PNG], name, { type: 'image/png' });

const result = (over: Partial<StoreReceiptUploadResult> = {}): StoreReceiptUploadResult => ({
  payment_id: 55,
  order_id: 9,
  has_receipt: true,
  replaced: false,
  receipt_content_type: 'image/png',
  receipt_uploaded_at: '2026-12-09T10:00:00.000Z',
  assistant: { active: false, ai_will_read: false, reused_in: [] },
  ...over,
});

@Component({
  standalone: true,
  imports: [PaymentReceiptUploadComponent],
  template: `<app-payment-receipt-upload [target]="target()" [hasReceipt]="hasReceipt()" (uploaded)="last = $event" />`,
})
class HostComponent {
  readonly target = signal<ReceiptUploadTarget>({ kind: 'order', orderId: 9, paymentId: 55 });
  readonly hasReceipt = signal(false);
  last: StoreReceiptUploadResult | null = null;
}

describe('PaymentReceiptUploadComponent (QUI-1197)', () => {
  let service: jasmine.SpyObj<PaymentReceiptService>;
  let toast: jasmine.SpyObj<ToastService>;

  function setup() {
    service = jasmine.createSpyObj<PaymentReceiptService>('PaymentReceiptService', ['upload']);
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'warning', 'error']);
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [
        { provide: PaymentReceiptService, useValue: service },
        { provide: ToastService, useValue: toast },
      ],
    });
    const fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    const upload = fixture.debugElement.children[0].componentInstance as PaymentReceiptUploadComponent;
    return { fixture, upload, el: fixture.nativeElement as HTMLElement };
  }

  it('ofrece archivo (imagen o PDF) y cámara trasera (capture="environment")', () => {
    const { el } = setup();
    const fileInput = el.querySelector<HTMLInputElement>('[data-testid="receipt-file-input"]')!;
    const cameraInput = el.querySelector<HTMLInputElement>('[data-testid="receipt-camera-input"]')!;
    expect(fileInput.accept).toContain('application/pdf');
    expect(fileInput.accept).toContain('image/heic');
    expect(fileInput.hasAttribute('capture')).toBeFalse();
    expect(cameraInput.accept).toBe('image/*');
    expect(cameraInput.getAttribute('capture')).toBe('environment');
    expect(el.textContent).toContain('Subir comprobante');
  });

  it('«Tomar foto» abre el input de cámara y «Subir» el de archivo', () => {
    const { el, upload } = setup();
    const fileClick = spyOn(el.querySelector<HTMLInputElement>('[data-testid="receipt-file-input"]')!, 'click');
    const cameraClick = spyOn(el.querySelector<HTMLInputElement>('[data-testid="receipt-camera-input"]')!, 'click');
    upload.pickCamera();
    expect(cameraClick).toHaveBeenCalled();
    expect(fileClick).not.toHaveBeenCalled();
    upload.pickFile();
    expect(fileClick).toHaveBeenCalled();
  });

  it('con comprobante, el botón dice «Reemplazar» y avisa que el anterior queda guardado', () => {
    const { fixture, el } = setup();
    fixture.componentInstance.hasReceipt.set(true);
    fixture.detectChanges();
    expect(el.textContent).toContain('Reemplazar comprobante');
    expect(el.textContent).toContain('el anterior queda guardado');
  });

  it('archivo de tipo inválido: muestra el error y no llama al backend', async () => {
    const { fixture, upload, el } = setup();
    await upload.upload(new File([new Uint8Array([0x4d, 0x5a, 0, 0])], 'virus.jpg', { type: 'image/jpeg' }));
    fixture.detectChanges();
    expect(service.upload).not.toHaveBeenCalled();
    expect(el.textContent).toContain(RECEIPT_TYPE_ERROR);
  });

  it('desde la orden: sube al pago de esa orden y emite el resultado', async () => {
    const { fixture, upload } = setup();
    service.upload.and.returnValue(of(result()));
    const file = png();
    await upload.upload(file);
    expect(service.upload).toHaveBeenCalledWith({ kind: 'order', orderId: 9, paymentId: 55 }, file);
    expect(fixture.componentInstance.last?.payment_id).toBe(55);
    expect(toast.success).toHaveBeenCalledWith('Comprobante guardado');
  });

  it('desde Pagos: sube por ref; un reemplazo avisa «Comprobante reemplazado»', async () => {
    const { fixture, upload } = setup();
    fixture.componentInstance.target.set({ kind: 'ref', ref: 'order_payment:55' });
    fixture.detectChanges();
    service.upload.and.returnValue(of(result({ replaced: true })));
    await upload.upload(png());
    expect(service.upload.calls.mostRecent().args[0]).toEqual({ kind: 'ref', ref: 'order_payment:55' });
    expect(toast.success).toHaveBeenCalledWith('Comprobante reemplazado');
  });

  it('asistente activo con archivo repetido: muestra el aviso anti-duplicado', async () => {
    const { fixture, upload, el } = setup();
    service.upload.and.returnValue(
      of(result({ assistant: { active: true, ai_will_read: true, reused_in: ['order_payment:9'] } })),
    );
    await upload.upload(png());
    fixture.detectChanges();
    expect(el.textContent).toContain('Este comprobante ya se usó en otro pago de la tienda (#9)');
    expect(toast.warning).toHaveBeenCalled();
  });

  it('error del backend: muestra su mensaje', async () => {
    const { fixture, upload, el } = setup();
    service.upload.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { success: false, error_code: 'PAYVAL_RECEIPT_CONFLICT', message: 'El comprobante cambió mientras subías el tuyo. Recarga e inténtalo de nuevo.' },
          }),
      ),
    );
    await upload.upload(png());
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('El comprobante cambió');
    expect(upload.uploading()).toBeFalse();
  });
});

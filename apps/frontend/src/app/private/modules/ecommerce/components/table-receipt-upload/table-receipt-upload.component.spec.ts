import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { TableContextService } from '../../services/table-context.service';
import { TableReceiptUploadComponent } from './table-receipt-upload.component';

describe('TableReceiptUploadComponent (QUI-1351, comprobante del comensal)', () => {
  const receiptSentFor = signal<ReadonlySet<number>>(new Set());
  const uploadPaymentReceipt = jasmine.createSpy('uploadPaymentReceipt');

  function setup() {
    receiptSentFor.set(new Set());
    uploadPaymentReceipt.calls.reset();
    TestBed.configureTestingModule({
      imports: [TableReceiptUploadComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: TableContextService, useValue: { receiptSentFor, uploadPaymentReceipt, pendingBankRejected: signal(false) } },
      ],
    });
    const fixture = TestBed.createComponent(TableReceiptUploadComponent);
    fixture.componentRef.setInput('paymentId', 8);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, upload: fixture.componentInstance };
  }
  const pdf = (bytes = 10) => new File([new Uint8Array(bytes)], 'soporte.pdf', { type: 'application/pdf' });

  it('la cámara abre directo (capture) y también se elige una imagen o un PDF', () => {
    const { el } = setup();
    const camera = el.querySelector<HTMLInputElement>('[data-testid="diner-receipt-camera"]')!;
    expect(camera.getAttribute('capture')).toBe('environment');
    expect(camera.accept).toBe('image/*');
    expect(el.querySelector<HTMLInputElement>('[data-testid="diner-receipt-file"]')!.accept).toContain('application/pdf');
  });

  it('sube el archivo a su pago y queda «Comprobante enviado»', async () => {
    const { fixture, el, upload } = setup();
    uploadPaymentReceipt.and.callFake((id: number) => {
      receiptSentFor.set(new Set([id]));
      return of(undefined);
    });
    const file = pdf();
    await upload.upload(file);
    fixture.detectChanges();
    expect(uploadPaymentReceipt).toHaveBeenCalledOnceWith(8, file);
    expect(el.textContent).toContain('Comprobante enviado');
    expect(upload.uploading()).toBeFalse();
  });

  it('otro tipo de archivo o más de 5 MB: lo dice y no lo envía', async () => {
    const { upload } = setup();
    await upload.upload(new File(['x'], 'nota.txt', { type: 'text/plain' }));
    expect(upload.error()).toContain('PDF');
    await upload.upload(pdf(5 * 1024 * 1024 + 1));
    expect(upload.error()).toContain('5 MB');
    expect(uploadPaymentReceipt).not.toHaveBeenCalled();
  });

  it('si el servidor lo rechaza muestra su motivo', async () => {
    const { fixture, el, upload } = setup();
    uploadPaymentReceipt.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'PAYVAL_RECEIPT_DINER_NOT_PENDING' } })),
    );
    await upload.upload(pdf());
    fixture.detectChanges();
    expect(el.querySelector('[role="alert"]')?.textContent).toContain('ya no está pendiente');
  });
});

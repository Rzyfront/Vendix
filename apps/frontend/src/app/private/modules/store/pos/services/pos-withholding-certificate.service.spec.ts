import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { UploadedOrderCertificate } from '../../withholding-tax/interfaces/received-certificate.interface';
import { WithholdingReceivedCertificatesService } from '../../withholding-tax/services/withholding-received-certificates.service';
import {
  POS_CERTIFICATE_ATTACH_LATER_MESSAGE,
  POS_CERTIFICATE_MAX_BYTES,
  POS_CERTIFICATE_UPLOAD_FAILED_MESSAGE,
  PosWithholdingCertificateService,
} from './pos-withholding-certificate.service';

// QUI-576 — certificate picked in the POS, uploaded once the sale has its order.
describe('PosWithholdingCertificateService', () => {
  let service: PosWithholdingCertificateService;
  let api: jasmine.SpyObj<WithholdingReceivedCertificatesService>;
  let toast: jasmine.SpyObj<ToastService>;

  const pdf = () => new File(['%PDF-1.4'], 'certificado.pdf', { type: 'application/pdf' });

  beforeEach(() => {
    api = jasmine.createSpyObj<WithholdingReceivedCertificatesService>(
      'WithholdingReceivedCertificatesService',
      ['uploadOrderCertificate'],
    );
    toast = jasmine.createSpyObj<ToastService>('ToastService', ['success', 'warning', 'error']);
    TestBed.configureTestingModule({
      providers: [
        PosWithholdingCertificateService,
        { provide: WithholdingReceivedCertificatesService, useValue: api },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(PosWithholdingCertificateService);
  });

  describe('setPending', () => {
    it('keeps a PDF or an image', () => {
      const file = pdf();
      expect(service.setPending(file)).toBeNull();
      expect(service.pendingFile()).toBe(file);

      const photo = new File(['x'], 'foto.webp', { type: 'image/webp' });
      expect(service.setPending(photo)).toBeNull();
      expect(service.pendingFile()).toBe(photo);
    });

    it('rejects other types and files over 10 MB without touching the pending file', () => {
      const docx = new File(['x'], 'cert.docx', {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      });
      expect(service.setPending(docx)).toContain('PDF o una imagen');
      expect(service.pendingFile()).toBeNull();

      const big = new File(['x'], 'big.pdf', { type: 'application/pdf' });
      Object.defineProperty(big, 'size', { value: POS_CERTIFICATE_MAX_BYTES + 1 });
      expect(service.setPending(big)).toContain('10 MB');
      expect(service.pendingFile()).toBeNull();
    });
  });

  describe('finishSale', () => {
    it('with an order id: uploads the file to that order and clears it', () => {
      const file = pdf();
      service.setPending(file);
      const uploaded: UploadedOrderCertificate = {
        order_id: 501,
        stored_file_id: 1,
        dossier_id: 2,
        dossier_item_id: 3,
        original_name: 'certificado.pdf',
        uploaded_at: '2026-10-03T12:00:00.000Z',
      };
      api.uploadOrderCertificate.and.returnValue(of(uploaded));

      service.finishSale(501, true);

      expect(api.uploadOrderCertificate).toHaveBeenCalledOnceWith(501, file);
      expect(service.pendingFile()).toBeNull();
      expect(toast.success).toHaveBeenCalled();
    });

    it('upload error (e.g. 400 WHT_ORDER_WITHOUT_SUFFERED_WITHHOLDING): the sale stays, toast to the order detail', () => {
      service.setPending(pdf());
      api.uploadOrderCertificate.and.returnValue(throwError(() => ({ status: 400 })));

      service.finishSale('501', true);

      expect(api.uploadOrderCertificate).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledWith(
        POS_CERTIFICATE_UPLOAD_FAILED_MESSAGE,
        undefined,
        7000,
      );
    });

    it('without an order id (Wompi): does not upload, keeps the file and points to the order detail', () => {
      const file = pdf();
      service.setPending(file);

      service.finishSale(undefined, true);

      expect(api.uploadOrderCertificate).not.toHaveBeenCalled();
      expect(service.pendingFile()).toBe(file);
      expect(toast.warning).toHaveBeenCalledWith(
        POS_CERTIFICATE_ATTACH_LATER_MESSAGE,
        undefined,
        7000,
      );
    });

    it('applies=false (the sale has no withholding): drops the file without uploading or toasting', () => {
      service.setPending(pdf());

      service.finishSale(501, false);

      expect(api.uploadOrderCertificate).not.toHaveBeenCalled();
      expect(service.pendingFile()).toBeNull();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('no pending file: does nothing', () => {
      service.finishSale(501, true);
      service.finishSale(undefined, true);

      expect(api.uploadOrderCertificate).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });
});
